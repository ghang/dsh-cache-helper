import test from 'node:test';
import assert from 'node:assert/strict';
import { importTarget } from './module-root.mjs';

const { isBeijingOffPeak, estimateExtraCost } = await importTarget('pricing.mjs');

test('isBeijingOffPeak detects 00:30–08:30 Asia/Shanghai accurately', () => {
  // 2026-12-17 02:00 CST == 2026-12-16T18:00:00Z
  assert.equal(isBeijingOffPeak(Date.parse('2026-12-16T18:00:00Z')), true);
  // 2026-12-17 08:29 CST == 2026-12-17T00:29:00Z
  assert.equal(isBeijingOffPeak(Date.parse('2026-12-17T00:29:00Z')), true);
  // 2026-12-17 08:30 CST == 2026-12-17T00:30:00Z (peak starts)
  assert.equal(isBeijingOffPeak(Date.parse('2026-12-17T00:30:00Z')), false);
  // 2026-12-17 18:00 CST == 2026-12-17T10:00:00Z
  assert.equal(isBeijingOffPeak(Date.parse('2026-12-17T10:00:00Z')), false);
});

test('estimateExtraCost computes peak vs off-peak CNY estimates with disclaimers', () => {
  const peak = estimateExtraCost({
    lostTokens: 500_000,
    model: 'deepseek-chat',
    at: Date.parse('2026-12-17T10:00:00Z'),
  });
  assert.equal(peak.estimated, true);
  assert.equal(peak.period, 'peak');
  assert.equal(peak.modelMatched, true);
  assert.equal(peak.extraCostCny, 0.9); // 0.5M * (2.0 - 0.2) = 0.9 CNY

  const offPeak = estimateExtraCost({
    lostTokens: 500_000,
    model: 'deepseek-chat',
    at: Date.parse('2026-12-16T18:00:00Z'),
  });
  assert.equal(offPeak.period, 'off-peak');
  assert.equal(offPeak.extraCostCny, 0.45);

  const reasoner = estimateExtraCost({
    lostTokens: 1_000_000,
    model: 'deepseek-reasoner',
    at: Date.parse('2026-12-17T10:00:00Z'),
  });
  assert.equal(reasoner.extraCostCny, 3.0);

  assert.equal(estimateExtraCost({ lostTokens: 0, model: 'deepseek-chat' }), null);
});
