# W3 — 拦截屏（Approval/Question 对话框 + retry/compaction/plan 卡）

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2 第 4 条（反向请求/挂起态恢复）、§12.3（W3 行）、§10.1 状态表 W2/W3
- 涉及模块：`src/core/runtime.ts`（决策契约与宿主方法）、`src/core/runtime_protocol.ts`（`decision.list`/`approval.resolve`/`question.resolve` 解析）、`src/core/dispatcher.ts`（三个方法族的路由与 extension 前缀收敛）、`src/core/runtime_host.ts`（决策生命周期 + 每 run 恰一终态 + 终态词表映射）、`src/agentruntime/run_handle.ts`（`registerDecision` 可带 payload）；`webui/src/core-client.ts`（反向请求解析与应答、决策 RPC）、`webui/src/transcript.ts`（pending 决策折叠）、`webui/src/store.ts`（决策状态与两条答题路径）、`webui/src/conversation-screen.tsx`（对话框 + 卡片）、`webui/src/styles.css`
- 状态：done（markdown/diff/高亮族 vendored 与决策 deadline 仍待续；WS ticket 已在 W5 落地）

## 目标与边界

按 §12.3 的 W3 判据交付：Approval/Question 对话框（含 replay 恢复）、retry/compaction 事件卡、plan 视图，并满足"断连重连后挂起决策可恢复且与 TUI 裁决一致"。依赖方向不变：transport → React-free store → 屏幕组件，屏幕不碰 Core。

## 关键决策

### 1. 决策不是 run 事件，因此有自己的投影面

Core 的 run 循环对 approval/question **不 yield**（它把请求转成反向请求后 `continue`），所以 `run.events.replay` 里从来没有决策帧——刷新后的浏览器无法从事件流恢复对话框。本次不把决策塞进事件流（那会让 TUI 同时收到"桥的反向请求"和"流里的请求事件"而双开对话框），而是补上协议里早已预留、却从未实现的三个方法：

- `decision.list`：从 Runtime 的**持久决策账本**投影仍在等待的决策（已解决/已取消/已过期都不复活）；
- `approval.resolve` / `question.resolve`：持有决策身份但没有活跃 socket 的客户端（刷新后的标签页、第二个标签页）直接答题。

三者都是 Host 域方法（session/run 状态归 Runtime），因此把它们从 `isExtensionMethod` 的 `approval.`/`question.` 前缀里摘出来——管理面是无状态文档，决策不是。

### 2. 一条 run 一个 `RuntimeRun`，决策语义只有一份

`#promptOwned` 为每个 run 建一个前端中立的 `RuntimeRun`（execution + decisions + sessionDir + runId + mode/model/source）：请求到达时 `registerDecision(id, kind, payload)`（内存 first-response-wins + 一条带 payload 的 pending 账本记录），答题后 `resolveDecision`（resolved 记录），run 结束时 `clearDecisions`（cancelled/timed_out）。与 ACP 用的是同一套 `DecisionService`/`DecisionRecord`，没有第二份决策模型。

### 3. 两条答题路径在同一个 race 上汇合

run 循环 `await Promise.race([reverseRequest(...), pending.answered])`：浏览器在 socket 上应答走前者；`approval.resolve` 走后者（`settle` 一个合成的 JSON-RPC 响应）。之后由循环统一 `agent.handleApprovalResponse` + 记账——**答题的副作用只有一个 owner**，第二条应答自然落空（`#pendingDecisions` 已删除该条目 → 抛"not pending"，即 first-response-wins 从答题方看到的样子）。`resolveApproval` 还会 `await pending.finished`，让紧接其后的 `decision.list` 看到已提交的账本。

### 4. 挂起态恢复靠账本 + 会话恢复时的终态化

`openSession` 调 `terminalizeUnrecoverableDecisions`（对齐 ACP 的 session restore）：上一个进程留下、且其 run 已不活跃的请求记 cancelled；过期项记 timed_out；仍活跃 run 的请求原样保留（循环还停在它上面）。因此 `pendingDecisions` 永远不会给前端一个没人能关的对话框。

### 5. WebUI：直播与恢复同源，答题只经 store

