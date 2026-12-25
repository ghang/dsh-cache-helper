import { createHash, randomUUID } from 'node:crypto';
import z from '@deepseek-ai/schemastery';
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { GateController, GateError } from './gate.mjs';
import { PolicyStore } from './policy.mjs';
import { ChildControl } from './child-control.mjs';
import { CacheStateStore } from './state-store.mjs';
import {
  DEFAULT_TTL_HINT_MS,
  compareRequests,
  detectActualMiss,
  normalizeRequest,
  normalizeUsage,
} from './diff.mjs';
import { launchAnalysisSession } from './analyzer-session.mjs';

export const name = 'cache-helper';
export const inject = ['llm', 'sessions', 'webServer'];

export const Config = z.object({
  minLostTokens: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(50000).volatile().description('旧前缀预计损失 Token 下限'),
  minLossRatio: z.number().min(0).max(1).default(0.2).volatile().description('旧前缀预计损失比例下限'),
  idleTtlHintMinutes: z.natural().min(1).max(1440).default(10).volatile().description('提示服务端可能自然过期的空闲分钟阈值'),
  childProtection: z.union(['observe', 'block']).default('block').volatile().description('子 Agent 缓存风险：观察或等待浏览器确认'),
});

const MAX_TRACKED_SESSIONS = 128;
const MAX_WARNINGS_PER_SESSION = 50;

function readConfig(raw = {}) {
  const childProtection = raw.childProtection?.get?.() ?? raw.childProtection ?? 'block';
  if (!['observe', 'block'].includes(childProtection)) {
    throw new GateError('无效的子 Agent 保护模式。', 'CACHE_HELPER_BAD_DECISION');
  }
  const childPendingTimeoutMs = raw.childPendingTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(childPendingTimeoutMs) || childPendingTimeoutMs < 1 || childPendingTimeoutMs > 120_000) {
    throw new GateError('子 Agent 待确认期限必须在 1ms 到 120s 以内。', 'CACHE_HELPER_BAD_DECISION');
  }
  return {
    minLostTokens: 50_000,
    minLossRatio: 0.2,
    idleTtlHintMinutes: 10,
    ...raw,
    childProtection,
    childPendingTimeoutMs,
  };
}

function targetMetaOf(session) {
  const events = session?.snapshotEvents?.() ?? [];
  let title = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'session/title' && typeof ev.data?.title === 'string') {
      title = ev.data.title.slice(0, 4096);
      break;
    }
  }
  const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd.slice(0, 4096) : null;
  const project = cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
  return { title, cwd, project };
}

function turnStepOf(session) {
  const events = session?.snapshotEvents?.() ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'step/start') {
      return { turn: ev.data?.turn ?? null, step: ev.data?.step ?? null };
    }
  }
  return { turn: null, step: null };
}

function sessionRoleIdentity(session, runtimeIdentity) {
  const header = session?.header ?? {};
  const isSub = header.origin === 'subagent' || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
  const directParentId = runtimeIdentity?.directParentId ?? header.parentSession ?? null;
  const rootSessionId = runtimeIdentity?.rootSessionId ?? header.rootSession ?? directParentId ?? session?.id ?? null;
  if (runtimeIdentity) {
    return {
      ...runtimeIdentity,
      role: runtimeIdentity.role ?? 'sub',
      directParentId,
      rootSessionId,
    };
  }
  return {
    role: isSub ? 'sub' : 'main',
    directParentId,
    rootSessionId,
  };
}

function requestFingerprint(options, eventsLen) {
  return createHash('sha256').update(JSON.stringify({
    eventsLen,
    provider: options.provider,
    model: options.model,
    messages: options.messages,
    system: options.system,
    tools: options.tools,
    toolHistory: options.toolHistory,
    reasoningEffort: options.reasoningEffort,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    stop: options.stop,
  })).digest('hex');
}

