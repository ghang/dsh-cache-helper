#!/usr/bin/env node
/**
 * Real-DSH + Real-DeepSeek end-to-end regression suite for dsh-cache-helper.
 *
 * Boots an isolated `dsh web` instance with a temporary DSH_HOME, copies the
 * local DeepSeek credentials file (never logged or modified), installs the
 * built .tgz plugin, authenticates via the localhost token URL, and drives
 * 6 positive & negative scenarios through real DeepSeek API calls.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TGZ = join(ROOT, '.release', 'dsh-cache-helper.tgz');
const SOURCE_CREDS = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml');

function parseArgs(argv) {
  let tgz = DEFAULT_TGZ;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tgz' && argv[i + 1]) tgz = resolve(argv[++i]);
  }
  return { tgz };
}

async function poll(fn, { timeoutMs = 45_000, intervalMs = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function startDshWeb({ dshHome, env }) {
  const proc = spawn('dsh', ['web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: { ...env, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let buf = '';
  const onData = chunk => { buf += chunk.toString('utf8'); };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);

  const loginUrl = await poll(() => {
    if (proc.exitCode !== null) {
      throw new Error(`dsh web exited early (${proc.exitCode}): ${buf.slice(-1000)}`);
    }
    const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/.exec(buf);
    return m ? m[0] : null;
  }, { timeoutMs: 25_000, intervalMs: 200, label: 'dsh web startup URL' });

  return { proc, loginUrl, getLogs: () => buf };
}

function stopProcessGroup(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  }
}

async function run() {
  const { tgz } = parseArgs(process.argv.slice(2));
  if (!existsSync(tgz)) throw new Error(`Missing plugin tarball: ${tgz}`);
  if (!existsSync(SOURCE_CREDS)) throw new Error(`Missing DSH credentials file: ${SOURCE_CREDS}`);

  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-cache-helper-e2e-'));
  const dshHome = join(tempRoot, 'dsh-home');
  const workDir = join(tempRoot, 'workspace');
  mkdirSync(dshHome, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true });
  copyFileSync(SOURCE_CREDS, join(dshHome, '.credentials.yaml'));
  chmodSync(join(dshHome, '.credentials.yaml'), 0o600);

  console.log('→ Installing plugin tarball into isolated DSH_HOME...');
  execFileSync('dsh', ['plugin', '--profile', 'web', 'add', tgz], {
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: 'pipe',
  });

  writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    '    provider: deepseek-account',
    '    model: deepseek-flash',
    '    reasoningEffort: low',
    '- id: cache-helper',
    '  name: dsh-cache-helper',
    '  config:',
    '    minLostTokens: 200',
    '    minLossRatio: 0.15',
    '    idleTtlHintMinutes: 10',
    '    childProtection: block',
    '',
  ].join('\n'), 'utf8');

  let proc;
  try {
    console.log('→ Booting isolated dsh web (0.3.0-rc.3)...');
    const server = await startDshWeb({ dshHome, env: process.env });
    proc = server.proc;
    const parsed = new URL(server.loginUrl);
    const baseUrl = `${parsed.protocol}//${parsed.host}`;

    // Exchange login token for owner session cookie
    const loginRes = await fetch(server.loginUrl, { redirect: 'manual' });
    const rawCookie = loginRes.headers.get('set-cookie');
    assert.ok(rawCookie, 'Expected Set-Cookie from token login');
    const cookie = rawCookie.split(';', 1)[0];

    const api = async (method, path, body) => {
      const res = await fetch(`${baseUrl}/dsh-cache-helper/api${path}`, {
        method,
        headers: {
          Origin: baseUrl,
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    };

    const rpc = async (method, request) => {
      const res = await fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          Cookie: cookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method,
          payload: { args: { request } },
        }),
      });
      const json = await res.json();
      if (json?.result?.ok === false) {
        throw new Error(`RPC ${method} failed: ${JSON.stringify(json.result.error)}`);
      }
      return json?.result?.value ?? json;
    };

    // Case 1 [Negative]: Unauthenticated request must be rejected (401/403)
    const unauth = await fetch(`${baseUrl}/dsh-cache-helper/api/pending`);
    assert.ok([401, 403].includes(unauth.status), `Expected 401/403 for unauthenticated request, got ${unauth.status}`);
    console.log(`✔ Case 1 [Negative - Auth]: unauthenticated /pending rejected with HTTP ${unauth.status}`);

    // Case 2 [Positive]: Create session + Turn 1 cold start on real DeepSeek (no gate pause)
    const created = await rpc('session/create', { cwd: workDir });
    const sid = created.sessionId;
    assert.ok(sid, 'Expected sessionId from session/create');
    await rpc('session/prompt', {
      sessionId: sid,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '请只回复 OK，不要调用任何工具。' }],
    });
    const turn1 = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
      return s.data?.latest?.usage?.promptTokens > 0 ? s.data : null;
    }, { timeoutMs: 45_000, label: 'Turn 1 real DeepSeek completion' });
    assert.equal(turn1.pending, null);
    console.log(`✔ Case 2 [Positive - Cold Start]: turn=${turn1.latest.turn} promptTokens=${turn1.latest.usage.promptTokens} cacheRead=${turn1.latest.usage.cacheReadTokens}`);

    // Case 3 [Positive]: Normal append Turn 2 preserves prefix (no gate, no warn)
    await rpc('session/prompt', {
      sessionId: sid,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '请只回复 OK2，不要调用任何工具。' }],
    });
    const turn2 = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
      return (s.data?.latest?.turn ?? 0) >= 2 && s.data.latest.at > turn1.latest.at ? s.data : null;
    }, { timeoutMs: 45_000, label: 'Turn 2 real DeepSeek completion' });
    assert.equal(turn2.warnings.length, 0, 'Expected zero warnings on normal append');
    console.log(`✔ Case 3 [Positive - Normal Append]: turn=${turn2.latest.turn} promptTokens=${turn2.latest.usage.promptTokens} cacheRead=${turn2.latest.usage.cacheReadTokens}`);

    // Case 4 [Negative]: Switch model -> trigger pre-send gate -> One-Click Analyze (pending) -> Cancel
    await rpc('session/selectModel', { sessionId: sid, provider: 'deepseek-account', model: 'deepseek-v4-pro' });
    await rpc('session/prompt', {
      sessionId: sid,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '请只回复 OK3，不要调用任何工具。' }],
    });
    const pending1 = await poll(async () => {
      const p = await api('GET', `/pending?sessionId=${encodeURIComponent(sid)}`);
      return p.data?.count === 1 ? p.data.pending[0] : null;
    }, { timeoutMs: 25_000, label: 'Case 4 pre-send gate pause' });
    assert.ok(pending1.changes.some(c => c.kind === 'route'), 'Expected route change in diff');
    assert.ok(pending1.estimatedExtraCost?.extraCostCny > 0, 'Expected positive extraCostCny');

    const analyzePending = await api('POST', '/analyze-session', {
      sourceSessionId: sid,
      trigger: 'pending',
      pendingId: pending1.id,
    });
    assert.equal(analyzePending.status, 200);
    assert.equal(analyzePending.data?.ok, true);
    assert.ok(analyzePending.data?.sessionId, 'Expected new analyst sessionId');

    // Original pending request MUST remain safely paused while analyst session runs
    const stillPaused = await api('GET', `/pending?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(stillPaused.data.count, 1, 'Pending send must remain paused after clicking analyze');

    const analyst1 = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(analyzePending.data.sessionId)}`);
      return s.data?.latest?.usage?.promptTokens > 0 ? s.data : null;
    }, { timeoutMs: 60_000, label: 'Case 4 analyst session real DeepSeek response' });

    const cancelRes = await api('POST', '/decision', {
      sessionId: sid,
      id: pending1.id,
      fingerprint: pending1.fingerprint,
      decision: 'cancel',
    });
    assert.equal(cancelRes.status, 200);
    const afterCancel = await api('GET', `/pending?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(afterCancel.data.count, 0);
    console.log(`✔ Case 4 [Negative - Gate+Analyze(pending)+Cancel]: blocked route diff (${pending1.lossTokens} tok, ¥${pending1.estimatedExtraCost.extraCostCny}), analyst session ran (${analyst1.latest.usage.promptTokens} tok), then cancelled cleanly`);

    // Case 5 [Negative]: Risky send -> Confirm -> Real WARN -> One-Click Analyze (WARN) -> Dismiss
    await rpc('session/prompt', {
      sessionId: sid,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '请只回复 OK4，不要调用任何工具。' }],
    });
    const pending2 = await poll(async () => {
      const p = await api('GET', `/pending?sessionId=${encodeURIComponent(sid)}`);
      return p.data?.count === 1 ? p.data.pending[0] : null;
    }, { timeoutMs: 25_000, label: 'Case 5 pre-send gate pause' });
    const confirmRes = await api('POST', '/decision', {
      sessionId: sid,
      id: pending2.id,
      fingerprint: pending2.fingerprint,
      decision: 'confirm',
    });
    assert.equal(confirmRes.status, 200);

    const warnSession = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
      return s.data?.warnings?.length >= 1 ? s.data : null;
    }, { timeoutMs: 45_000, label: 'Case 5 real post-call WARN' });
    const warn = warnSession.warnings[0];
    assert.ok(warn.actualLostTokens >= 200, 'Expected actualLostTokens >= 200');
    assert.ok(warn.estimatedExtraCost?.extraCostCny > 0, 'Expected positive WARN extraCostCny');

    const analyzeWarn = await api('POST', '/analyze-session', {
      sourceSessionId: sid,
      trigger: 'warning',
      warningId: warn.id,
    });
    assert.equal(analyzeWarn.status, 200);
    assert.equal(analyzeWarn.data?.ok, true);
    const analyst2 = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(analyzeWarn.data.sessionId)}`);
      return s.data?.latest?.usage?.promptTokens > 0 ? s.data : null;
    }, { timeoutMs: 60_000, label: 'Case 5 analyst session real DeepSeek response' });

    const dismissRes = await api('POST', '/warnings/dismiss', { id: warn.id });
    assert.equal(dismissRes.status, 200);
    const afterDismiss = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(afterDismiss.data.warnings.length, 0);
    console.log(`✔ Case 5 [Negative - Confirm+WARN+Analyze(warn)+Dismiss]: actualLost=${warn.actualLostTokens} tok (¥${warn.estimatedExtraCost.extraCostCny}), analyst session ran (${analyst2.latest.usage.promptTokens} tok), dismissed cleanly`);

    // Case 6 [Negative]: Ignore Session -> Auto-bypass subsequent risky change -> Restore
    await rpc('session/selectModel', { sessionId: sid, provider: 'deepseek-account', model: 'deepseek-flash' });
    await rpc('session/prompt', {
      sessionId: sid,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '请只回复 OK5，不要调用任何工具。' }],
    });
    const pending3 = await poll(async () => {
      const p = await api('GET', `/pending?sessionId=${encodeURIComponent(sid)}`);
      return p.data?.count === 1 ? p.data.pending[0] : null;
    }, { timeoutMs: 25_000, label: 'Case 6 pre-send gate before ignore' });
    const prevAt = warnSession.latest.at;
    const ignoreRes = await api('POST', '/decision', {
      sessionId: sid,
      id: pending3.id,
      fingerprint: pending3.fingerprint,
      decision: 'ignore',
    });
    assert.equal(ignoreRes.status, 200);
    const afterIgnoreTurn = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
      return s.data?.ignored === true && s.data?.latest?.at > prevAt ? s.data : null;
    }, { timeoutMs: 45_000, label: 'Case 6 ignored session turn completion' });

    // Subsequent risky route change must NOT trigger gate while ignored
    await rpc('session/selectModel', { sessionId: sid, provider: 'deepseek-account', model: 'deepseek-v4-pro' });
    await rpc('session/prompt', {
      sessionId: sid,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '请只回复 OK6，不要调用任何工具。' }],
    });
    const afterBypassTurn = await poll(async () => {
      const s = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
      return s.data?.latest?.at > afterIgnoreTurn.latest.at ? s.data : null;
    }, { timeoutMs: 45_000, label: 'Case 6 bypassed risky turn completion' });
    assert.equal(afterBypassTurn.pending, null);

    // Restore check
    const restoreRes = await api('POST', '/sessions/ignored', { sessionId: sid, ignored: false });
    assert.equal(restoreRes.status, 200);
    const restored = await api('GET', `/session?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(restored.data.ignored, false);
    console.log('✔ Case 6 [Negative - Ignore+Bypass+Restore]: ignore approved pending send, bypassed next risky route change, and restored check cleanly');

    console.log('\nALL 6 REAL-DSH + REAL-DEEPSEEK E2E CASES PASSED.');
  } finally {
    stopProcessGroup(proc);
    await new Promise(r => setTimeout(r, 800));
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error(`✘ E2E FAILED: ${err.stack || err.message}`);
  process.exit(1);
});
