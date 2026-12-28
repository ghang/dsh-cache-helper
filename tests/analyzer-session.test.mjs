import test from 'node:test';
import assert from 'node:assert/strict';
import { importTarget } from './module-root.mjs';

const { buildCacheAnalysisPrompt, launchAnalysisSession } = await importTarget('analyzer-session.mjs');

test('buildCacheAnalysisPrompt includes structured metrics, diff clues, and read-only guardrails', () => {
  const prompt = buildCacheAnalysisPrompt({
    trigger: 'warning',
    sourceSessionId: 'session-abc-123',
    title: '重构任务',
    project: 'deepseek_lab',
    cwd: '/tmp/deepseek_lab',
    provider: 'deepseek-account',
    model: 'deepseek-chat',
    turn: 7,
    step: 2,
    idleMs: 720_000,
    likelyServerEviction: true,
    previousPromptTokens: 120_000,
    lostTokens: 100_000,
    lossRatio: 0.833,
    usage: { inputTokens: 105_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, hitRate: 0.16 },
    estimatedExtraCost: { extraCostCny: 0.18, periodLabel: '高峰档', disclaimer: '参考价' },
    changes: [
      { kind: 'tools', message: '工具声明变化', added: ['new_tool'], removed: ['old_tool'], changed: [], reordered: false },
    ],
  });

  assert.match(prompt, /实际缓存未命中告警/);
  assert.match(prompt, /session-abc-123/);
  assert.match(prompt, /100,000 tok/);
  assert.match(prompt, /¥0\.1800/);
  assert.match(prompt, /新增工具：new_tool/);
  assert.match(prompt, /只做只读排查与分析/);
});

test('launchAnalysisSession creates, renames, and prompts a new workspace session via sessionController', async () => {
  const calls = [];
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return { list: () => [{ id: 'ws-1', path: '/tmp/proj', sessionIds: ['session-src-1'] }] };
      }
      if (name === 'sessionController') {
        return {
          async create(req) { calls.push(['create', req]); return { sessionId: 'session-new-99' }; },
          async rename(req) { calls.push(['rename', req]); return { title: req.title, seq: 1 }; },
          async prompt(req) { calls.push(['prompt', req]); return { accepted: true }; },
        };
      }
      return undefined;
    },
  };

  const res = await launchAnalysisSession(ctx, {
    trigger: 'pending',
    sourceSessionId: 'session-src-1',
    title: '调试缓存',
    cwd: '/tmp/proj',
    project: 'proj',
    provider: 'deepseek-account',
    model: 'deepseek-chat',
    turn: 4,
    step: 1,
    previousPromptTokens: 80_000,
    lostTokens: 70_000,
    lossRatio: 0.875,
    changes: [],
  });

  assert.equal(res.ok, true);
  assert.equal(res.sessionId, 'session-new-99');
  assert.equal(res.workspaceId, 'ws-1');
  assert.deepEqual(calls[0], ['create', { workspaceId: 'ws-1' }]);
  assert.equal(calls[1][0], 'rename');
  assert.equal(calls[1][1].sessionId, 'session-new-99');
  assert.equal(calls[2][0], 'prompt');
  assert.equal(calls[2][1].mode, 'queue');
  assert.match(calls[2][1].content[0].text, /发送前缓存风险拦截/);
});

// DSH 0.4 workspace shape: no `path`, directory resolved through `workspaceRegistry.environments`.
async function launchWithEnvironments(workspaces, mainDirectory) {
  const created = [];
  const services = {
    workspaceRegistry: {
      list: () => workspaces,
      environments: { mainDirectory },
    },
    sessionController: {
      async create(req) { created.push(req); return { sessionId: 'session-new-04' }; },
      async rename(req) { return { title: req.title, seq: 1 }; },
      async prompt() { return { accepted: true }; },
    },
  };
  const res = await launchAnalysisSession({ get: name => services[name] }, {
    trigger: 'warning',
    sourceSessionId: 'session-src-04',
    cwd: '/tmp/proj',
    changes: [],
  });
  return { res, created };
}

test('launchAnalysisSession resolves a DSH 0.4 workspace through environments.mainDirectory', async () => {
  const directories = { 'env-1': '/tmp/other', 'env-2': '/tmp/proj' };
  const { res, created } = await launchWithEnvironments([
    { id: 'ws-none', sessionIds: [] },
    { id: 'ws-broken', defaultEnvironmentId: 'env-broken', sessionIds: [] },
    { id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: [] },
    { id: 'ws-2', defaultEnvironmentId: 'env-2', sessionIds: [] },
  ], id => {
    if (!directories[id]) throw new Error(`Unknown environment ${id}`);
    return directories[id];
  });

  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, 'ws-2');
  assert.deepEqual(created, [{ workspaceId: 'ws-2' }]);
});

test('launchAnalysisSession falls back to cwd when environments.mainDirectory throws or does not match', async () => {
  const workspaces = [{ id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: [] }];
  for (const mainDirectory of [
    () => { throw new Error('environment unavailable'); },
    () => '/tmp/other',
    () => undefined,
  ]) {
    const { res, created } = await launchWithEnvironments(workspaces, mainDirectory);
    assert.equal(res.ok, true);
    assert.equal(res.workspaceId, null);
    assert.deepEqual(created, [{ cwd: '/tmp/proj' }]);
  }
});

test('launchAnalysisSession degrades gracefully when sessionController is unavailable', async () => {
  const res = await launchAnalysisSession({ get: () => undefined }, {
    trigger: 'warning',
    sourceSessionId: 'session-x',
    changes: [],
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /sessionController/);
  assert.match(res.fallbackPrompt, /session-x/);
});