`transcript.ts` 自己维护 `pending: PendingDecision[]`（请求事件入列、响应事件出列；replay 到一半的历史因此能恢复对话框），`withLiveDecision`/`withoutDecision` 让"socket 上收到的请求"和"replay 到的同一请求"折叠成一个。store 把两条路径收敛到 `answerApproval`/`answerQuestion`，且**一次答题只走一条路**：有 live 句柄就在原 socket 上应答（Core 就停在这个响应上，随后由 run 循环统一记账），没有（恢复出来的对话框）或 socket 已不能投递时才走 `approval.resolve`——同时走两条会让第二次变成拒绝。对话框乐观关闭，失败只报 error。对话框可隐藏但不可丢弃——run 还停在决策上，横幅把同一个决策带回来。

### 6. 顺带修掉两个被测试逼出来的 canonical 违约

- **每 run 恰一终态**：canonical 词汇里 `RUN_FINISHED` 与旧 `DONE`/`ERROR` 都是终态，第二个终态事件会让 `execution.finishWithState` 抛 "execution is not active"，被 catch 当成业务失败再发一条 `run_finished{status:failed}`（正是 W0 记录的那条观察）。现在终态提交与发布都受 `!terminal` 保护，catch 也不再覆盖已提交的终态。
- **终态词表映射**：Agent 说 `success`，CoreRunView 说 `completed`；原来 `publish` 只认后者，于是成功 run 的视图永远停在 `running`。映射只在 `publish` 里做一次。

## 契约如何证明

`src/core/decision_surface_test.ts`（4 例，脚本化 provider + 隔离 OPENSAC_DIR）：

1. 直播路径：agent 模式下一次未授权 bash → 反向请求带 `approvalTool`/`approvalArgs` → 应答后 run 完成、`pendingDecisions` 为空；
2. 无 socket 路径：反向请求永不应答 → 轮询 `pendingDecisions` 拿到请求体 → `resolveApproval` 答题 → run 完成 → 第二次答题被拒（first-response-wins）；
3. 会话恢复：给一个不活跃 run 的 pending 记录 + 一个已 resolved 记录 → `openSession` 后 pending 为空、账本里 stale 项为 cancelled、resolved 不被复活；
4. **端到端**：真 `CoreServer` + 真 `CoreEventStream` + **WebUI 自己的 `CoreClient`**（`webui/src/core-client.ts`，无 `src/` import）——浏览器从 socket 收到反向请求、在原 socket 上应答、`decision.list` 变空、run 视图落到 `completed`。

`src/core/dispatcher_test.ts`（+1 例）：三个方法族的路由、空 `runId` 表示"整个 session"、畸形答题是 -32602 且不触达 Host。

`webui/src/conversation_test.ts`（+7 例）：replay 恢复 pending、resolved 不复活、直播与 replay 折叠成一个决策、question 带 options、直播答题只走原 socket（不再重复调 `approval.resolve`）、socket 失效时回落到 Core、恢复的决策走 Core、别的 run 的决策被忽略、question 答题原样送达。

`webui/src/core_client.e2e_test.ts`（+3 例）：反向请求与 run 帧的解析分离、三个 RPC 的投影、**真服务器 + 真 WebSocket** 上反向请求送达监听器并就地应答。

## 验证

- `npm run check` ✓；`eslint` 0 errors、本批新增文件 0 告警；`prettier --check .` ✓；`npm run test:architecture` 32/32。
- 焦点套件：`src/core/*` + `src/cli/*` 339/339；`src/agentruntime/*` 212/212；webui（conversation 21 + core_client 7 + storyboard 5）33/33。
- 回归面：`npm test` 2625/2625 全绿。
- bundle：143.9kb JS / 76.9kb CSS；storyboard 图仍无 `src/` 输入。

## 待续

- markdown 链、DiffBlock/CodeCard、代码高亮、全彩图标族 vendored（含三处上游包触碰点改写），随后把助手文本换成真 markdown。
- WS 认证 ticket（§12.3 发现二）：W5 已实现（一次性、短时效、绑客户身份），见 `w5-ws-ticket-and-packaging.md`。
- 决策 deadline：ACP 有 5 分钟默认超时并投影倒计时；Core 侧本次**没有**引入超时（不改变 TUI 现有的"永远等待"语义），因此 UI 只显示"等待中"而不显示倒计时。要让 §12.2 第 4 条的"超时终态化归 Runtime，UI 只渲染倒计时"完整成立，需要一次跨入口的超时策略决策（含 `DecisionRecord.expiresAt` 的写入方）。
- §12.3 发现三：双身份/client-id 显式化（多连接/浏览器场景下先验证再开更广的装载面）。