function bootstrapSessionTurns(session, state) {
  const events = session?.snapshotEvents?.() ?? [];
  for (const ev of events) {
    if (ev?.type !== 'assistant/message') continue;
    const usage = normalizeUsage(ev.data?.usage);
    if (!usage) continue;
    const turn = ev.data?.turn;
    const step = ev.data?.step ?? null;
    if (Number.isSafeInteger(turn)) {
      state.turns.set(turn, { turn, step, usage, at: ev.time ?? null });
    }
    state.latest = { turn: turn ?? null, step, usage, at: ev.time ?? null };
  }
}

async function readJsonBody(req) {
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw Object.assign(new Error('需要 application/json。'), { status: 415 });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 65536) throw Object.assign(new Error('请求体过大。'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('无效的 JSON。'), { status: 400 });
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

export async function createCacheHelper(ctx, userConfig = {}) {
  let config = readConfig(userConfig);
  const policy = new PolicyStore(config);
  config = { ...config, ...policy.snapshot().values };

  const gate = new GateController();
  const stateStore = new CacheStateStore(config.statePath);
  await stateStore.init();

  const children = new ChildControl(ctx, {
    gate,
    ...(config.childStopTimeoutMs ? { stopTimeoutMs: config.childStopTimeoutMs } : {}),
  });

  const sessionsMap = new Map();
  const ensureSessionState = (session) => {
    const id = session.id;
    let rec = sessionsMap.get(id);
    if (!rec) {
      rec = {
        id,
        turns: new Map(),
        latest: null,
        warnings: [],
        lastCall: null,
      };
      bootstrapSessionTurns(session, rec);
      sessionsMap.set(id, rec);
      while (sessionsMap.size > MAX_TRACKED_SESSIONS) {
        sessionsMap.delete(sessionsMap.keys().next().value);
      }
    } else {
      sessionsMap.delete(id);
      sessionsMap.set(id, rec);
    }
    return rec;
  };

  const disposers = [];
  let disposed = false;

  const api = {
    gate,
    policy,
    children,
    stateStore,

    updateResolvedConfig(next) {
      const resolved = readConfig(next);
      const snapshot = policy.updateResolvedConfig(resolved);
      config = { ...config, ...resolved, ...snapshot.values };
      return snapshot;
    },

    async setIgnored(data) {
      if (!data || typeof data.sessionId !== 'string' || !data.sessionId || typeof data.ignored !== 'boolean') {
        throw new GateError('无效的会话忽略设置。', 'CACHE_HELPER_BAD_DECISION');
      }
      if (disposed) throw new GateError('缓存插件已卸载，请重新发送。');
      const pending = gate.pendingFor(data.sessionId);
      if (data.ignored && (pending || data.id !== undefined)) gate.check(data);
      const previous = stateStore.isIgnored(data.sessionId);
      await stateStore.setIgnored(data.sessionId, data.ignored);
      if (data.ignored && pending) {
        try {
          gate.decide({ ...data, decision: 'confirm' });
        } catch (err) {
          await stateStore.setIgnored(data.sessionId, previous);
          throw err;
        }
      }
      return { ok: true, sessionId: data.sessionId, ignored: data.ignored };
    },

    decide(data) {
      if (data?.decision === 'ignore') return api.setIgnored({ ...data, ignored: true });
      return gate.decide(data ?? {});
    },

    pending(options = {}) {
      const pending = gate.list(options);
      return {
        pending,
        count: pending.length,
        observations: children.observations(options),
        stops: children.stops(options),
        reachability: children.reachability(),
        childProtection: config.childProtection,
      };
    },

    getSession(sessionId) {
      const session = ctx.sessions.get(sessionId);
      const rec = session ? ensureSessionState(session) : sessionsMap.get(sessionId);
      const meta = session ? targetMetaOf(session) : { title: null, cwd: null, project: null };
      const pending = gate.pendingFor(sessionId);
      const childrenPending = gate.list({ sessionId }).filter(item => item.sessionId !== sessionId);
      const warnings = (rec?.warnings ?? []).filter(w => !stateStore.isDismissed(w.id));
      return {
        sessionId,
        ...meta,
        ignored: stateStore.isIgnored(sessionId),
        latest: rec?.latest ?? null,
        turns: rec ? Object.fromEntries(rec.turns) : {},
        warnings,
        pending,
        childrenPending,
        childObservation: children.observations({ sessionId }),
        config: { ...policy.snapshot().values },
      };
    },

    async analyzeInNewSession(payload, signal) {
      if (!payload || typeof payload.sourceSessionId !== 'string' || !payload.sourceSessionId) {
        throw new GateError('缺少有效的源会话 ID。', 'CACHE_HELPER_BAD_DECISION');
      }
      const { sourceSessionId, trigger, warningId, pendingId } = payload;
      const session = ctx.sessions.get(sourceSessionId);
      const rec = session ? ensureSessionState(session) : sessionsMap.get(sourceSessionId);
      const meta = session ? targetMetaOf(session) : { title: null, cwd: null, project: null };

      let context;
      if (trigger === 'pending') {
        const item = gate.pendingFor(sourceSessionId);
        if (!item || (pendingId && item.id !== pendingId)) {
          throw new GateError('该待确认请求已过期或不存在，无法据此创建分析。', 'CACHE_HELPER_STALE');
        }
        context = {
          trigger: 'pending',
          sourceSessionId,
          title: item.title ?? meta.title,
          cwd: item.cwd ?? meta.cwd,
          project: item.project ?? meta.project,
          provider: item.provider ?? rec?.lastCall?.provider ?? null,
          model: item.model ?? rec?.lastCall?.model ?? null,
          turn: item.turn ?? null,
          step: item.step ?? null,
          idleMs: item.idleMs ?? null,
          likelyServerEviction: Boolean(item.likelyServerEviction),
          previousPromptTokens: item.previousPromptTokens ?? null,
          lostTokens: item.lossTokens ?? null,
          lossRatio: item.lossRatio ?? null,
          estimatedExtraCost: item.estimatedExtraCost ?? null,
          changes: item.changes ?? [],
        };
      } else {
        const warn = (rec?.warnings ?? []).find(w => w.id === warningId) ?? rec?.warnings?.at(-1);
        if (!warn) {
          throw new GateError('未找到对应的缓存告警记录，无法创建分析。', 'CACHE_HELPER_BAD_DECISION');
        }
        context = {
          trigger: 'warning',
          sourceSessionId,
          title: meta.title,
          cwd: meta.cwd,
          project: meta.project,
          provider: warn.provider ?? null,
          model: warn.model ?? null,
          turn: warn.turn ?? null,
          step: warn.step ?? null,
          idleMs: warn.idleMs ?? null,
          likelyServerEviction: Boolean(warn.likelyServerEviction),
          previousPromptTokens: warn.previousPromptTokens ?? null,
          lostTokens: warn.actualLostTokens ?? null,
          lossRatio: warn.actualLossRatio ?? null,
          usage: warn.usage ?? null,
          estimatedExtraCost: warn.estimatedExtraCost ?? null,
          changes: warn.changes ?? [],
        };
      }

      return launchAnalysisSession(ctx, context, signal);
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      gate.dispose();
      await children.dispose();
      for (const d of disposers.reverse()) await d();
    },
  };

  disposers.push(ctx.on('llm/stream', async function* (options, next) {
    if (disposed) throw new GateError('缓存插件已卸载，请重新发送。');
    const strategy = policy.snapshot().values;
    const idleTtlHintMs = (strategy.idleTtlHintMinutes ?? 10) * 60_000 || DEFAULT_TTL_HINT_MS;
    const isLoop = isAgentLoopRequest(options) && !options.purpose;

    let session;
    let rec;
    let currNormalized;
    let diffResult = null;
    let turn = null;
    let step = null;

    if (isLoop) {
      session = ctx.sessions.get(options.sessionId);
      if (!session) throw new GateError('缓存检查无法读取当前会话，已阻止发送。', 'CACHE_HELPER_SESSION_UNAVAILABLE');
      rec = ensureSessionState(session);
      ({ turn, step } = turnStepOf(session));

      let modelInfo = {};
      try {
        modelInfo = await ctx.llm.resolveModelInfo(options.provider, options.model, options.signal) ?? {};
      } catch {
        modelInfo = {};
      }

      currNormalized = normalizeRequest(options, {
        toolUpdate: modelInfo.toolUpdate,
        systemPromptUpdate: modelInfo.systemPromptUpdate,
      });

      const now = Date.now();
      if (rec.lastCall) {
        diffResult = compareRequests(rec.lastCall.normalized, currNormalized, {
          ...strategy,
          idleTtlHintMs,
          now,
          previousPromptTokens: rec.lastCall.usage?.promptTokens ?? null,
          previousCompletedAt: rec.lastCall.completedAt ?? null,
        });
      }

      const runtimeIdentity = children.snapshot(session.id);
      const identity = sessionRoleIdentity(session, runtimeIdentity);
      const child = identity.role === 'sub';

      if (diffResult?.significant && !stateStore.isIgnored(session.id)) {
        if (child) {
          children.observe(session.id, {
            identity,
            state: strategy.childProtection === 'block' ? 'risk' : 'observed-risk',
            risk: diffResult,
          });
        }
        if (!child || strategy.childProtection === 'block') {
          if (child && (!runtimeIdentity || !children.reachability().reachable)) {
            children.observe(session.id, {
              identity,
              state: 'unsupported',
              reason: runtimeIdentity ? '确认通道不可达，本次高风险子请求已拒绝。' : '缺少原生 activation 证据，本次高风险子请求已拒绝。',
            });
            throw new GateError(
              runtimeIdentity ? '子任务缓存风险确认通道不可达，已拒绝本次发送。' : '无法确认原生子任务 activation，已拒绝本次高风险发送。',
              'CACHE_HELPER_CHILD_UNSUPPORTED',
            );
          }

          const eventsLen = session.snapshotEvents().length;
          const fp = requestFingerprint(options, eventsLen);
          const contentGen = session.surface?.contentGeneration;
          const observed = () => ctx.sessions.get(session.id) === session
            && session.surface?.contentGeneration === contentGen
            && session.snapshotEvents().length === eventsLen
            && (!child || children.matches(session.id, runtimeIdentity.activationGeneration, session));
          const valid = () => observed() && requestFingerprint(options, eventsLen) === fp;

          await gate.wait({
            ...diffResult,
            ...targetMetaOf(session),
            provider: options.provider,
            model: options.model,
            policy: { version: policy.snapshot().version, values: strategy },
            identity,
          }, {
            sessionId: session.id,
            fingerprint: fp,
            turn,
            step,
            signal: options.signal,
            validate: valid,
            observe: observed,
            ...(child ? { timeoutMs: config.childPendingTimeoutMs } : {}),
          });
          if (!valid()) throw new GateError('确认后候选已变化，本次请求未发送。', 'CACHE_HELPER_STALE');
        }
      }
    }

    options.signal?.throwIfAborted?.();
    if (disposed) throw new GateError('缓存插件已卸载，请重新发送。');

    let lastUsage = null;
    for await (const chunk of next()) {
      if (chunk?.type === 'usage' && chunk.usage) {
        lastUsage = chunk.usage;
      }
      yield chunk;
    }

    if (isLoop && rec && lastUsage) {
      const completedAt = Date.now();
      const usage = normalizeUsage(lastUsage);
      if (usage) {
        const currentTurnStep = turnStepOf(session);
        const effTurn = currentTurnStep.turn ?? turn;
        const effStep = currentTurnStep.step ?? step;
        if (Number.isSafeInteger(effTurn)) {
          rec.turns.set(effTurn, { turn: effTurn, step: effStep, usage, at: completedAt });
        }
        rec.latest = { turn: effTurn, step: effStep, usage, at: completedAt };

        const miss = detectActualMiss({
          previousUsage: rec.lastCall?.usage,
          currentUsage: usage,
          diffResult,
          model: options.model,
          at: completedAt,
          config: strategy,
        });

        if (miss) {
          rec.warnings.push({
            id: randomUUID(),
            at: completedAt,
            turn: effTurn,
            step: effStep,
            provider: options.provider,
            model: options.model,
            ...miss,
          });
          while (rec.warnings.length > MAX_WARNINGS_PER_SESSION) rec.warnings.shift();
        }

        rec.lastCall = {
          normalized: currNormalized,
          usage,
          completedAt,
          provider: options.provider,
          model: options.model,
          turn: effTurn,
          step: effStep,
        };
      }
    }
  }));

  disposers.push(ctx.on('session/disposed', session => {
    gate.cancel(session.id);
    sessionsMap.delete(session.id);
  }));

  if (config.registerHttp !== false) {
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: '/dsh-cache-helper/api',
      auth: 'required',
      handler: async (req, res, peer) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        req.once?.('aborted', abort);
        res.once?.('close', onClose);
        try {
          if (peer?.principal?.kind !== 'owner') {
            return sendJson(res, 403, { error: '仅浏览器登录用户可访问缓存助手接口。' });
          }
          const url = new URL(req.url, 'http://local');
          const path = url.pathname;

          if (req.method === 'GET' && path === '/dsh-cache-helper/api/pending') {
            return sendJson(res, 200, api.pending({ sessionId: url.searchParams.get('sessionId') || undefined }));
          }
          if (req.method === 'POST' && path === '/dsh-cache-helper/api/pending/reachable') {
            return sendJson(res, 200, children.reachable(await readJsonBody(req)));
          }
          if (req.method === 'POST' && path === '/dsh-cache-helper/api/children/stop') {
            return sendJson(res, 200, await children.stop(await readJsonBody(req)));
          }
          if (req.method === 'GET' && path === '/dsh-cache-helper/api/session') {
            const id = url.searchParams.get('sessionId');
            if (!id || id.length > 200) return sendJson(res, 400, { error: '缺少有效 sessionId。' });
            return sendJson(res, 200, api.getSession(id));
          }
          if (req.method === 'POST' && path === '/dsh-cache-helper/api/decision') {
            return sendJson(res, 200, await api.decide(await readJsonBody(req)));
          }
          if (req.method === 'GET' && path === '/dsh-cache-helper/api/sessions/ignored') {
            return sendJson(res, 200, { sessionIds: stateStore.ignoredSessions() });
          }
          if (req.method === 'POST' && path === '/dsh-cache-helper/api/sessions/ignored') {
            return sendJson(res, 200, await api.setIgnored(await readJsonBody(req)));
          }
          if (req.method === 'POST' && path === '/dsh-cache-helper/api/warnings/dismiss') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, await stateStore.dismissWarning(body?.id));
          }
          if (req.method === 'POST' && path === '/dsh-cache-helper/api/analyze-session') {
            return sendJson(res, 200, await api.analyzeInNewSession(await readJsonBody(req), controller.signal));
          }
          return sendJson(res, 404, { error: '接口不存在。' });
        } catch (error) {
          const status = error.code === 'CACHE_HELPER_STALE' ? 409
            : error.code === 'CACHE_HELPER_BAD_DECISION' ? 400
              : error.status ?? 500;
          sendJson(res, status, {
            error: status === 500 ? '缓存助手接口异常，请检查宿主日志。' : error.message,
            ...(error.code ? { code: error.code } : {}),
          });
        } finally {
          req.off?.('aborted', abort);
          res.off?.('close', onClose);
        }
      },
    }));
  }

  return api;
}

export async function apply(ctx, config) {
  const helper = await createCacheHelper(ctx, config);
  ctx.on('loader/volatile-update', () => { helper.updateResolvedConfig(config); });
  ctx.effect(() => () => helper.dispose(), 'cache-helper: cancel pending requests on unload');
}

export default { name, inject, Config, apply };
