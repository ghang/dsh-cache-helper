/** Runtime policy snapshots. Host ConfigForms owns validation/persistence/CAS. */
export const POLICY_DEFAULTS = Object.freeze({
  minLostTokens: 50_000,
  minLossRatio: 0.2,
  idleTtlHintMinutes: 10,
  childProtection: 'block',
});

export const POLICY_FIELDS = Object.freeze(Object.keys(POLICY_DEFAULTS));

export class PolicyError extends Error {
  constructor(field) {
    super(field ? `缓存策略字段 ${field} 的类型或范围无效。` : '缓存策略必须是配置对象。');
    this.name = 'PolicyError';
    this.code = 'CACHE_HELPER_INVALID_POLICY';
    this.status = 400;
  }
}

function readValue(value) {
  return value && typeof value.get === 'function' ? value.get() : value;
}

function resolvePolicy(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new PolicyError();
  const values = {};
  for (const field of POLICY_FIELDS) {
    const resolved = readValue(config[field]);
    const value = resolved === undefined ? POLICY_DEFAULTS[field] : resolved;
    let valid = false;
    if (field === 'minLossRatio') {
      valid = typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    } else if (field === 'childProtection') {
      valid = value === 'block' || value === 'observe';
    } else if (field === 'idleTtlHintMinutes') {
      valid = Number.isSafeInteger(value) && value >= 1 && value <= 1440;
    } else {
      valid = Number.isSafeInteger(value) && value >= 1;
    }
    if (!valid) throw new PolicyError(field);
    values[field] = value;
  }
  return Object.freeze(values);
}

/**
 * Observe accepted Host config values without reloading the plugin or owning
 * another settings document.
 */
export class PolicyStore {
  #config;
  #snapshot;

  constructor(config = {}) {
    this.#config = config;
    this.#snapshot = Object.freeze({ version: 1, values: resolvePolicy(config) });
  }

  snapshot() { return this.#snapshot; }

  updateResolvedConfig(config = this.#config) {
    const values = resolvePolicy(config);
    this.#config = config;
    if (POLICY_FIELDS.every(field => values[field] === this.#snapshot.values[field])) return this.#snapshot;
    this.#snapshot = Object.freeze({ version: this.#snapshot.version + 1, values });
    return this.#snapshot;
  }
}
