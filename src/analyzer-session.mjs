import { randomUUID } from 'node:crypto';

function formatNumber(n) {
  return Number.isFinite(n) ? new Intl.NumberFormat('zh-CN').format(Math.round(n)) : '未知';
}

function formatPercent(r) {
  return Number.isFinite(r) ? `${(r * 100).toFixed(1).replace(/\.0$/, '')}%` : '未知';
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '未知';
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  const mins = ms / 60_000;
  return mins >= 60 ? `${(mins / 60).toFixed(1)} 小时` : `${mins.toFixed(1).replace(/\.0$/, '')} 分钟`;
}

function formatChangeDetails(changes = []) {
  if (!changes.length) return '- 无明显本地前缀差异（可能是服务端自然冷淘汰或未知适配投影变化）';
  const lines = [];
  for (const ch of changes) {
    lines.push(`- **${ch.kind}**：${ch.message}`);
    if (ch.kind === 'tools') {
      if (ch.added?.length) lines.push(`  - 新增工具：${ch.added.join(', ')}`);
      if (ch.removed?.length) lines.push(`  - 移除工具：${ch.removed.join(', ')}`);
      if (ch.changed?.length) lines.push(`  - 定义变化：${ch.changed.map(item => `${item.name}（${item.detail}）`).join('；')}`);
      if (ch.reordered) lines.push('  - 工具顺序发生变化');
    } else if (ch.kind === 'system' || ch.kind === 'history') {
      if (ch.oldExcerpt) lines.push(`  - 变化前片段：\`${ch.oldExcerpt}\``);
      if (ch.newExcerpt) lines.push(`  - 变化后片段：\`${ch.newExcerpt}\``);
    }
  }
  return lines.join('\n');
}

/**
 * Build a structured diagnostic prompt for a fresh analyst session.
 */
export function buildCacheAnalysisPrompt(context) {
  const triggerLabel = context.trigger === 'pending' ? '发送前缓存风险拦截' : '实际缓存未命中告警';
  const cost = context.estimatedExtraCost
    ? `约 ¥${context.estimatedExtraCost.extraCostCny.toFixed(4)}（${context.estimatedExtraCost.periodLabel}，${context.estimatedExtraCost.disclaimer}）`
    : '未知';
  const usageLines = context.usage
    ? [
        `- 实际命中读取：${formatNumber(context.usage.cacheReadTokens)} tok（命中率 ${formatPercent(context.usage.hitRate)}）`,
        `- 实际未缓存输入：${formatNumber(context.usage.inputTokens)} tok`,
        `- 实际缓存写入：${formatNumber(context.usage.cacheWriteTokens)} tok`,
      ]
    : [];

  return [
    '请帮我分析一次 DeepSeek Harness 上下文前缀缓存失效的原因，并给出后续规避建议。',
    '',
    '## 事件上下文',
    `- 触发来源：${triggerLabel}`,
    `- 原会话 ID：\`${context.sourceSessionId}\``,
    `- 原会话标题：${context.title || '未命名'}`,
    `- 项目 / 目录：${context.project || '未知'}（\`${context.cwd || '未知'}\`）`,
    `- 提供方 / 模型：${context.provider || '?'} / ${context.model || '?'}`,
    `- 轮次 / 步骤：第 ${context.turn ?? '?'} 轮 · 步骤 ${context.step ?? '?'}`,
    `- 距上次调用间隔：${formatDuration(context.idleMs)}${context.likelyServerEviction ? '（已超过空闲阈值，可能叠加服务端缓存自然淘汰）' : ''}`,
    '',
    '## 损失与费用估算',
    `- 上次输入规模：${formatNumber(context.previousPromptTokens)} tok`,
    `- ${context.trigger === 'pending' ? '预计' : '实际'}旧前缀损失：${formatNumber(context.lostTokens)} tok（${formatPercent(context.lossRatio)}）`,
    ...usageLines,
    `- 预计多花费用：${cost}`,
    '',
    '## 捕获到的本地前缀 Diff 线索',
    formatChangeDetails(context.changes),
    '',
    '## 请你完成以下分析',
    '1. 判断根因属于哪一类：工具声明变更/插件热更新、System Prompt 动态注入变化、历史消息压缩/截断/替换、模型路由切换，还是静置过久导致服务端冷淘汰。',
    '2. 如有帮助，可只读检查本机原会话日志（`~/.dsh/sessions`）或 DSH profile 插件配置（`~/.dsh/profiles`）佐证你的结论。',
    '3. 给出简明结论与具体可执行的防失效建议。',
    '4. **约束**：只做只读排查与分析，不要修改任何代码、插件或配置文件。',
  ].join('\n');
}

// DSH 0.4 dropped `Workspace.path`; the directory now belongs to the workspace's
// default environment. An unresolvable environment only disqualifies that workspace.
function workspaceMainDirectory(environments, ws) {
  if (!ws.defaultEnvironmentId || typeof environments?.mainDirectory !== 'function') return undefined;
  try {
    return environments.mainDirectory(ws.defaultEnvironmentId);
  } catch {
    return undefined;
  }
}

function resolveWorkspaceId(ctx, sourceSessionId, cwd) {
  const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry;
  if (!registry || typeof registry.list !== 'function') return undefined;
  const workspaces = registry.list();
  if (!Array.isArray(workspaces)) return undefined;
  const bySession = workspaces.find(ws => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sourceSessionId));
  if (bySession) return bySession.id;
  if (cwd) {
    const byDirectory = workspaces.find(ws => ws.path === cwd || workspaceMainDirectory(registry.environments, ws) === cwd);
    if (byDirectory) return byDirectory.id;
  }
  return undefined;
}

/**
 * Create a brand-new DSH session and enqueue the diagnostic prompt via `ctx.sessionController`.
 */
export async function launchAnalysisSession(ctx, context, signal) {
  const prompt = buildCacheAnalysisPrompt(context);
  const sc = ctx.get?.('sessionController') ?? ctx.sessionController;
  if (!sc || typeof sc.create !== 'function' || typeof sc.prompt !== 'function') {
    return {
      ok: false,
      error: '当前宿主未挂载 sessionController，无法自动创建分析会话（已返回诊断提示词）。',
      fallbackPrompt: prompt,
    };
  }

  const workspaceId = resolveWorkspaceId(ctx, context.sourceSessionId, context.cwd);
  const created = await sc.create(workspaceId ? { workspaceId } : context.cwd ? { cwd: context.cwd } : {});
  const shortTitle = context.title ? context.title.slice(0, 24) : context.sourceSessionId.slice(0, 12);
  const title = `缓存分析：${shortTitle}`;
  if (typeof sc.rename === 'function') {
    await sc.rename({ sessionId: created.sessionId, title }).catch(() => {});
  }
  await sc.prompt({
    sessionId: created.sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: prompt }],
  }, signal ?? new AbortController().signal);

  return {
    ok: true,
    sessionId: created.sessionId,
    title,
    workspaceId: workspaceId ?? null,
  };
}
