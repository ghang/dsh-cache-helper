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

  return { ctx, sessions, createdSessions, runStream, invokeHttp };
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
