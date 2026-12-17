import test from 'node:test';
import assert from 'node:assert/strict';
import { importTarget } from './module-root.mjs';

const { compareRequests, detectActualMiss, normalizeRequest } = await importTarget('diff.mjs');

function makeReq(overrides = {}) {
  return {
    provider: 'deepseek-account',
    model: 'deepseek-chat',
    tools: [
      { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'run_cmd', description: 'Run command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
    ],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a careful coding assistant. Follow instructions strictly.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Inspect the repository.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Sure, let me read the files.' }] },
    ],
    ...overrides,
  };
}

test('normal append preserves prefix with zero loss', () => {
  const prev = makeReq();
  const next = makeReq({
    messages: [
      ...prev.messages,
      { role: 'user', content: [{ type: 'text', text: 'Now check tests too.' }] },
    ],
  });
  const res = compareRequests(prev, next, {
    minLostTokens: 50_000,
    minLossRatio: 0.2,
    previousPromptTokens: 100_000,
    previousCompletedAt: 1000,
    now: 31_000,
  });
  assert.equal(res.lossRatio, 0);
  assert.equal(res.lossTokens, 0);
  assert.equal(res.significant, false);
  assert.equal(res.changes.length, 0);
  assert.equal(res.idleMs, 30_000);
  assert.equal(res.likelyServerEviction, false);
});

test('attachment blocks normalize deterministically without false positives', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const img = {
    type: 'image',
    attachment: { attachmentId: digest, mediaType: 'image/png', width: 800, height: 600, bytes: 120_000 },
  };
  const file = {
    type: 'file',
    attachment: { attachmentId: digest, name: 'spec.md', bytes: 4096 },
  };
  const prev = makeReq({
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System' }] },
      { role: 'user', content: [{ type: 'text', text: 'See image and file' }, img, file] },
    ],
  });
  const next = makeReq({
    messages: [
      ...prev.messages,
      { role: 'assistant', content: [{ type: 'text', text: 'Reviewed.' }] },
    ],
  });
  const res = compareRequests(prev, next, { previousPromptTokens: 80_000 });
  assert.equal(res.unknown, false);
  assert.equal(res.lossTokens, 0);
  assert.equal(res.significant, false);
});

test('detects exact tool add/remove/schema change, system divergence, history compaction, and idle TTL', () => {
  const prev = makeReq();
  const next = makeReq({
    tools: [
      { name: 'read_file', description: 'Read a file v2', parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'number' } } } },
      { name: 'web_search', description: 'Search web', parameters: { type: 'object' } },
    ],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a careful coding assistant. NEW DYNAMIC RULE ADDED.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Compacted summary.' }] },
    ],
  });

  const res = compareRequests(prev, next, {
    minLostTokens: 50_000,
    minLossRatio: 0.2,
    previousPromptTokens: 120_000,
    previousCompletedAt: 0,
    now: 900_000, // 15 minutes
    idleTtlHintMs: 600_000,
  });

  assert.equal(res.significant, true);
  assert.equal(res.likelyServerEviction, true);
  assert.equal(res.idleMs, 900_000);
  assert.ok(res.estimatedExtraCost.extraCostCny > 0);

  const toolsCh = res.changes.find(c => c.kind === 'tools');
  assert.deepEqual(toolsCh.added, ['web_search']);
  assert.deepEqual(toolsCh.removed, ['run_cmd']);
  assert.equal(toolsCh.changed[0].name, 'read_file');
  assert.match(toolsCh.changed[0].detail, /描述变更/);
  assert.match(toolsCh.changed[0].detail, /参数 schema 变更/);

  const sysCh = res.changes.find(c => c.kind === 'system');
  assert.ok(sysCh);
  assert.match(sysCh.newExcerpt, /NEW DYNAMIC RULE/);

  const histCh = res.changes.find(c => c.kind === 'history');
  assert.ok(histCh);
  assert.equal(histCh.firstDiffIndex, 0);
});

test('detectActualMiss triggers WARN when cacheReadTokens drops significantly below previous promptTokens', () => {
  const miss = detectActualMiss({
    previousUsage: { promptTokens: 200_000 },
    currentUsage: { inputTokens: 185_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, outputTokens: 1500 },
    diffResult: { idleMs: 45_000, likelyServerEviction: false, changes: [{ kind: 'tools', message: '工具声明变化' }] },
    model: 'deepseek-chat',
    config: { minLostTokens: 50_000, minLossRatio: 0.2 },
  });
  assert.ok(miss);
  assert.equal(miss.actualLostTokens, 180_000);
  assert.equal(miss.actualLossRatio, 0.9);
  assert.equal(miss.changes.length, 1);
  assert.ok(miss.estimatedExtraCost.extraCostCny > 0);

  const noMiss = detectActualMiss({
    previousUsage: { promptTokens: 200_000 },
    currentUsage: { inputTokens: 2_000, cacheReadTokens: 199_000, cacheWriteTokens: 0 },
    config: { minLostTokens: 50_000, minLossRatio: 0.2 },
  });
  assert.equal(noMiss, null);
});
