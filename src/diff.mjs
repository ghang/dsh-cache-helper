import { createHash } from 'node:crypto';
import { fileHandleText, projectToolUpdates } from '@deepseek-ai/dsh-llm';
import { estimateExtraCost } from './pricing.mjs';

export const DEFAULT_TTL_HINT_MS = 10 * 60 * 1000;
const EXCERPT_MAX = 160;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function clip(text, max = EXCERPT_MAX) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function diffExcerpts(beforeText, afterText) {
  const a = String(beforeText ?? '');
  const b = String(afterText ?? '');
  const limit = Math.min(a.length, b.length);
  let offset = 0;
  while (offset < limit && a.charCodeAt(offset) === b.charCodeAt(offset)) offset++;
  const start = Math.max(0, offset - 24);
  const prefix = start > 0 ? '…' : '';
  return {
    diffOffset: offset,
    oldExcerpt: `${prefix}${clip(a.slice(start, start + 140), 140)}`,
    newExcerpt: `${prefix}${clip(b.slice(start, start + 140), 140)}`,
  };
}

function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index++;
  return index;
}

function parseToolArguments(raw) {
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function attachmentWire(block, weights) {
  const ref = block.attachment;
  if (!ref || typeof ref.attachmentId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId)
    || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) {
    throw new Error(`${block.type} 附件缺少有效 attachmentId 或大小，无法可靠比较`);
  }
  if (block.type === 'file') {
    const handle = typeof fileHandleText === 'function'
      ? fileHandleText(ref, undefined).replace(`sha256:${ref.attachmentId.slice(7, 15)}`, ref.attachmentId)
      : `[file:${ref.attachmentId}:${ref.name ?? 'file'}:${ref.bytes}]`;
    return [{ type: 'text', text: handle }];
  }
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ref.mediaType)
    || ![ref.width, ref.height].every(v => Number.isSafeInteger(v) && v > 0)
    || ref.bytes > 32 * 1024 * 1024) {
    throw new Error('image 附件元数据不完整或超过适配器上限');
  }
  if (block.offloaded === true) {
    return [{ type: 'text', text: `[offloaded-image:${ref.attachmentId}:${ref.width}x${ref.height}:${ref.bytes}]` }];
  }
  const source = { type: 'base64', media_type: ref.mediaType, data: `${ref.attachmentId}:${ref.bytes}` };
  weights.set(source, 4 * Math.ceil(ref.bytes / 3) - source.data.length);
  return [
    { type: 'text', text: `[image:${ref.attachmentId}:${ref.width}x${ref.height}]` },
    { type: 'image', source },
  ];
}

function wireBlocks(blocks, weights) {
  const out = [];
  for (const block of blocks ?? []) {
    if (block.type === 'text') {
      if (block.text) out.push({ type: 'text', text: block.text });
    } else if (block.type === 'image' || block.type === 'file') {
      out.push(...attachmentWire(block, weights));
    } else if (!['reasoning', 'tool-call'].includes(block.type)) {
      throw new Error(`不支持可靠比较的输入内容：${block.type}`);
    }
  }
  return out;
}

function buildInputShape(options, mode, weights) {
  const projected = typeof projectToolUpdates === 'function'
    ? projectToolUpdates(options.messages ?? [], options.tools, mode.toolUpdate, options.toolHistory)
    : { messages: options.messages ?? [], tools: options.tools ?? [] };

  let leadingSystem = '';
  const messages = [];
  const pendingSystem = [];
  const flush = () => {
    if (!pendingSystem.length) return;
    if (messages.at(-1)?.role === 'user') messages.push(...pendingSystem.splice(0));
    else pendingSystem.splice(0);
  };

  for (const message of projected.messages) {
    if (message.role === 'system') {
      const text = (message.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('');
      if (mode.systemPromptUpdate === 'in-history' && messages.length) {
        if (text) pendingSystem.push({ role: 'system', content: [{ type: 'text', text }] });
      } else {
        leadingSystem = leadingSystem ? `${leadingSystem}\n\n${text}` : text;
      }
      continue;
    }
    if (message.role === 'developer') {
      const content = (message.content ?? []).flatMap(b => {
        if (b.type === 'text' && b.text) return [{ type: 'text', text: b.text }];
        if (b.type === 'tool-addition' || b.type === 'tool-removal') {
          return [{ type: b.type === 'tool-addition' ? 'tool_addition' : 'tool_removal', tool: { type: 'tool_reference', name: b.toolName } }];
        }
        return [];
      });
      if (content.length) pendingSystem.push({ role: 'system', content });
      continue;
    }
    let content = [];
    if (message.role === 'assistant') {
      content = (message.content ?? []).flatMap(b => {
        if (b.type === 'text' && b.text) return [{ type: 'text', text: b.text }];
        if (b.type === 'reasoning') return [{ type: 'thinking', thinking: b.text }];
        if (b.type === 'tool-call') return [{ type: 'tool_use', id: b.id, name: b.name, input: parseToolArguments(b.arguments) }];
        return [];
      });
      flush();
    } else if (message.role === 'tool') {
      content = [{
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: wireBlocks(message.content, weights),
        ...(message.isError === undefined ? {} : { is_error: message.isError }),
      }];
    } else if (message.role === 'user') {
      content = wireBlocks(message.content, weights);
    } else {
      throw new Error(`未知消息角色：${message.role}`);
    }
    if (!content.length && ['user', 'assistant'].includes(message.role)) continue;
    const role = message.role === 'tool' ? 'user' : message.role;
    if (messages.at(-1)?.role === role) messages.at(-1).content.push(...content);
    else messages.push({ role, content });
  }
  flush();
  for (const m of messages) {
    if (m.role === 'user') {
      m.content = [
        ...m.content.filter(b => b.type === 'tool_result'),
        ...m.content.filter(b => b.type !== 'tool_result'),
      ];
    }
  }
  return {
    tools: (projected.tools ?? []).map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(t.deferLoading ? { defer_loading: true } : {}),
    })),
    system: [options.system, leadingSystem].filter(Boolean).join('\n\n'),
    messages,
  };
}

