/* Browser entry, deliberately dependency-free apart from DSH's shared React 19. */
window.__ModuleLoader__.load({
  id: 'dsh-cache-helper',
  factory(require) {
    'use strict';
    const React = require('react');
    const { createPortal } = require('react-dom');
    const { useEffect, useId, useRef, useState, useSyncExternalStore } = React;
    const h = React.createElement;
    const API = '/dsh-cache-helper/api';
    const POLL_MS = 1500;
    const records = new Map();
    let clientContext;
    const MISSING_FORM = Object.freeze({ status: 'unavailable', writable: false });
    const POLICY_DEFAULTS = {
      minLostTokens: 50000,
      minLossRatio: 0.2,
      idleTtlHintMinutes: 10,
      childProtection: 'block',
    };
    const POLICY_NUM_FIELDS = ['minLostTokens', 'minLossRatio', 'idleTtlHintMinutes'];
    const modalStack = [];
    let locks = 0;
    let previousOverflow = '';
    const number = new Intl.NumberFormat('zh-CN');
    const pendingListeners = new Set();
    let pendingSnapshot = { pending: [], observations: [], stops: [], loading: true, error: null };
    let pendingTimer = null;
    let pendingFlight = null;
    let pendingGeneration = 0;

    const finite = value => typeof value === 'number' && Number.isFinite(value);
    const exact = value => finite(value) ? number.format(Math.round(value)) : '未知';
    const short = value => !finite(value) ? '未知' : value >= 999500
      ? `${(value / 1000000).toFixed(2).replace(/\.00$/, '')}M`
      : value >= 10000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}K` : exact(value);
    const percent = value => !finite(value) ? '未知' : value > 0.999 && value < 1
      ? `${(value * 100).toFixed(2)}%` : `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
    function turnPercent(value) {
      if (!finite(value)) return '未知';
      let precision = 2;
      while (value < 1 && Number((value * 100).toFixed(precision)) >= 100 && precision < 6) precision += 1;
      return `${(value * 100).toFixed(precision).replace(/\.?0+$/, '')}%`;
    }
    const stepLabel = item => item && finite(item.turn)
      ? `第 ${item.turn} 轮${finite(item.step) ? ` · 步骤 ${item.step}` : ''}` : '步骤未知';
    const identity = (sessionId, pending) => pending ? `${sessionId}:${pending.id}:${pending.fingerprint}` : '';
    const changesOf = item => Array.isArray(item?.changes) ? item.changes : [];
    function formatDuration(ms) {
      if (!finite(ms)) return null;
      if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
      const mins = ms / 60_000;
      return mins >= 60 ? `${(mins / 60).toFixed(1)} 小时` : `${mins.toFixed(1).replace(/\.0$/, '')} 分钟`;
    }
    function formatExtraCost(cost) {
      if (!cost || !finite(cost.extraCostCny)) return null;
      const cny = cost.extraCostCny < 0.01 ? cost.extraCostCny.toFixed(4) : cost.extraCostCny.toFixed(2);
      return `预计多花约 ¥${cny}（${cost.periodLabel || '参考价'}）`;
    }
    function time(value) {
      if (!value) return '—';
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '—';
    }
    function summary(usage) {
      return usage
        ? `缓存命中 ${exact(usage.cacheReadTokens)} tok；命中率 ${percent(usage.hitRate)}；未缓存输入 ${exact(usage.inputTokens)} tok；缓存写入 ${exact(usage.cacheWriteTokens)} tok`
        : '尚无模型用量记录';
    }

    async function request(path, options) {
      const response = await fetch(`${API}${path}`, {
        credentials: 'same-origin',
        ...options,
        headers: { ...(options && options.body ? { 'Content-Type': 'application/json' } : {}), ...(options && options.headers) },
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error || `请求失败（HTTP ${response.status}）`);
      }
      if (response.status === 204) return null;
      return response.json();
    }

    function recordFor(sessionId) {
      if (!records.has(sessionId)) records.set(sessionId, {
        snapshot: { sessionId, data: null, error: null, loading: true },
        listeners: new Set(), timer: null, inFlight: null, version: 0,
      });
      return records.get(sessionId);
    }
    function publish(record, snapshot) {
      record.snapshot = snapshot;
      record.listeners.forEach(listener => listener(snapshot));
    }
    async function refresh(sessionId) {
      if (!sessionId) return;
      const record = recordFor(sessionId);
      if (record.inFlight) return record.inFlight.promise;
      const controller = new AbortController();
      const version = ++record.version;
      const promise = (async () => {
        try {
          const data = await request(`/session?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal });
          if (record.version !== version) return;
          publish(record, { sessionId, data, error: null, loading: false });
        } catch (error) {
          if (controller.signal.aborted || record.version !== version) return;
          publish(record, { sessionId, data: record.snapshot.data, error: error.message || '刷新失败', loading: false });
        } finally {
          if (record.inFlight?.promise === promise) record.inFlight = null;
        }
      })();
      record.inFlight = { promise, controller };
      return promise;
    }
    function useSession(sessionId) {
      const [state, setState] = useState(() => sessionId ? recordFor(sessionId).snapshot : { sessionId: null, data: null, error: null, loading: false });
      useEffect(() => {
        if (!sessionId) { setState({ sessionId: null, data: null, error: null, loading: false }); return undefined; }
        const record = recordFor(sessionId);
        setState(record.snapshot);
        record.listeners.add(setState);
        if (!record.timer) {
          void refresh(sessionId);
          record.timer = setInterval(() => { void refresh(sessionId); }, POLL_MS);
        }
        return () => {
          record.listeners.delete(setState);
          if (record.listeners.size === 0) {
            clearInterval(record.timer);
            record.timer = null;
            record.inFlight?.controller.abort();
            record.inFlight = null;
          }
        };
      }, [sessionId]);
      return state;
    }

    function publishPending(next) {
      pendingSnapshot = next;
      pendingListeners.forEach(listener => listener(pendingSnapshot));
    }
    async function refreshPending() {
      if (pendingFlight) return pendingFlight.promise;
      const controller = new AbortController();
      const generation = pendingGeneration;
      const promise = (async () => {
        try {
          const data = await request('/pending', { signal: controller.signal });
          if (generation !== pendingGeneration) return;
          publishPending({
            pending: data.pending ?? [],
            observations: data.observations ?? [],
            stops: data.stops ?? [],
            loading: false,
            error: null,
          });
        } catch (error) {
          if (controller.signal.aborted || generation !== pendingGeneration) return;
          publishPending({ ...pendingSnapshot, loading: false, error: error.message || '读取待确认队列失败' });
        } finally {
          if (pendingFlight?.promise === promise) pendingFlight = null;
        }
      })();
      pendingFlight = { promise, controller };
      return promise;
    }
    function usePending() {
      const [state, setState] = useState(pendingSnapshot);
      useEffect(() => {
        pendingListeners.add(setState);
        setState(pendingSnapshot);
        if (!pendingTimer) {
          void refreshPending();
          pendingTimer = setInterval(() => { void refreshPending(); }, POLL_MS);
        }
        return () => {
          pendingListeners.delete(setState);
          if (pendingListeners.size === 0) {
            clearInterval(pendingTimer);
            pendingTimer = null;
            pendingFlight?.controller.abort();
            pendingFlight = null;
          }
        };
      }, []);
      return state;
    }

    function Icon({ name, size = 16 }) {
      const paths = {
        warning: 'M12 3L2 20h20L12 3zm0 5.5l.01 6M12 17.5h.01',
        close: 'M6 6l12 12M18 6L6 18',
        chevron: 'M6 9l6 6 6-6',
        search: 'M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zm5.2 12.2L20 20',
      };
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: paths[name] || paths.warning }));
    }
    function Button({ className = '', type = 'button', children, ...props }) {
      return h('button', { type, className: `dch-button ${className}`.trim(), ...props }, children);
    }

    function openSessionUi(sessionId) {
      try {
        const ws = clientContext?.get?.('uiWorkspace');
        if (ws && typeof ws.openSession === 'function') {
          ws.openSession(sessionId);
          return true;
        }
      } catch {
        // Ignore if host UI workspace service is absent
      }
      return false;
    }

    function AnalyzeActionButton({ sourceSessionId, trigger, warningId, pendingId, disabled, onDone }) {
      const [busy, setBusy] = useState(false);
      const [result, setResult] = useState(null);
      const alive = useRef(true);
      useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

      async function launch() {
        if (busy || !sourceSessionId) return;
        setBusy(true);
        setResult(null);
        try {
          const data = await request('/analyze-session', {
            method: 'POST',
            body: JSON.stringify({ sourceSessionId, trigger, warningId, pendingId }),
          });
          if (!alive.current) return;
          if (data?.ok && data.sessionId) {
            const jumped = openSessionUi(data.sessionId);
            setResult({ ok: true, sessionId: data.sessionId, jumped });
            onDone?.(data);
          } else {
            setResult({ ok: false, error: data?.error || '创建分析会话失败', fallbackPrompt: data?.fallbackPrompt });
          }
        } catch (err) {
          if (alive.current) setResult({ ok: false, error: err.message || '创建分析会话失败' });
        } finally {
          if (alive.current) setBusy(false);
        }
      }

      return h('span', { className: 'dch-analyze-wrap' },
        h(Button, { disabled: disabled || busy, onClick: () => { void launch(); }, title: '保留原现场，在新会话中让 Agent 排查缓存失效原因' },
          h(Icon, { name: 'search', size: 13 }),
          busy ? '正在创建分析会话…' : '新会话分析原因'),
        result?.ok ? h('span', { className: 'dch-note dch-analyze-ok', role: 'status' },
          `已创建：${result.sessionId.slice(0, 18)}…`,
          !result.jumped ? h(Button, { className: 'dch-text-button', onClick: () => openSessionUi(result.sessionId) }, '打开') : null) : null,
        result && !result.ok ? h('span', { className: 'dch-error', role: 'alert' }, result.error) : null);
    }

    function DiffDetails({ changes, empty = '无明显本地前缀变化线索。' }) {
      if (!changes.length) return h('p', { className: 'dch-note' }, empty);
      return h('ul', { className: 'dch-changes' }, ...changes.map((ch, idx) => h('li', { key: `${ch.kind}-${idx}` },
        h('div', null, ch.message),
        ch.kind === 'tools' ? h('div', { className: 'dch-diff-sub' },
          ch.added?.length ? h('div', { className: 'dch-diff-line dch-diff-add' }, `+ 新增工具 (${ch.added.length})：${ch.added.join(', ')}`) : null,
          ch.removed?.length ? h('div', { className: 'dch-diff-line dch-diff-del' }, `- 移除工具 (${ch.removed.length})：${ch.removed.join(', ')}`) : null,
          ch.changed?.length ? h('div', { className: 'dch-diff-line' }, `~ 定义变更：${ch.changed.map(c => typeof c === 'string' ? c : `${c.name}(${c.detail})`).join('；')}`) : null,
          ch.reordered ? h('div', { className: 'dch-diff-line' }, '⇅ 工具声明顺序发生变化') : null) : null,
        (ch.kind === 'system' || ch.kind === 'history') && (ch.oldExcerpt || ch.newExcerpt)
          ? h('div', { className: 'dch-diff-excerpts' },
              ch.oldExcerpt ? h('div', { className: 'dch-diff-line dch-diff-del' }, `变化前：${ch.oldExcerpt}`) : null,
              ch.newExcerpt ? h('div', { className: 'dch-diff-line dch-diff-add' }, `变化后：${ch.newExcerpt}`) : null)
          : null)));
    }

    function Modal({ title, subtitle, alert = false, busy = false, className = '', onClose, closeLabel, children }) {
      const panel = useRef(null);
      const token = useRef({});
      const close = useRef(onClose);
      close.current = onClose;
      useEffect(() => {
        const current = token.current;
        modalStack.push(current);
        const savedFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (locks++ === 0) { previousOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; }
        (panel.current?.querySelector('[data-dch-autofocus]') || panel.current)?.focus?.();
        const onKey = event => {
          if (modalStack[modalStack.length - 1] !== current) return;
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); }
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          const idx = modalStack.indexOf(current);
          if (idx >= 0) modalStack.splice(idx, 1);
          if (--locks === 0) document.body.style.overflow = previousOverflow;
          if (savedFocus && savedFocus.isConnected) savedFocus.focus();
        };
      }, []);
      return createPortal(h('div', {
        className: `dch-overlay${alert ? ' dch-overlay-alert' : ''}`,
        onMouseDown: event => { if (event.target === event.currentTarget) close.current(); },
      }, h('section', { ref: panel, role: alert ? 'alertdialog' : 'dialog', 'aria-modal': true, 'aria-label': title, tabIndex: -1, className: `dch-modal ${className}`, 'aria-busy': busy },
        h('header', { className: 'dch-modal-header' },
          h('div', null, h('h2', null, title), subtitle ? h('p', { className: 'dch-subtitle' }, subtitle) : null),
          h(Button, { className: 'dch-icon-button', onClick: onClose, disabled: busy, 'aria-label': closeLabel ?? '关闭', title: closeLabel ?? '关闭' }, h(Icon, { name: 'close', size: 18 }))),
        children)), document.body);
    }

    function SessionTarget({ item }) {
      return h('div', { className: 'dch-session-target', 'aria-label': '风险请求所属会话' },
        h('strong', null, `会话：${item.title || '未命名会话'}`),
        h('p', null, `项目：${item.project || item.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || '未知项目'}`),
        h('p', null, `目录：${item.cwd || '工作目录未知'}`),
        h('p', null, `会话 ID：${item.sessionId}`));
    }

    function Gate({ sessionId, pending, onDone, connectionError, onDefer }) {
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const alive = useRef(true);
      const inFlight = useRef(false);
      useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
      async function decide(decision) {
        if (inFlight.current) return;
        inFlight.current = true; setBusy(true); setError(null);
        try {
          await request('/decision', { method: 'POST', body: JSON.stringify({ sessionId, id: pending.id, fingerprint: pending.fingerprint, decision }) });
          if (alive.current) onDone(identity(sessionId, pending));
          void refresh(sessionId);
        } catch (cause) {
          if (alive.current) setError(`${cause.message || '操作失败'}。请求仍未获准发送。`);
        } finally {
          inFlight.current = false;
          if (alive.current) setBusy(false);
        }
      }
      const extraCostText = formatExtraCost(pending.estimatedExtraCost);
      const idleText = formatDuration(pending.idleMs);
      return h(Modal, { title: '缓存可能大规模失效', subtitle: `${stepLabel(pending)} · ${pending.provider || '?'}/${pending.model || '?'}`, alert: true, busy, onClose: () => { void decide('cancel'); } },
        h('div', { className: 'dch-modal-body' },
          h(SessionTarget, { item: { ...pending, sessionId } }),
          h('div', { className: 'dch-risk' }, h(Icon, { name: 'warning', size: 24 }), h('div', null,
            h('strong', null, pending.unknown ? '无法可靠验证本次请求的缓存前缀' : `预计 ${short(pending.lossTokens)} tok 旧上下文失去复用条件（${percent(pending.lossRatio)}）`),
            extraCostText ? h('p', { className: 'dch-cost-estimate' }, `${extraCostText} · ${pending.estimatedExtraCost?.disclaimer || ''}`) : null,
            idleText ? h('p', { className: 'dch-note' }, `距上次调用间隔 ${idleText}${pending.likelyServerEviction ? '（已较久，可能叠加服务端缓存自然淘汰）' : ''}`) : null)),
          h('h3', null, '精确前缀 Diff 线索'),
          h(DiffDetails, { changes: changesOf(pending), empty: '现有记录不足以定位具体变化。' }),
          connectionError ? h('p', { className: 'dch-error', role: 'status' }, '与宿主连接中断，恢复前无法确认。') : null,
          error ? h('p', { className: 'dch-error', role: 'alert' }, error) : null),
        h('footer', { className: 'dch-modal-footer' },
          h(AnalyzeActionButton, { sourceSessionId: sessionId, trigger: 'pending', pendingId: pending.id, disabled: busy || Boolean(connectionError) }),
          h(Button, { onClick: () => { void decide('cancel'); }, disabled: busy, 'data-dch-autofocus': true }, busy ? '正在处理…' : '取消发送'),
          h(Button, { onClick: onDefer, disabled: busy }, '稍后处理'),
          h(Button, { onClick: () => { void decide('ignore'); }, disabled: busy || Boolean(connectionError) }, '忽略该会话'),
          h(Button, { className: 'dch-button-primary', disabled: busy || Boolean(connectionError), onClick: () => { void decide('confirm'); } }, '确认并发送')));
    }

    function PendingList({ items, connectionError, onStop }) {
      const [actions, setActions] = useState({});
      const alive = useRef(true);
      const busy = useRef(new Set());
      useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
      async function act(item, action) {
        const key = identity(item.sessionId, item);
        if (busy.current.has(key)) return;
        busy.current.add(key);
        setActions(prev => ({ ...prev, [key]: { busy: true } }));
        try {
          const payload = action === 'stop' ? {
            sessionId: item.sessionId,
            parentSessionId: item.identity?.directParentId,
            activationGeneration: item.identity?.activationGeneration,
            id: item.id, fingerprint: item.fingerprint,
          } : { sessionId: item.sessionId, id: item.id, fingerprint: item.fingerprint, decision: action };
          const result = await request(action === 'stop' ? '/children/stop' : '/decision', { method: 'POST', body: JSON.stringify(payload) });
          if (action === 'stop' && alive.current) onStop?.();
          if (alive.current) setActions(prev => ({ ...prev, [key]: { done: true, message: result?.state || (action === 'confirm' ? '已批准' : action === 'ignore' ? '已忽略会话' : '已取消') } }));
          void refreshPending(); void refresh(item.sessionId);
        } catch (error) {
          if (alive.current) setActions(prev => ({ ...prev, [key]: { error: error.message || '操作失败' } }));
        } finally { busy.current.delete(key); }
      }
      return h('div', { className: 'dch-pending-list', 'aria-label': '待确认请求列表' },
        ...items.map(item => {
          const key = identity(item.sessionId, item);
          const action = actions[key];
          const child = item.identity?.role === 'sub';
          const cost = formatExtraCost(item.estimatedExtraCost);
          return h('article', { key, className: 'dch-pending-item' },
            h('strong', null, `${child ? '子任务' : '会话'} ${item.sessionId}`),
            h(SessionTarget, { item }),
            h('p', null, item.unknown ? '旧前缀无法可靠检查' : `预计损失 ${short(item.lossTokens)} tok（${percent(item.lossRatio)}）${cost ? ` · ${cost}` : ''}`),
            h(DiffDetails, { changes: changesOf(item) }),
            action?.error ? h('p', { className: 'dch-error', role: 'alert' }, action.error) : null,
            action?.done ? h('p', { role: 'status' }, String(action.message)) : h('div', { className: 'dch-policy-actions' },
              h(AnalyzeActionButton, { sourceSessionId: item.sessionId, trigger: 'pending', pendingId: item.id, disabled: action?.busy || Boolean(connectionError) }),
              h(Button, { disabled: action?.busy, onClick: () => { void act(item, 'cancel'); } }, '取消发送'),
              h(Button, { className: 'dch-button-primary', disabled: action?.busy || Boolean(connectionError), onClick: () => { void act(item, 'confirm'); } }, '确认并发送'),
              h(Button, { disabled: action?.busy || Boolean(connectionError), onClick: () => { void act(item, 'ignore'); } }, '忽略该会话'),
              child ? h(Button, { disabled: action?.busy || Boolean(connectionError), onClick: () => { void act(item, 'stop'); } }, '停止子任务') : null));
        }));
    }

    function GlobalPending({ wide = true }) {
      const state = usePending();
      const [deferred, setDeferred] = useState([]);
      const [finished, setFinished] = useState([]);
      const [reviewStop, setReviewStop] = useState(false);
      useEffect(() => {
        const keys = new Set(state.pending.map(item => identity(item.sessionId, item)));
        const retain = previous => previous.some(key => !keys.has(key)) ? previous.filter(key => keys.has(key)) : previous;
        setDeferred(retain);
        setFinished(retain);
      }, [state.pending]);
      useEffect(() => {
        const channelId = `cache-confirm-${window.crypto?.randomUUID?.() || `${Date.now()}`}`;
        let sequence = 0;
        const beat = reachable => {
          void request('/pending/reachable', { method: 'POST', body: JSON.stringify({ channelId, seq: ++sequence, reachable }) }).catch(() => {});
        };
        const update = () => {
          const reachable = document.visibilityState !== 'hidden' && Boolean(document.body?.isConnected);
          beat(reachable);
        };
        update(); const timer = setInterval(update, 4000);
        document.addEventListener('visibilitychange', update);
        return () => { clearInterval(timer); document.removeEventListener('visibilitychange', update); beat(false); };
      }, []);

      const items = state.pending.filter(item => !finished.includes(identity(item.sessionId, item)));
      const count = items.length;
      const open = reviewStop || count > 0 && items.some(item => !deferred.includes(identity(item.sessionId, item)));
      const defer = () => { setDeferred(items.map(item => identity(item.sessionId, item))); setReviewStop(false); };
      const singleMain = !reviewStop && count === 1 && items[0].identity?.role !== 'sub';
      return h(React.Fragment, null,
        count > 0 && !open ? h('button', { type: 'button', className: `dch-button dch-global-confirm${wide ? '' : ' dch-confirm-rail'}`,
          'aria-label': `缓存失效待确认 ${count} 项`, onClick: () => { setDeferred([]); void refreshPending(); } },
          h(Icon, { name: 'warning', size: 16 }), wide ? h('span', null, '缓存失效待确认') : null,
          h('span', { className: 'dch-confirm-count', 'aria-hidden': true }, count)) : null,
        open && singleMain ? h(Gate, { key: identity(items[0].sessionId, items[0]), sessionId: items[0].sessionId, pending: items[0],
          onDone: key => { setFinished(prev => [...prev, key]); void refreshPending(); }, connectionError: state.error, onDefer: defer }) : null,
        open && !singleMain ? h(Modal, { title: count ? '缓存可能大规模失效' : '子任务停止结果', subtitle: count ? `${count} 条请求等待确认` : '已记录', alert: true, onClose: defer },
          h('div', { className: 'dch-modal-body' },
            state.error ? h('p', { className: 'dch-error' }, state.error) : null,
            h(PendingList, { items, connectionError: state.error, onStop: () => setReviewStop(true) })),
          h('footer', { className: 'dch-modal-footer' },
            h(Button, { onClick: defer, 'data-dch-autofocus': true }, count ? '稍后处理' : '关闭'))) : null);
    }

    function TurnCacheReading({ sessionId, turn: turnOwner }) {
      const turn = typeof turnOwner === 'number' ? turnOwner : turnOwner?.turn;
      const state = useSession(sessionId);
      const anchor = useRef(null);
      const [mount, setMount] = useState(null);
      useEffect(() => {
        const marker = anchor.current;
        if (!marker || !sessionId || !finite(turn)) return undefined;
        const container = document.createElement('span');
        container.className = 'dch-turn-cache-portal';
        let scheduled = false;
        let disposed = false;
        let tail = null;
        let observer = null;
        let attachObserver = null;
        const place = () => {
          scheduled = false;
          if (disposed || !tail) return;
          const actions = Array.from(tail.querySelectorAll('[data-clock="end"]')).find(el => el.closest('[data-turn-tail]') === tail);
          const info = actions?.lastElementChild;
          if (!info || info.tagName !== 'SPAN') { container.remove(); setMount(null); return; }
          const nativeChildren = Array.from(info.children).filter(el => el !== container);
          const last = nativeChildren[nativeChildren.length - 1];
          const clock = last?.tagName === 'SPAN' && last.children.length === 0 && /\b\d{2}:\d{2}\b/.test(last.textContent || '') ? last : null;
          if (container.parentNode !== info || container.nextElementSibling !== clock) info.insertBefore(container, clock);
          setMount(prev => prev === container ? prev : container);
        };
        const setup = () => {
          if (disposed || tail) return Boolean(tail);
          const candidate = marker.closest('[data-turn-tail]');
          if (!candidate || candidate.getAttribute('data-turn-tail') !== String(turn)) return false;
          tail = candidate;
          attachObserver?.disconnect(); attachObserver = null;
          observer = new MutationObserver(() => { if (!scheduled) { scheduled = true; queueMicrotask(place); } });
          observer.observe(tail, { childList: true, subtree: true });
          place();
          return true;
        };
        if (!setup()) {
          attachObserver = new MutationObserver(() => { if (!disposed) setup(); });
          attachObserver.observe(document.documentElement, { childList: true, subtree: true });
        }
        return () => { disposed = true; observer?.disconnect(); attachObserver?.disconnect(); container.remove(); };
      }, [sessionId, turn]);

      const turnData = state.data?.turns?.[String(turn)] ?? state.data?.turns?.[turn];
      const usage = turnData?.usage;
      const pill = usage
        ? h('span', { className: 'dch-turn-cache-reading', title: summary(usage) },
            `末次缓存 ${short(usage.cacheReadTokens)} tok · ${turnPercent(usage.hitRate)}`)
        : null;
      return h(React.Fragment, null,
        h('span', { ref: anchor, className: 'dch-turn-cache-anchor', 'aria-hidden': true }),
        mount && pill ? createPortal(pill, mount) : null);
    }

    function WarnStrip({ sessionId }) {
      const state = useSession(sessionId);
      const [expanded, setExpanded] = useState(false);
      const [busyId, setBusyId] = useState(null);
      const panelId = useId();
      const warnings = state.data?.warnings ?? [];
      if (!warnings.length) return null;
      const latest = warnings[warnings.length - 1];
      const costText = formatExtraCost(latest.estimatedExtraCost);

      async function dismiss(id) {
        setBusyId(id);
        try {
          await request('/warnings/dismiss', { method: 'POST', body: JSON.stringify({ id }) });
          void refresh(sessionId);
        } finally {
          setBusyId(null);
        }
      }

      return h('div', { className: 'dch-warn-seat' },
        h('section', { className: 'dch-warn', 'aria-label': '缓存失效告警' },
          h(Button, { className: 'dch-warn-toggle', 'aria-expanded': expanded, 'aria-controls': panelId, onClick: () => setExpanded(v => !v) },
            h(Icon, { name: 'warning', size: 14 }),
            h('span', null, `检测到 ${warnings.length} 次实际缓存未命中 · 最近 ${stepLabel(latest)} 命中率 ${percent(latest.usage?.hitRate)}${costText ? ` · ${costText}` : ''}`),
            h(Icon, { name: 'chevron', size: 14 })),
          expanded ? h('div', { id: panelId, className: 'dch-warn-body' },
            ...warnings.slice().reverse().map(item => {
              const cost = formatExtraCost(item.estimatedExtraCost);
              const idle = formatDuration(item.idleMs);
              return h('div', { key: item.id, className: 'dch-warning-item' },
                h('div', { className: 'dch-row-between' },
                  h('strong', null, `${stepLabel(item)} · ${item.provider || '?'}/${item.model || '?'} · 损失 ${short(item.actualLostTokens)} tok (${percent(item.actualLossRatio)})`),
                  h('span', { className: 'dch-note' }, time(item.at))),
                h('p', { className: 'dch-note' }, `${summary(item.usage)}${cost ? ` · ${cost}` : ''}${idle ? ` · 间隔 ${idle}` : ''}`),
                h(DiffDetails, { changes: changesOf(item) }),
                h('div', { className: 'dch-policy-actions' },
                  h(AnalyzeActionButton, { sourceSessionId: sessionId, trigger: 'warning', warningId: item.id }),
                  h(Button, { className: 'dch-text-button', disabled: busyId === item.id, onClick: () => { void dismiss(item.id); } }, '忽略此告警')));
            })) : null));
    }

    function CacheSettings() {
      const form = clientContext?.configForms?.get('cache-helper');
      const snapshot = useSyncExternalStore(listener => form?.subscribe(listener) || (() => {}), () => form?.getSnapshot() || MISSING_FORM, () => MISSING_FORM);
      const [draft, setDraft] = useState(null);
      const [dirty, setDirty] = useState(false);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState('');
      const [ignoredIds, setIgnoredIds] = useState([]);

      useEffect(() => {
        if (!dirty && snapshot.value) {
          setDraft({
            minLostTokens: String(snapshot.value.minLostTokens ?? POLICY_DEFAULTS.minLostTokens),
            minLossRatio: String(snapshot.value.minLossRatio ?? POLICY_DEFAULTS.minLossRatio),
            idleTtlHintMinutes: String(snapshot.value.idleTtlHintMinutes ?? POLICY_DEFAULTS.idleTtlHintMinutes),
            childProtection: snapshot.value.childProtection ?? POLICY_DEFAULTS.childProtection,
          });
        }
      }, [snapshot, dirty]);

      async function loadIgnored() {
        try {
          const data = await request('/sessions/ignored');
          setIgnoredIds(data.sessionIds ?? []);
        } catch { /* ignore */ }
      }
      useEffect(() => { void loadIgnored(); }, []);

      async function save(event) {
        event.preventDefault();
        if (busy || !form || !snapshot.writable || !draft) return;
        const ops = [
          { op: 'set', path: ['minLostTokens'], value: Number(draft.minLostTokens) },
          { op: 'set', path: ['minLossRatio'], value: Number(draft.minLossRatio) },
          { op: 'set', path: ['idleTtlHintMinutes'], value: Number(draft.idleTtlHintMinutes) },
          { op: 'set', path: ['childProtection'], value: draft.childProtection },
        ];
        setBusy(true); setMessage('');
        try {
          const ok = await form.mutate(ops, snapshot.revision);
          if (!ok) { setMessage('保存冲突，请重试。'); return; }
          setDirty(false);
          setMessage('策略已保存并热生效。');
        } catch (err) {
          setMessage(err.message || '保存失败');
        } finally {
          setBusy(false);
        }
      }

      async function restoreIgnored(sessionId) {
        await request('/sessions/ignored', { method: 'POST', body: JSON.stringify({ sessionId, ignored: false }) });
        await loadIgnored();
      }

      return h('section', { className: 'dch-settings-dashboard', 'aria-label': '缓存保护设置' },
        h('header', { className: 'dch-settings-heading' },
          h('h2', null, '缓存保护'),
          h('p', { className: 'dch-note' }, '聚焦发送前前缀门禁、精确 Diff / 峰谷费用估算与一键新会话分析；跨会话长期统计与账单请使用 dsh-context 与 dsh-cost-meter。')),
        snapshot.status === 'ready' && draft ? h('form', { className: 'dch-policy', onSubmit: e => { void save(e); } },
          h('div', { className: 'dch-policy-fields' },
            h('label', null, h('span', null, '最小损失 Token'), h('input', { type: 'number', min: 1, value: draft.minLostTokens, onChange: e => { setDraft(d => ({ ...d, minLostTokens: e.target.value })); setDirty(true); } })),
            h('label', null, h('span', null, '最小损失比例 (0-1)'), h('input', { type: 'number', min: 0, max: 1, step: 0.01, value: draft.minLossRatio, onChange: e => { setDraft(d => ({ ...d, minLossRatio: e.target.value })); setDirty(true); } })),
            h('label', null, h('span', null, '服务端空闲提示 (分钟)'), h('input', { type: 'number', min: 1, max: 1440, value: draft.idleTtlHintMinutes, onChange: e => { setDraft(d => ({ ...d, idleTtlHintMinutes: e.target.value })); setDirty(true); } })),
            h('label', null, h('span', null, '子 Agent 保护模式'), h('select', { value: draft.childProtection, onChange: e => { setDraft(d => ({ ...d, childProtection: e.target.value })); setDirty(true); } },
              h('option', { value: 'block' }, '阻断并确认'), h('option', { value: 'observe' }, '仅观察')))),
          h('div', { className: 'dch-policy-actions' },
            h(Button, { type: 'submit', className: 'dch-button-primary', disabled: !dirty || busy || !snapshot.writable }, busy ? '保存中…' : '保存配置')),
          message ? h('p', { className: 'dch-note', role: 'status' }, message) : null) : null,
        h('section', { className: 'dch-policy' },
          h('h3', null, `已忽略发送前检查的会话 (${ignoredIds.length})`),
          ignoredIds.length === 0 ? h('p', { className: 'dch-note' }, '暂无被忽略的会话。') : h('ul', { className: 'dch-changes' },
            ...ignoredIds.map(id => h('li', { key: id, className: 'dch-row-between' },
              h('code', null, id),
              h(Button, { className: 'dch-text-button', onClick: () => { void restoreIgnored(id); } }, '恢复检查'))))));
    }

    const STYLE = String.raw`
.dch-button{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;font:inherit;line-height:1.5;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l1,#dedee5);border-radius:7px;padding:6px 11px;cursor:pointer}
.dch-button:hover{background:var(--dsw-alias-interactive-bg-hover,#00000008)}.dch-button:disabled{opacity:.5;cursor:wait}
.dch-button-primary{background:#4867d6;color:#fff;border-color:#4867d6}.dch-button-primary:hover{background:#3c59bf}
.dch-icon-button{padding:4px;border:0;flex:none}.dch-text-button{border:0;padding:2px 4px;font-size:11px;text-decoration:underline}
.dch-overlay{position:fixed;inset:0;z-index:2147483010;display:flex;align-items:center;justify-content:center;padding:24px;background:#11131d65;backdrop-filter:blur(2px);color:var(--dsw-alias-label-primary,#252633);font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.6;--dch-bg:var(--dsw-alias-bg-layer-1,#fff);--dch-line:var(--dsw-alias-border-l1,#e4e4ec)}
.dch-modal{width:640px;max-width:100%;max-height:calc(100dvh - 48px);overflow:hidden;display:flex;flex-direction:column;background:var(--dch-bg);border:1px solid var(--dch-line);border-radius:15px;box-shadow:0 18px 70px #0004}
.dch-modal-header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding:18px 22px 14px;border-bottom:1px solid var(--dch-line)}
.dch-modal-body{overflow:auto;padding:18px 22px;min-height:0}
.dch-modal-footer{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;padding:14px 22px;border-top:1px solid var(--dch-line)}
.dch-subtitle,.dch-note{font-size:11px;color:var(--dsw-alias-label-secondary,#737382);margin:4px 0}
.dch-risk{display:flex;gap:12px;align-items:flex-start;background:#d6a13818;border:1px solid #d6a13840;border-radius:10px;padding:13px;margin:12px 0}
.dch-cost-estimate{font-weight:600;color:#a36a08;margin:4px 0 0}
.dch-session-target{padding:8px 10px;border:1px solid var(--dch-line);border-radius:8px;font-size:12px}
.dch-session-target p{margin:2px 0}
.dch-changes{margin:6px 0;padding-left:18px}.dch-diff-sub,.dch-diff-excerpts{margin-top:4px;font-size:11px;font-family:ui-monospace,monospace}
.dch-diff-line{padding:2px 6px;border-radius:4px;margin:2px 0;overflow-wrap:anywhere}
.dch-diff-add{background:#20825e18;color:#17694b}.dch-diff-del{background:#c43d3d14;color:#a32b2b}
.dch-error{color:#ba3434;background:#c43d3d10;border:1px solid #c43d3d30;border-radius:6px;padding:6px 10px;font-size:12px}
.dch-warn-seat{display:flex;flex-direction:column;align-items:center;width:100%;padding:0 var(--dsh-composer-side-clearance)}
.dch-warn{width:100%;max-width:var(--dsh-composer-card-max-width);background:#d59b2410;border:1px solid #d59b2445;border-radius:8px;font-size:11px}
.dch-warn-toggle{width:100%;justify-content:flex-start;border:0;padding:7px 10px;font-size:11px}.dch-warn-toggle>span{flex:1;text-align:left}
.dch-warn-body{padding:0 12px 10px;max-height:260px;overflow:auto}.dch-warning-item{padding:8px 0;border-top:1px solid #d59b2430}
.dch-row-between{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.dch-policy{margin:0 0 20px}.dch-policy-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:10px 0}
.dch-policy-fields label{display:flex;flex-direction:column;gap:4px;font-size:12px}
.dch-policy-fields input,.dch-policy-fields select{border:1px solid var(--dsw-alias-border-l1,#dedee5);border-radius:6px;padding:6px 8px;background:var(--dsw-alias-bg-layer-2,#fff);color:inherit}
.dch-policy-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px}
.dch-analyze-wrap{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.dch-analyze-ok{color:#20825e}
.dch-turn-cache-anchor{display:none!important}.dch-turn-cache-portal{display:inline-flex;align-items:center;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);color:inherit}
.dch-global-confirm{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:36px;padding:8px 10px;border-radius:8px;font-size:12px;font-weight:500}
.dch-confirm-count{min-width:18px;padding:0 5px;border-radius:9px;background:var(--dsw-alias-interactive-bg-hover,#edeef2);font-size:10px}
.dch-pending-list{display:grid;gap:10px}.dch-pending-item{border:1px solid var(--dch-line);border-radius:8px;padding:12px}
.dch-parent-pending{margin:6px 0;padding:8px;max-height:260px;overflow:auto;border:1px solid #d59b24;border-radius:8px;font-size:12px}
.dch-parent-pending>summary{cursor:pointer;font-weight:500}
`;

    function apply(ctx) {
      clientContext = ctx;
      const style = document.createElement('style');
      style.dataset.dshCacheHelper = 'true';
      style.textContent = STYLE;
      document.head.appendChild(style);
      const disposers = [];
      const slot = (name, id, order, component, options = {}) => {
        const disposer = ctx.slots.inject(name, () => ctx.slots.register({ name, id, order, ...options }, component));
        if (typeof disposer === 'function') disposers.push(disposer);
      };
      slot('conversation.composer.dock', 'dsh-cache-helper-gate', 1.5, CacheGate);
      slot('conversation.input.dock', 'dsh-cache-helper-warnings', 10, WarnStrip);
      slot('conversation.chat.turnTail', 'dsh-cache-helper-turn-reading', 100, TurnCacheReading);
      slot('settings.section', 'dsh-cache-helper', 200, CacheSettings, { label: '缓存保护' });
      slot('sidebar.footer.action', 'dsh-cache-helper-pending', 150, GlobalPending);

      function CacheGate({ sessionId }) {
        const queue = usePending();
        if (!sessionId) return null;
        const children = queue.pending.filter(item =>
          (item.sessionId === sessionId && item.identity?.role === 'sub')
          || item.identity?.directParentId === sessionId);
        const stops = queue.stops.filter(item => item.sessionId === sessionId || item.parentSessionId === sessionId);
        if (!children.length && !stops.length) return null;
        return h('details', { className: 'dch-parent-pending', open: true },
          h('summary', null, `${children.length} 个子任务请求等待缓存确认${stops.length ? ` · ${stops.length} 条停止记录` : ''}`),
          children.length ? h(PendingList, { items: children, connectionError: queue.error }) : null,
          stops.length ? h('div', { className: 'dch-note' }, ...stops.map(s => h('p', { key: `${s.sessionId}:${s.startedAt}` }, `停止 ${s.sessionId}：${s.state}`))) : null);
      }

      ctx.effect(() => () => {
        style.remove();
        disposers.forEach(dispose => dispose());
        records.forEach(r => { clearInterval(r.timer); r.inFlight?.controller.abort(); r.listeners.clear(); });
        records.clear();
        clearInterval(pendingTimer); pendingTimer = null;
        pendingFlight?.controller.abort(); pendingFlight = null; pendingGeneration++;
        pendingListeners.clear();
      }, 'dsh-cache-helper client cleanup');
    }
    return { inject: ['slots', 'configForms'], apply };
  },
});
