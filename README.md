# dsh-cache-helper

面向 DeepSeek Harness（`0.3.0-rc.3`+）的轻量级**上下文缓存前缀守门员**：在发送前捕获前缀破坏风险并展示精确 Diff 与峰谷多花费用估算，保留真实未命中 WARN 与每轮末次缓存读数，并支持**一键创建新会话让 Agent 排查缓存失效原因**。

**当前版本：0.4.1（2026-12-28）。**

## 为什么在 0.4.0 做减法

跨会话历史统计、热力图与账单拆分已经由社区成熟的 `dsh-context` 与 `dsh-cost-meter` 覆盖。`0.4.0` 主动移除了重叠的四标签离线看板、后台分析任务队列与冷会话全量重放，只保留不可替代的实时守门与根因分析链路，从而大幅降低对宿主内部接口的耦合面并完整适配 DSH `0.3.0-rc.3`（React 19 / `webServer` owner 鉴权 / 新版 `@deepseek-ai/dsh-llm`）。

## 核心能力

| 能力 | 行为说明 |
|---|---|
| **发送前前缀门禁** | 在 `llm/stream` 截获主会话与原生子任务请求，比较上次实际请求的标准化前缀；达到阈值时暂停发送并弹出确认框 |
| **精确结构化 Diff** | 明确区分并高亮：模型路由切换、工具增删/参数或描述变更/顺序重排、System Prompt 首次分叉偏移与前后片段、消息历史截断/压缩/替换位置 |
| **峰谷多花费用估算** | 结合北京时间（`Asia/Shanghai`）高峰/低谷时段（`00:30–08:30` 低谷优惠）与本地 DeepSeek 参考价表，直观显示预计多花人民币金额（标注为本地参考估算，非账单实扣） |
| **服务端空闲过期提示** | 当距离上次请求超过可配空闲阈值（默认 10 分钟）时，提示可能叠加服务端缓存自然淘汰 |
| **一键新会话分析原因** | 在发送前确认弹窗与输入区 WARN 告警中点击 **新会话分析原因**，通过 `ctx.sessionController` 自动新建工作区会话并注入包含指标与精确 Diff 的只读排查提示词（不会自动放行待确认请求） |
| **每轮末次缓存读数** | 在回答底部显示本轮最后一次实际调用的 `cacheReadTokens` 与命中率 |
| **实际未命中 WARN** | 根据实际返回 `usage` 核对旧前缀损失，保留可展开与忽略的告警条 |
| **轻量设置页** | 在「设置 → 缓存保护」热更新 `minLostTokens`、`minLossRatio`、`idleTtlHintMinutes`、`childProtection`，以及恢复已忽略的会话 |

## 兼容范围

- **Node.js**：`^24.22.3 || >=26.13.1`
- **DeepSeek Harness**：`>=0.3.0-rc.1 <0.5.0-0`（已验证 `0.3.0-rc.3` / `0.4.0-rc.1`）

## 安装

```bash
dsh plugin --profile web add dsh-cache-helper
```

## 本地开发与验证

```bash
npm run build
npm test
npm run test:e2e   # 隔离拉起真实 dsh web 并真实调用 DeepSeek 验证 6 组正/反向用例
npm pack --pack-destination ~/.dsh/local-packages
dsh plugin --profile web add ~/.dsh/local-packages/dsh-cache-helper-0.4.1.tgz
dsh --profile web --dump-config
```

## 数据保存与安全边界

- `$DSH_HOME/storages/cache-helper/web-state.json`（v2）：仅保存已忽略的告警 ID 与忽略发送前检查的会话 ID，兼容继承 `0.3.3` 的偏好设置。
- `/dsh-cache-helper/api/*` HTTP 路由声明 `auth: 'required'` 并校验 `peer?.principal?.kind === 'owner'`，拒绝非浏览器 owner 的访问。
- 一键分析会话的提示词显式要求只读排查，不自动修改任何代码或配置文件。
