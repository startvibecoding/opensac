# P1b — agent_manager 装配点迁入同一条钩子链

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.2/§6.3、§10.1 状态表 P1b
- 涉及模块：新增 `src/agentruntime/tool_hook_chains.ts`；`src/agentruntime/agent_manager.ts`（两个构造钩子）、`src/agentruntime/session_runtime.ts`（buildAgent 改用共享 builder，删除本地副本）、`src/agentruntime/mod.ts`（公开面）
- 状态：done（P1c/d 待续）

## 目标与边界

P1a 把 `SessionRuntime.BuildAgent` 的两条工具钩子链化；`agent_manager.ts`（`createAgentManager`，ACP/Core Runtime Host 的构造入口）仍在自行拼装 hook 函数，形成"两条装配路径"。本切片令两个构造入口**共用同一条门**：同一个 builder、同一批内核节点 id/秩，消除第二条装配路径。不改任何现有行为。

## 关键决策

### 1. builder 抽到独立模块，而不是塞进 hook_chain.ts 或留在 session_runtime.ts

`tool_hook_chains.ts` 只做编排：包装 `beforeToolCallForPolicy`/`beforeToolExecuteForRuntime` 的现成产物为内核节点，不内联第二份求值逻辑。不放 `hook_chain.ts` 是因为那个模块刻意不 import Agent 类型（保持 generic）；不放 `session_runtime.ts` 是因为 agent_manager 不能反向依赖 70KB 的 SessionRuntime（且它本就为避开环而只依赖窄视图）。节点 id 常量（`KERNEL_POLICY_NODE`/`KERNEL_SESSION_POLICY_NODE`/`KERNEL_FENCE_NODE`/两个 adapter id）随之成为跨入口契约的一部分，测试直接断言它们。

### 2. per-session 策略节点与 manager 级策略节点同为内核秩，用 order 分先后

`agent_manager` 的语义特殊：`beforeToolCallForSession(sess)` 要按**被绑定 session 自身 source** 解析策略，再与 runtime 级策略串联（旧代码经 `factory.ts` 的 `composeBeforeToolCall(session, manager)`，session 先跑）。迁到链上后两者都是不可覆盖的内核节点：`kernel:source-policy:session`（order 0）+ `kernel:source-policy`（order 1）。同为 KERNEL_RANK 而不用 CONTRIBUTED_RANK，是因为 manager 级策略同样是非覆盖安全语义，不该被未来的插件节点插到前面。

### 3. 链整体经 `beforeToolCallForSession` 下发，不再设 factory 级 `beforeToolCall`

旧路径两个字段并存、由 factory 组合；现在 agent_manager 只下发 `beforeToolCallForSession`（返回编译后的整条链），factory 的 `composeBeforeToolCall(chain, undefined)` 退化为恒等。没有删 factory 的 compose 与字段：它们仍被 parity 测试与既有 API 形状使用，删除属 P2/后续清理，且不在本切片收益内。

### 4. 空链仍编译成函数，不再返回 undefined

`buildBeforeToolCallChain` 在无强制项时返回空链，`compile()` 产出"永远 allow"的函数。这与 P1a 后 SessionRuntime 路径的既有形态一致（那边本就无条件 compile），Agent 侧对"hook 返回 undefined"与"无 hook"等价；端到端测试对未强制 source 断言 allow，钉死这点。

## 等价性如何证明

`tool_hook_chains_test.ts`（8 例）：

- 内核节点恒在 adapter 之前（block 后 adapter 不执行，记录调用顺序）；
- manager 链 ids 与顺序 = `[session, manager]`，且对高危/普通 bash 的返回与 `composeBeforeToolCall(beforeToolCallForPolicy(session), beforeToolCallForPolicy(manager))` 深相等；
- 单强制策略形态与直接 `beforeToolCallForPolicy` 逐位相同；
- fence 链必含 `kernel:ownership-fence` 且为首节点；manager-less runtime 不 fence、adapter 仍跑；
- **跨入口契约**：两个入口的链来自同一 builder，内核 id/首节点一致；
- **端到端**：`createAgentManager` + mock provider 造出真 AgentManager，`runtimeConfigOfManagedAgent` 取回 loop config，断言 wechat 强制 source 下高危 bash 被 block、tui source 下放行（这条同时覆盖 per-session 解析路径，因为 factory 会用真 session manager 调 `beforeToolCallForSession`）。

## 验证

- `npm run check` ✓；`npm run lint` 对本批文件零告警；`fmt:check` ✓。
- 焦点套件 39/39：`tool_hook_chains_test`(8) + `hook_chain_test`(9) + `session_runtime_test` + `tool_fence_test` + `tool_policy_test` + `agent_manager_test`(21)。
- 回归面：`npm test` 2508/2508；`npm run test:architecture` 29/29。

## 待续（P1c/d 入口）

- **P1c**：canonical `CoreRuntimeEvent` 只读订阅面（观察事件永久开，拦截钩子白名单开）。
- **P1d**：`src/browser`、`RegistryPolicy.mutators` 使用点接入 `HookScope`/PluginHost（mutators 标 removal condition）；`src/architecture` 增插件边界静态规则；factory 的 `composeBeforeToolCall`/`beforeToolCallForSession` 双字段形态可在彼时收敛。
