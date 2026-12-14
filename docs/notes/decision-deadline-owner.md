# decision-deadline-owner — 待决 deadline 的唯一 owner

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2 第 4 条（"超时终态化归 Runtime，UI 只渲染倒计时"）、§10.1（W3/W5 行的"待续：决策 deadline 策略"）
- 涉及模块：新增 `src/agentruntime/decision_deadline.ts`（+测试）；`src/agentruntime/run_handle.ts`；`src/core/runtime_host.ts`、`src/core/runtime.ts`、`src/core/decision_surface_test.ts`；`src/acp/server.ts`；`src/config/settings.ts`（`decision.timeoutMs`、`pluginPolicy` 段）；`src/tui/{service,core_service,app_controller,app.tsx,i18n,tui_session}.ts`；`webui/src/{core-client,store,transcript,conversation-screen}.ts`
- 状态：done

## 背景：deadline 曾经有两个互不知情的主人

W3/W5 两行都记着同一条"待续"：ACP 用自己的协商超时算 deadline 并**自己**落 `expiresAt`；Core/Runtime 路径（`RuntimeRun.registerDecision` → `persistDecision`）**完全不落** deadline，`decision.list` 也不带，于是除 ACP 以外的前端既没有倒计时可渲染，也没有超时终态可依靠。同一个产品里"要不要等一个人"有两个答案。

## 关键决策

### 1. 一个纯函数 owner，优先级 requested → settings → 产品默认

`resolveDecisionDeadline({requestedMs, settingsMs})` 返回 `{timeoutMs, source, expiresAt}`：适配器/客户端协商值 > settings > 5 分钟默认；**负值显式关闭**，0 视为未设置（与适配器自己读选项字段的 `> 0` 判据一致，避免"0 表示立刻超时"这种意外）。它是纯函数、可注入时钟，所以每个入口拿到的是同一个值，而不是各自复述一遍规则。

### 2. deadline 在注册时铸成、之后不再重算

`RuntimeRun` 持 `#deadlines: Map<id, Date>`：`registerDecision` 铸一个 instant 并随 pending 记录落库；`deadlineFor(id)` 给执行计时器与投影用同一个值。倒计时因此不可能跳变，也不会因为重复注册被重铸。

### 3. 终态化归 Runtime，且不是伪造的 "resolved"

`RuntimeRun.timeoutDecision(id, kind, reason)` 走 `DecisionService.resolveWith({status:"timed_out"})`：先确认仍在 pending（`DecisionService` 把"重复的同一 resolution"当幂等重试，直接复用会把一次真超时误报成成功），再落 `timed_out` 记录。Core 的 run 循环在 `Promise.race` 里加第三个选手 `pending.expired`，命中后**拒绝该工具调用**（approval → false，question → 空答案）并继续跑——不是挂起，也不是假解决。

### 4. 没有 deadline 就是真的没有

`settings.decision.timeoutMs: -1` 时不落 `expiresAt`、不投影、不设计时器：`replayDecisionsAt` 也就永远不会把它判成过期。这保住了"前台 TUI 永远等待"的既有语义——TUI 走 Core 投影路径时其 `TuiRun` 根本没有 DecisionService，不受默认 5 分钟影响；受影响的只有 Core/ACP 这两个远端前端。

### 5. ACP 从"算 deadline 的人"变成"喂协商值的人"

`effectivePermissionTimeoutMs()/effectiveQuestionTimeoutMs()` 改为委托 `decisionDeadlineMs(kind)`（ACP 的 `permissionTimeoutMs`/`questionTimeoutMs` 作为 requested 输入），`defaultPermissionTimeoutMs/defaultQuestionTimeoutMs` 成为共享默认的别名，`deadline` instant 直接取 owner 的 `expiresAt`。ACP 原有的提醒标记与 `racePendingRequest` 执法一字未动——只是它执法用的值和它落库的值现在是同一个。

### 6. 三个前端各自只做投影

- Core：`CorePendingDecisionView.expiresAt`（ISO）+ `settings.get` 多投影一个 `decisionTimeoutMs`（0 = 不设限），反向请求体里也带 `expiresAt`，直播与恢复两条路径同源。
- WebUI：`DecisionDeadline` 组件按秒渲染 `m:ss`/`Ns`，≤30s 转 warning，归零显示 expired；pending 折叠行的 `detail` 也带同一 instant。
- TUI：`TUIDecisionRequest.expiresAt` → `AppController.noteDecisionDeadline` → 审批面板一行"将于 X 自动拒绝"（`approval.deadline`，中英双Catalog）。不tick：前台终端的这一行只需要说清事实。

## 契约如何证明

- `src/agentruntime/decision_deadline_test.ts`（9 例）：优先级三态、负值关闭、0 落空、NaN/Infinity 不信、settings 读取截断、剩余时间钳零、字符串 deadline 往返。
- `src/agentruntime/run_handle_test.ts`（7 例）：无 deadline 不铸、有 deadline 每决策一个稳定 instant、答完即忘、超时后不可重复且 durable 记录为 `timed_out` + reason、clear 不再记、无 deadline 时 ledger 里没有 `expiresAt`。
- `src/core/decision_surface_test.ts`（+2 例，真 Core + 真 run）：没人答题时 run 自行到终态、ledger 两条记录（pending 带 `expiresAt` → `timed_out`）、投影带 ISO deadline；`timeoutMs:-1` 时 300ms 后仍在等待且投影无 deadline，答完仍能正常收尾。
- `src/acp/server_test.ts`（+2 例）：协商值胜出且带 instant、question 独立取值、负值 = 0；settings 生效、协商值仍可压过 settings、settings 负值胜过产品默认。
- `src/tui/tui_session_service_test.ts`（+1 例）：Core 投影的 deadline 原样进审批面板，无 deadline 时面板不显示。
- `webui/src/conversation_test.ts`（+1 例）：直播路径（请求体）与恢复路径（投影字段）都带同一 instant；无 deadline 投影为 undefined。

## 踩坑

- `DecisionService` 的幂等重试分支：同一 resolution 重复提交会**正常返回**而非抛错，第一版 `timeoutDecision` 因此把第二次超时报成 true。改为先查 pending 再提交。
- `Promise.race` 的哨兵不能用裸 `symbol` 常量：TS 在多候选 race 里会把 `typeof` 退化成 `symbol`，需要显式 `unique symbol` + 具名类型别名。