/**
 * Normalize a GenerateOptions request into a deterministic comparable prefix object.
 */
export function normalizeRequest(options, config = {}) {
  if (!options) return { comparable: false, unknown: '缺少请求输入，无法比较' };
  try {
    const mode = {
      toolUpdate: Object.hasOwn(config, 'toolUpdate') ? config.toolUpdate
        : options.model === 'deepseek-flash' ? 'addition-only' : undefined,
      systemPromptUpdate: Object.hasOwn(config, 'systemPromptUpdate') ? config.systemPromptUpdate
        : options.model === 'deepseek-flash' ? 'in-history' : undefined,
    };
    const weights = new WeakMap();
    const input = buildInputShape(options, mode, weights);
    const deferred = new Map(input.tools.filter(t => t.defer_loading).map(t => [t.name, t]));
    const immediateTools = input.tools.filter(t => !t.defer_loading);
    const sequence = [
      `tools:${JSON.stringify(immediateTools)}\n`,
      `system:${JSON.stringify(input.system)}\n`,
    ];
    const weightedSpans = [];
    const messageTexts = [];
    let offset = sequence.join('').length;

    for (const message of input.messages) {
      const roleHeader = `role:${message.role}\n`;
      const parts = [roleHeader];
      sequence.push(roleHeader);
      offset += roleHeader.length;
      for (const block of message.content) {
        if (block.type === 'tool_addition' && deferred.has(block.tool?.name)) {
          const decl = `deferred-tool:${JSON.stringify(deferred.get(block.tool.name))}\n`;
          sequence.push(decl);
          parts.push(decl);
          offset += decl.length;
        }
        const serialized = `${JSON.stringify(block)}\n`;
        let cursor = 0;
        for (const part of block.type === 'tool_result' ? block.content : [block]) {
          if (part.type !== 'image' || !weights.has(part.source)) continue;
          const needle = JSON.stringify(part.source);
          const start = serialized.indexOf(needle, cursor);
          if (start >= 0) {
            cursor = start + needle.length;
            weightedSpans.push({ end: offset + cursor - 1, extra: weights.get(part.source) });
          }
        }
        sequence.push(serialized);
        parts.push(serialized);
        offset += serialized.length;
      }
      messageTexts.push({ role: message.role, text: parts.join('') });
    }

    const text = sequence.join('');
    const route = `${options.provider ?? ''}\0${options.model ?? ''}`;
    return {
      comparable: true,
      provider: options.provider ?? null,
      model: options.model ?? null,
      tools: input.tools,
      system: input.system,
      messages: input.messages,
      messageTexts,
      text,
      chars: text.length + weightedSpans.reduce((s, span) => s + span.extra, 0),
      weightedSpans,
      fingerprint: createHash('sha256').update(route).update(JSON.stringify(input)).digest('hex'),
    };
  } catch (error) {
    return {
      comparable: false,
      provider: options.provider ?? null,
      model: options.model ?? null,
      unknown: error instanceof Error ? error.message : '输入投影失败',
    };
  }
}

