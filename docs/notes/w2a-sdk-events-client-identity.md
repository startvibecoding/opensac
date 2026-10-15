# W2a — SDK 事件词汇、client 身份与 Core 客户端（W2 前置）

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.3 发现一/二/三、§12.3 状态表 W2
- 涉及模块：新增 `sdk/events/`（词汇 + parity 测试）、`webui/src/core-client.ts`、`webui/src/event-map.ts`、`webui/src/core_client.e2e_test.ts`；`src/core/auth.ts` + `src/core/server.ts`（subprotocol 身份）、`src/core/server_test.ts`（upgrade 归属用例）、`src/architecture/guard.ts`（前端禁自定义 EVENT_ 常量）
- 状态：done（W2 对话屏本体待续）

## 目标与边界

对话屏之前必须先修掉 W0 记下的三项前置。本切片做发现一（事件词汇单一来源）与发现三（双身份），并把 WebUI 的 Core 客户端与事件映射表立起来；发现二（WS 认证 ticket）明确留给需要认证的场景，本地单用户同源暂不需要。不画任何界面。

## 关键决策

### 1. `sdk/events` 镜像 canonical 词汇，用 parity 测试锁死

SDK 不能 import `src/`，所以 `sdk/events/types.ts` **镜像** `src/agent/events.ts` 的 30 个 EventType、5 个 TaskStatus、4 个 ToolExecutionState。镜像会漂移，因此 `sdk/events/events_test.ts` 逐个常量断言两侧相等，并断言 `EVENT_TYPES` 恰好覆盖这些常量（无重复、无虚构）。上游改名/改号/新增 → 测试红，而不是前端静默渲染错节点。

### 2. 前端禁自定义事件常量（架构守卫）

`webui/**` 出现 `const EVENT_XXX =` 即违规（消息指向 `sdk/events`）。这把"手抄编号"从纪律变成静态事实——W0 spike 首版正是凭直觉抄错 `message_end` 的位置。

### 3. 事件映射表：全覆盖 + 未知类型忽略

`webui/src/event-map.ts` 是唯一的 canonical → 显示节点翻译点：30 个类型**全部**有分类（测试断言无遗漏、无虚构），只推进内部状态的分类为 `ignored` 但不缺席；未知类型走 `ignored` 不炸——新 Core 对旧前端必须降级而不是崩溃。

### 4. 双身份：RPC 带头，WS 带 subprotocol

浏览器**不能**给 WebSocket 设请求头，所以同一个 client id 在两条通道用两种载体：`/rpc` 用 `x-opensac-client-id` 头（Core 早已支持），`/events` upgrade 用** offered subprotocol** `opensac-client-id.<id>`（`ws` 默认回显客户端提供的第一个 subprotocol，服务端从请求头读回）。Core 侧 `resolveClientIdentity` 增加 subprotocol 回退；`webui/src/core-client.ts` 在 `new WebSocket(url, [...])` 时带上。

测试两侧都钉死：`src/core/server_test.ts` 断言带 subprotocol 的 upgrade 被归属到该 id；`webui/src/core_client.e2e_test.ts` 用真 CoreServer 断言带身份的 socket 只产生**一个** client，而不带身份的 socket 拿到自己的生成 id——后者正是发现三预测的失败模式。

### 5. Core 客户端保持"普通 fetch + 一个 WebSocket"

无框架、无 `src/` 依赖，只有 `session.create/prompt`、`run.events.replay`、`run.events.subscribe` 与 `core.clients.list`。这是 W0 "WebUI 是纯 projection"的物理证据的延续：整个客户端 200 行出头。

## 契约如何证明

- `sdk/events/events_test.ts`（3）：30 个常量逐个 parity、`EVENT_TYPES` 覆盖性、TaskStatus/ToolExecutionState parity、`agentEventOf` 帧解析。
- `webui/src/core_client.e2e_test.ts`（4）：映射表全覆盖且无虚构；流式/工具/终态分类正确、未知类型 ignored；`parseNotification` 只认 `run.event`；**真 Core + 真 WS** 的身份归属（一带一、匿名独得）。
- `src/core/server_test.ts`（+1）：upgrade 从 subprotocol 读身份。

## 验证

- `npm run check` ✓；`lint` 0 errors（本批文件清零）；`fmt:check` ✓；`test:architecture` 32/32。
- 焦点套件 232/232（webui + sdk + src/core）。
- 回归面：`npm test` 2596 项，仅 `src/core` 既有 flaky 偶发失败（干净树可复现）。

## 待续（W2 对话屏）

- 发现二：**WS 认证 ticket**。Core `/events` 与 `/rpc` 一样只认 Authorization 头，而浏览器 WS 带不了头。本地单用户（`auth:false`）不受影响；需要认证时的方案是一次性短时效 ticket 换 WS 会话（ticket 走 query，密码永不进 URL）——W5 已实现，见 `w5-ws-ticket-and-packaging.md`。
- 对话屏本体：ChatView/输入区/消息队列/草稿 + 上述映射表逐事件渲染；历史会话用 `run.events.replay` 播种，与 TUI 同源。
- markdown 链、DiffBlock/CodeCard、代码高亮、全彩图标族的 vendored（W1 时故意留下），含三处上游包触碰点改写。
