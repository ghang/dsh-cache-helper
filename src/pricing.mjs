/**
 * Pure DeepSeek local tariff estimator for cache-miss extra cost preview.
 * Clearly marks all figures as local estimates (`estimated: true`), never billing truth.
 */

const DEFAULT_USD_TO_CNY = 7.2;

// Standard DeepSeek API list rates (CNY per 1M tokens, peak reference).
// Off-peak (Beijing 00:30-08:30) is 50% of peak list rate.
const MODEL_TARIFFS_CNY_PER_M = Object.freeze({
  'deepseek-chat': { uncached: 2.0, cacheHit: 0.2, offPeakMultiplier: 0.5 },
  'deepseek-v3': { uncached: 2.0, cacheHit: 0.2, offPeakMultiplier: 0.5 },
  'deepseek-flash': { uncached: 2.0, cacheHit: 0.2, offPeakMultiplier: 0.5 },
  'deepseek-v4-pro': { uncached: 4.0, cacheHit: 1.0, offPeakMultiplier: 0.5 },
  'deepseek-reasoner': { uncached: 4.0, cacheHit: 1.0, offPeakMultiplier: 0.25 },
  'deepseek-r1': { uncached: 4.0, cacheHit: 1.0, offPeakMultiplier: 0.25 },
});

const FALLBACK_TARIFF_CNY_PER_M = Object.freeze({
  uncached: 2.0,
  cacheHit: 0.2,
  offPeakMultiplier: 0.5,
});

function shanghaiMinutesOfDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return (hour % 24) * 60 + minute;
}

/**
 * DeepSeek off-peak discount window runs 00:30–08:30 Asia/Shanghai (minutes 30..509).
 */
export function isBeijingOffPeak(at = Date.now()) {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) return false;
  const mins = shanghaiMinutesOfDay(date);
  return mins >= 30 && mins < 8 * 60 + 30;
}

function resolveTariff(model) {
  const raw = String(model ?? '').trim().toLowerCase();
  for (const [key, tariff] of Object.entries(MODEL_TARIFFS_CNY_PER_M)) {
    if (raw === key || raw.startsWith(`${key}-`) || raw.includes(key)) {
      return { tariff, modelMatched: true };
    }
  }
  return { tariff: FALLBACK_TARIFF_CNY_PER_M, modelMatched: false };
}

/**
 * Estimate incremental CNY/USD cost incurred by losing `lostTokens` of cached prefix
 * (difference between uncached input rate and cache-hit rate).
 */
export function estimateExtraCost({ lostTokens, model, at = Date.now() } = {}) {
  if (!Number.isFinite(lostTokens) || lostTokens <= 0) return null;
  const offPeak = isBeijingOffPeak(at);
  const { tariff, modelMatched } = resolveTariff(model);
  const factor = offPeak ? tariff.offPeakMultiplier : 1;
  const deltaPerMillionCny = Math.max(0, (tariff.uncached - tariff.cacheHit) * factor);
  const extraCostCny = Number(((lostTokens / 1_000_000) * deltaPerMillionCny).toFixed(4));
  const extraCostUsd = Number((extraCostCny / DEFAULT_USD_TO_CNY).toFixed(4));
  return {
    estimated: true,
    source: 'local-deepseek-tariff',
    extraCostCny,
    extraCostUsd,
    period: offPeak ? 'off-peak' : 'peak',
    periodLabel: offPeak ? '低谷档(优惠)' : '高峰档',
    modelMatched,
    disclaimer: modelMatched ? '按本地 DeepSeek 参考价表估算，非账单实扣' : '未知模型按标准参考价估算，非账单实扣',
  };
}