function summarizeToolChanges(prevTools = [], currTools = []) {
  const oldMap = new Map(prevTools.map((t, i) => [t.name, { tool: t, index: i }]));
  const newMap = new Map(currTools.map((t, i) => [t.name, { tool: t, index: i }]));
  const added = [...newMap.keys()].filter(n => !oldMap.has(n)).slice(0, 64);
  const removed = [...oldMap.keys()].filter(n => !newMap.has(n)).slice(0, 64);
  const changed = [];
  for (const [name, entry] of newMap) {
    const old = oldMap.get(name);
    if (!old) continue;
    if (!same(old.tool, entry.tool)) {
      const reasons = [];
      if (old.tool.description !== entry.tool.description) reasons.push('描述变更');
      if (!same(old.tool.input_schema, entry.tool.input_schema)) reasons.push('参数 schema 变更');
      if (Boolean(old.tool.defer_loading) !== Boolean(entry.tool.defer_loading)) reasons.push('defer_loading 变更');
      changed.push({ name, detail: reasons.join('、') || '定义变更' });
    }
  }
  const oldNames = prevTools.map(t => t.name);
  const newNames = currTools.map(t => t.name);
  const reordered = !added.length && !removed.length && !same(oldNames, newNames);
  let firstDiffIndex = null;
  const maxLen = Math.max(prevTools.length, currTools.length);
  for (let i = 0; i < maxLen; i++) {
    if (!same(prevTools[i], currTools[i])) {
      firstDiffIndex = i;
      break;
    }
  }
  if (!added.length && !removed.length && !changed.length && !reordered) return null;
  return {
    kind: 'tools',
    added,
    removed,
    changed: changed.slice(0, 64),
    reordered,
    firstDiffIndex,
    message: `工具声明变化（+${added.length} / -${removed.length} / ~${changed.length}${reordered ? ' / 顺序改变' : ''}）`,
  };
}

function summarizeHistoryChanges(prevTexts = [], currTexts = []) {
  const minLen = Math.min(prevTexts.length, currTexts.length);
  let firstDiffIndex = null;
  for (let i = 0; i < minLen; i++) {
    if (prevTexts[i].text !== currTexts[i].text) {
      firstDiffIndex = i;
      break;
    }
  }
  if (firstDiffIndex === null && currTexts.length >= prevTexts.length) return null;
  if (firstDiffIndex === null) firstDiffIndex = currTexts.length;

  const prevMsg = prevTexts[firstDiffIndex];
  const currMsg = currTexts[firstDiffIndex];
  let reason = 'modified';
  if (currTexts.length < prevTexts.length && firstDiffIndex === currTexts.length) reason = 'truncated';
  else if (prevTexts.length - currTexts.length >= 2) reason = 'compacted';
  else if (!currMsg || !prevMsg) reason = 'replaced';

  const excerpt = diffExcerpts(prevMsg?.text ?? '', currMsg?.text ?? '');
  return {
    kind: 'history',
    messageCountBefore: prevTexts.length,
    messageCountAfter: currTexts.length,
    firstDiffIndex,
    diffRole: currMsg?.role ?? prevMsg?.role ?? null,
    reason,
    oldExcerpt: excerpt.oldExcerpt,
    newExcerpt: excerpt.newExcerpt,
    message: `消息历史在第 ${firstDiffIndex + 1} 条（${currMsg?.role ?? prevMsg?.role ?? '?'}）发生分叉（${reason}：${prevTexts.length} → ${currTexts.length} 条）`,
  };
}

/**
 * Compare previous normalized request and current request/options.
 * Returns structured diff, estimated lost tokens/ratio, idle TTL hint, and extra CNY cost.
 */
