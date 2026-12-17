import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';

const MAX_DISMISSED = 500;
const MAX_IGNORED = 500;

/**
 * Persistent v2 preference store (`$DSH_HOME/storages/cache-helper/web-state.json`).
 * Preserves existing dismissed warning IDs and ignored session IDs across upgrades.
 */
export class CacheStateStore {
  #path;
  #dismissed = new Set();
  #ignored = new Set();
  #writeQueue = Promise.resolve();

  constructor(statePath) {
    this.#path = statePath ?? join(resolveDshHome(), 'storages', 'cache-helper', 'web-state.json');
  }

  get path() { return this.#path; }

  async init() {
    try {
      const raw = await readFile(this.#path, 'utf8');
      const data = JSON.parse(raw);
      const dismissed = Array.isArray(data?.dismissed) ? data.dismissed : [];
      const ignored = Array.isArray(data?.ignoredSessions) ? data.ignoredSessions : [];
      this.#dismissed = new Set(dismissed.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 256).slice(-MAX_DISMISSED));
      this.#ignored = new Set(ignored.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 200).slice(-MAX_IGNORED));
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.#dismissed = new Set();
        this.#ignored = new Set();
      }
    }
  }

  isDismissed(id) { return this.#dismissed.has(id); }
  isIgnored(sessionId) { return this.#ignored.has(sessionId); }
  ignoredSessions() { return [...this.#ignored]; }

  async dismissWarning(id) {
    if (typeof id !== 'string' || !id || id.length > 256) throw new Error('无效的告警 ID。');
    this.#dismissed.delete(id);
    this.#dismissed.add(id);
    while (this.#dismissed.size > MAX_DISMISSED) this.#dismissed.delete(this.#dismissed.values().next().value);
    await this.#persist();
    return { ok: true, id };
  }

  async setIgnored(sessionId, ignored) {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200 || typeof ignored !== 'boolean') {
      throw new Error('无效的会话忽略参数。');
    }
    if (ignored) {
      this.#ignored.delete(sessionId);
      this.#ignored.add(sessionId);
      while (this.#ignored.size > MAX_IGNORED) this.#ignored.delete(this.#ignored.values().next().value);
    } else {
      this.#ignored.delete(sessionId);
    }
    await this.#persist();
    return { ok: true, sessionId, ignored };
  }

  async #persist() {
    const task = this.#writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(this.#path), { recursive: true });
      const tmp = `${this.#path}.${randomUUID()}.tmp`;
      const payload = JSON.stringify({
        version: 2,
        dismissed: [...this.#dismissed],
        ignoredSessions: [...this.#ignored],
      }, null, 2);
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.#path);
    });
    this.#writeQueue = task;
    return task;
  }
}
