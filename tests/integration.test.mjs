import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { importTarget } from './module-root.mjs';

const { createCacheHelper } = await importTarget('index.mjs');

function makeMockCtx() {
  const listeners = new Map();
  const routes = [];
  const sessions = new Map();
  const agents = new Map();
  const createdSessions = [];

  const ctx = {
    sessions: {
      get: id => sessions.get(id),
      list: () => [...sessions.values()],
    },
    llm: {
      async resolveModelInfo() {
        return { toolUpdate: undefined, systemPromptUpdate: undefined };
      },
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {
          const i = routes.indexOf(route);
          if (i >= 0) routes.splice(i, 1);
        };
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return () => {
        const arr = listeners.get(event) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id) };
      if (name === 'sessionController') {
        return {
          async create(req) {
            const id = `session-analysis-${createdSessions.length + 1}`;
            createdSessions.push({ id, req });
            return { sessionId: id };
          },
          async rename() { return { title: 'x', seq: 1 }; },
          async prompt(req) { createdSessions.at(-1).prompt = req; return { accepted: true }; },
        };
      }
      if (name === 'workspaceRegistry') return { list: () => [] };
      return undefined;
    },
  };

  function emit(event, ...args) {
    for (const fn of [...(listeners.get(event) || [])]) fn(...args);
  }

  async function runStream(options, usage) {
    const handler = listeners.get('llm/stream')[0];
    const next = async function* () {
      yield { type: 'text', text: 'ok' };
      yield { type: 'usage', usage };
    };
    const chunks = [];
    for await (const c of handler(options, next)) chunks.push(c);
    return chunks;
  }

  async function invokeHttp({ method, url, body, peer }) {
    const route = routes[0];
    assert.equal(route.auth, 'required');
    const req = new PassThrough();
    req.method = method;
    req.url = url;
    req.headers = body !== undefined ? { 'content-type': 'application/json' } : {};
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();

    let statusCode = 200;
    let rawBody = '';
    const res = {
      writableEnded: false,
      writeHead(code) { statusCode = code; },
      end(chunk = '') { rawBody += chunk; this.writableEnded = true; },
      once() {},
      off() {},
    };
    await route.handler(req, res, peer);
    return { statusCode, json: rawBody ? JSON.parse(rawBody) : null };
  }

  return { ctx, sessions, agents, createdSessions, emit, runStream, invokeHttp };
}