export function compareRequests(previousInput, currentInput, config = {}) {
  const minLostTokens = config.minLostTokens ?? 50_000;
  const minLossRatio = config.minLossRatio ?? 0.2;
  const idleTtlHintMs = config.idleTtlHintMs ?? DEFAULT_TTL_HINT_MS;
  const now = config.now ?? Date.now();
  const prev = previousInput?.comparable !== undefined ? previousInput : normalizeRequest(previousInput, config.previousCapabilities ?? config);
  const curr = currentInput?.comparable !== undefined ? currentInput : normalizeRequest(currentInput, config);
  const previousPromptTokens = Number.isFinite(config.previousPromptTokens) ? config.previousPromptTokens : null;
  const idleMs = Number.isFinite(config.previousCompletedAt) ? Math.max(0, now - config.previousCompletedAt) : null;
  const likelyServerEviction = idleMs !== null && idleMs >= idleTtlHintMs;

  if (!prev.comparable || !curr.comparable) {
    const unknownMsg = prev.unknown ?? curr.unknown ?? '请求输入不可可靠比较';
    const significant = previousPromptTokens !== null && previousPromptTokens >= minLostTokens;
    return {
      unknown: true,
      estimated: true,
      lossTokens: null,
      lossRatio: null,
      previousPromptTokens,
      commonPrefixChars: null,
      previousChars: prev.chars ?? null,
      idleMs,
      likelyServerEviction,
      estimatedExtraCost: estimateExtraCost({ lostTokens: previousPromptTokens, model: curr.model ?? prev.model, at: now }),
      changes: [{ kind: 'unknown', message: unknownMsg }],
      previousFingerprint: prev.fingerprint ?? null,
      fingerprint: curr.fingerprint ?? null,
      significant,
      reason: unknownMsg,
    };
  }

  const changes = [];
  const routeChanged = prev.provider !== curr.provider || prev.model !== curr.model;
  if (routeChanged) {
    changes.push({
      kind: 'route',
      from: `${prev.provider ?? '?'}/${prev.model ?? '?'}`,
      to: `${curr.provider ?? '?'}/${curr.model ?? '?'}`,
      message: `模型路由切换：${prev.provider ?? '?'}/${prev.model ?? '?'} → ${curr.provider ?? '?'}/${curr.model ?? '?'}`,
    });
  }
  const toolDiff = summarizeToolChanges(prev.tools, curr.tools);
  if (toolDiff) changes.push(toolDiff);

  if (prev.system !== curr.system) {
    const excerpt = diffExcerpts(prev.system, curr.system);
    changes.push({
      kind: 'system',
      commonPrefixChars: excerpt.diffOffset,
      oldChars: prev.system.length,
      newChars: curr.system.length,
      oldExcerpt: excerpt.oldExcerpt,
      newExcerpt: excerpt.newExcerpt,
      message: `System Prompt 在第 ${excerpt.diffOffset} 字符处分叉（${prev.system.length} → ${curr.system.length} 字符）`,
    });
  }

  const historyDiff = summarizeHistoryChanges(prev.messageTexts, curr.messageTexts);
  if (historyDiff) changes.push(historyDiff);

  const prefix = routeChanged ? 0 : commonPrefixLength(prev.text, curr.text);
  const commonChars = Math.min(
    prev.chars,
    prefix + (prev.weightedSpans ?? []).filter(s => s.end <= prefix).reduce((sum, s) => sum + s.extra, 0),
  );
  const lossRatio = prev.chars > 0 ? Math.max(0, 1 - commonChars / prev.chars) : 0;
  const lossTokens = previousPromptTokens === null ? null : Math.round(previousPromptTokens * lossRatio);
  if (lossRatio === 0) {
    for (const c of changes) c.preservesPrefix = true;
  }

  const significant = lossTokens !== null && lossTokens >= minLostTokens && lossRatio >= minLossRatio;
  const estimatedExtraCost = estimateExtraCost({
    lostTokens: lossTokens ?? 0,
    model: curr.model ?? prev.model,
    at: now,
  });

  return {
    unknown: previousPromptTokens === null,
    estimated: true,
    lossTokens,
    lossRatio,
    previousPromptTokens,
    commonPrefixChars: commonChars,
    previousChars: prev.chars,
    idleMs,
    likelyServerEviction,
    estimatedExtraCost,
    changes,
    previousFingerprint: prev.fingerprint,
    fingerprint: curr.fingerprint,
    significant,
    reason: changes.length ? changes.map(c => c.message).join('；') : '请求前缀与上次一致',
  };
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
  const cacheReadTokens = Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0;
  const cacheWriteTokens = Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0;
  const outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  const hitRate = promptTokens > 0 ? cacheReadTokens / promptTokens : null;
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, promptTokens, hitRate };
}

/**
 * Evaluate actual post-call usage against the previous call to emit a WARN when
 * an unexpected or significant cache miss actually occurred.
 */
export function detectActualMiss({ previousUsage, currentUsage, diffResult, model, at = Date.now(), config = {} } = {}) {
  const minLostTokens = config.minLostTokens ?? 50_000;
  const minLossRatio = config.minLossRatio ?? 0.2;
  const curr = normalizeUsage(currentUsage);
  if (!curr || !previousUsage || !Number.isFinite(previousUsage.promptTokens) || previousUsage.promptTokens < minLostTokens) {
    return null;
  }
  const actualLostTokens = Math.max(0, previousUsage.promptTokens - curr.cacheReadTokens);
  const actualLossRatio = previousUsage.promptTokens > 0 ? actualLostTokens / previousUsage.promptTokens : 0;
  if (actualLostTokens < minLostTokens || actualLossRatio < minLossRatio) return null;

  return {
    actualLostTokens,
    actualLossRatio,
    previousPromptTokens: previousUsage.promptTokens,
    usage: curr,
    estimatedExtraCost: estimateExtraCost({ lostTokens: actualLostTokens, model, at }),
    idleMs: diffResult?.idleMs ?? null,
    likelyServerEviction: Boolean(diffResult?.likelyServerEviction),
    changes: diffResult?.changes ?? [],
  };
}