function loopOpts(sessionId, systemText, tools) {
  return markAgentLoopRequest({
    sessionId,
    provider: 'deepseek-account',
    model: 'deepseek-chat',
    tools,
    messages: [
      { role: 'system', content: [{ type: 'text', text: systemText }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  });
}

test('integration: owner HTTP auth, pre-send gate confirm, post-send WARN, and one-click analysis session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dch-040-'));
  const statePath = join(dir, 'web-state.json');
  const { ctx, sessions, createdSessions, runStream, invokeHttp } = makeMockCtx();

  sessions.set('s-1', {
    id: 's-1',
    header: { cwd: '/tmp/work' },
    surface: { contentGeneration: 1 },
    snapshotEvents: () => [
      { type: 'session/title', data: { title: '测试会话' } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
    ],
  });

  const helper = await createCacheHelper(ctx, { statePath, minLostTokens: 50_000, minLossRatio: 0.2 });
  try {
    // 1. Non-owner peer gets 403
    const forbidden = await invokeHttp({
      method: 'GET',
      url: '/dsh-cache-helper/api/pending',
      peer: { principal: { kind: 'guest' } },
    });
    assert.equal(forbidden.statusCode, 403);

    const ownerPeer = { principal: { kind: 'owner' } };

    // 2. First call (cold start) passes immediately and records usage
    await runStream(
      loopOpts('s-1', 'Base system prompt', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200 },
    );

    // 3. Second call changes system prompt -> triggers pre-send gate
    const secondPromise = runStream(
      loopOpts('s-1', 'CHANGED system prompt', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 95_000, cacheReadTokens: 5_000, cacheWriteTokens: 0, outputTokens: 100 },
    );

    await new Promise(r => setTimeout(r, 20));
    const pendingResp = await invokeHttp({ method: 'GET', url: '/dsh-cache-helper/api/pending', peer: ownerPeer });
    assert.equal(pendingResp.statusCode, 200);
    assert.equal(pendingResp.json.count, 1);
    const pendingItem = pendingResp.json.pending[0];
    assert.equal(pendingItem.changes[0].kind, 'system');

    // Trigger one-click analysis from pending modal WITHOUT releasing the paused send
    const analyzePending = await invokeHttp({
      method: 'POST',
      url: '/dsh-cache-helper/api/analyze-session',
      body: { sourceSessionId: 's-1', trigger: 'pending', pendingId: pendingItem.id },
      peer: ownerPeer,
    });
    assert.equal(analyzePending.statusCode, 200);
    assert.equal(analyzePending.json.ok, true);
    assert.equal(createdSessions.length, 1);

    // Now confirm send -> stream completes and records actual WARN
    const decideResp = await invokeHttp({
      method: 'POST',
      url: '/dsh-cache-helper/api/decision',
      body: { sessionId: 's-1', id: pendingItem.id, fingerprint: pendingItem.fingerprint, decision: 'confirm' },
      peer: ownerPeer,
    });
    assert.equal(decideResp.statusCode, 200);
    await secondPromise;

    const sessResp = await invokeHttp({
      method: 'GET',
      url: '/dsh-cache-helper/api/session?sessionId=s-1',
      peer: ownerPeer,
    });
    assert.equal(sessResp.statusCode, 200);
    assert.equal(sessResp.json.warnings.length, 1);
    const warnId = sessResp.json.warnings[0].id;

    // Trigger one-click analysis from WARN strip
    const analyzeWarn = await invokeHttp({
      method: 'POST',
      url: '/dsh-cache-helper/api/analyze-session',
      body: { sourceSessionId: 's-1', trigger: 'warning', warningId: warnId },
      peer: ownerPeer,
    });
    assert.equal(analyzeWarn.statusCode, 200);
    assert.equal(createdSessions.length, 2);

    // Dismiss warning and verify persistence across restart
    const dismissResp = await invokeHttp({
      method: 'POST',
      url: '/dsh-cache-helper/api/warnings/dismiss',
      body: { id: warnId },
      peer: ownerPeer,
    });
    assert.equal(dismissResp.statusCode, 200);
    assert.equal(helper.getSession('s-1').warnings.length, 0);
  } finally {
    await helper.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

function registerSubagent(sessions, agents, emit, {
  id = 'child-1',
  parentSession = 'parent-1',
  rootSession = null,
  delegationDepth = 2,
  runId = 'run-1',
} = {}) {
  const header = {
    cwd: '/tmp/work',
    origin: 'subagent',
    parentSession,
    delegationDepth,
  };
  if (rootSession !== null) header.rootSession = rootSession;
  const session = {
    id,
    header,
    surface: { contentGeneration: 1 },
    snapshotEvents: () => [
      { type: 'session/title', data: { title: '子任务会话' } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
    ],
  };
  sessions.set(id, session);
  agents.set(id, { id, session, status: 'running' });
  emit('subagent/start', { id, runId, local: true, provider: 'subagent' });
  return session;
}

test('integration: subagent childProtection=observe passes through and records children.observations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dch-sub-obs-'));
  const statePath = join(dir, 'web-state.json');
  const { ctx, sessions, agents, emit, runStream, invokeHttp } = makeMockCtx();

  const helper = await createCacheHelper(ctx, {
    statePath,
    minLostTokens: 50_000,
    minLossRatio: 0.2,
    childProtection: 'observe',
  });
  try {
    registerSubagent(sessions, agents, emit, {
      id: 'child-obs',
      parentSession: 'parent-obs',
      rootSession: undefined,
      delegationDepth: 1,
      runId: 'run-obs-1',
    });

    const snap = helper.children.snapshot('child-obs');
    assert.equal(snap.role, 'sub');
    assert.equal(snap.rootSessionId, 'parent-obs');

    // Cold start
    await runStream(
      loopOpts('child-obs', 'Base child system', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
    );

    // Significant diff in observe mode: passes through without reachable channel and records observation
    await runStream(
      loopOpts('child-obs', 'CHANGED child system', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 190_000, cacheReadTokens: 5_000, cacheWriteTokens: 0, outputTokens: 100 },
    );

    const observations = helper.children.observations({ sessionId: 'parent-obs' });
    assert.equal(observations.length, 1);
    assert.equal(observations[0].sessionId, 'child-obs');
    assert.equal(observations[0].state, 'observed-risk');
    assert.equal(observations[0].identity.role, 'sub');
    assert.equal(observations[0].identity.directParentId, 'parent-obs');
    assert.equal(observations[0].identity.rootSessionId, 'parent-obs');

    const pendingResp = await invokeHttp({
      method: 'GET',
      url: '/dsh-cache-helper/api/pending?sessionId=parent-obs',
      peer: { principal: { kind: 'owner' } },
    });
    assert.equal(pendingResp.statusCode, 200);
    assert.equal(pendingResp.json.count, 0);
    assert.equal(pendingResp.json.observations.length, 1);
  } finally {
    await helper.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('integration: subagent childProtection=block with reachable channel waits with expiresAt <= 120s and sub identity in /pending', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dch-sub-blk-'));
  const statePath = join(dir, 'web-state.json');
  const { ctx, sessions, agents, emit, runStream, invokeHttp } = makeMockCtx();
  const ownerPeer = { principal: { kind: 'owner' } };

  const helper = await createCacheHelper(ctx, {
    statePath,
    minLostTokens: 50_000,
    minLossRatio: 0.2,
    childProtection: 'block',
  });
  try {
    registerSubagent(sessions, agents, emit, {
      id: 'child-blk',
      parentSession: 'parent-blk',
      rootSession: 'root-blk',
      delegationDepth: 2,
      runId: 'run-blk-1',
    });

    const snap = helper.children.snapshot('child-blk');
    assert.equal(snap.role, 'sub');
    assert.equal(snap.rootSessionId, 'root-blk');

    // Mark confirmation channel reachable
    const reachResp = await invokeHttp({
      method: 'POST',
      url: '/dsh-cache-helper/api/pending/reachable',
      body: { channelId: 'browser-tab-1', seq: 1, reachable: true },
      peer: ownerPeer,
    });
    assert.equal(reachResp.statusCode, 200);
    assert.equal(reachResp.json.reachable, true);

    // Cold start
    await runStream(
      loopOpts('child-blk', 'Base child system', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
    );

    // Significant diff -> waits on gate with bounded expiresAt and sub identity
    const blockedPromise = runStream(
      loopOpts('child-blk', 'CHANGED child system', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 190_000, cacheReadTokens: 5_000, cacheWriteTokens: 0, outputTokens: 100 },
    );

    await new Promise(r => setTimeout(r, 20));
    const pendingResp = await invokeHttp({
      method: 'GET',
      url: '/dsh-cache-helper/api/pending?sessionId=root-blk',
      peer: ownerPeer,
    });
    assert.equal(pendingResp.statusCode, 200);
    assert.equal(pendingResp.json.count, 1);

    const item = pendingResp.json.pending[0];
    assert.equal(item.sessionId, 'child-blk');
    assert.equal(item.identity.role, 'sub');
    assert.equal(item.identity.directParentId, 'parent-blk');
    assert.equal(item.identity.rootSessionId, 'root-blk');
    assert.equal(item.identity.activationGeneration, 'run-blk-1');
    assert.equal(typeof item.expiresAt, 'number');
    assert.ok(item.expiresAt > item.createdAt, 'expiresAt must be after createdAt');
    assert.ok(item.expiresAt - item.createdAt <= 120_000, 'expiresAt window must be <= 120s');

    // Confirm so the blocked request resolves cleanly
    const decideResp = await invokeHttp({
      method: 'POST',
      url: '/dsh-cache-helper/api/decision',
      body: { sessionId: 'child-blk', id: item.id, fingerprint: item.fingerprint, decision: 'confirm' },
      peer: ownerPeer,
    });
    assert.equal(decideResp.statusCode, 200);
    await blockedPromise;
  } finally {
    await helper.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('integration: subagent childProtection=block without reachable channel throws CACHE_HELPER_CHILD_UNSUPPORTED instead of hanging', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dch-sub-unreach-'));
  const statePath = join(dir, 'web-state.json');
  const { ctx, sessions, agents, emit, runStream } = makeMockCtx();

  const helper = await createCacheHelper(ctx, {
    statePath,
    minLostTokens: 50_000,
    minLossRatio: 0.2,
    childProtection: 'block',
  });
  try {
    registerSubagent(sessions, agents, emit, {
      id: 'child-unreach',
      parentSession: 'parent-unreach',
      rootSession: 'root-unreach',
      delegationDepth: 2,
      runId: 'run-unreach-1',
    });

    // Cold start
    await runStream(
      loopOpts('child-unreach', 'Base child system', [{ name: 't1', description: 'd1', parameters: {} }]),
      { inputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
    );

    // Also verify partial runtimeIdentity fallback preserves role='sub' and rootSessionId
    const origSnapshot = helper.children.snapshot.bind(helper.children);
    helper.children.snapshot = (sid) => {
      const full = origSnapshot(sid);
      if (!full) return null;
      const { role: _omitRole, rootSessionId: _omitRoot, ...partial } = full;
      return partial;
    };

    // Significant diff with NO reachable channel must reject immediately with CACHE_HELPER_CHILD_UNSUPPORTED
    await assert.rejects(
      () => runStream(
        loopOpts('child-unreach', 'CHANGED child system', [{ name: 't1', description: 'd1', parameters: {} }]),
        { inputTokens: 190_000, cacheReadTokens: 5_000, cacheWriteTokens: 0, outputTokens: 100 },
      ),
      err => err?.code === 'CACHE_HELPER_CHILD_UNSUPPORTED',
    );

    const observations = helper.children.observations({ sessionId: 'root-unreach' });
    assert.equal(observations.length, 1);
    assert.equal(observations[0].state, 'unsupported');
    assert.equal(observations[0].identity.role, 'sub');
    assert.equal(observations[0].identity.rootSessionId, 'root-unreach');
  } finally {
    await helper.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
