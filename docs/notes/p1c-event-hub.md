# P1c — canonical 观察事件多播（RuntimeEventHub）

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.2（事件即扩展点）、§11（故障半径）、§10.1 状态表 P1c
- 涉及模块：新增 `src/agentruntime/event_hub.ts`、`src/agentruntime/event_hub_test.ts`；`src/agentruntime/execution.ts`（唯一发布点）、`src/agentruntime/mod.ts`（公开面）、`src/architecture/guard.ts` + `architecture_guard_test.ts`（守卫规则）
- 状态：done（P1d 待续；消费者随 P1d/P2 落地）

## 目标与边界

把 canonical 事件词汇变成**可订阅**的：渲染、统计、审计、（未来的）插件都能收到同一条 canonical 事件流，而不必每个适配器各接一份。只做"谁能看"，绝不做"谁能决定"——拦截仍在 `hook_chain.ts` 的有序链上。本切片不改变任何适配器行为，也不引入仓外可见行为。

## 关键决策

### 1. 发布点选 `ExecutionRuntime.observeAgentEvent`，而不是适配器的迭代处

`observeAgentEvent` 是 Runtime 消费 Agent 事件流的唯一入口（4 个生产调用点：`acp/server.ts`、`core/runtime_host.ts`、`knowledgebase.ts`×2 都先经它）。在这里发布，"一个 owner、一个顺序"由构造保证；若改在适配器各自 `for await` 处发布，就要改四处且顺序随适配器而变。代价：观察者看到的事件比 Runtime 的 facts 归一化早一步——对只读观察者无影响。

### 2. hub 归 ExecutionRuntime 所有，字段级常驻，不做注入开关

`readonly observerHub = new RuntimeEventHub()`。理由与 P1a 的 `HookScope` 同理：seam 必须常驻才能被证明存在；若允许"未装 hub 的 Runtime"，就得在每个构造点补装配（`acp/server.ts`、`runtime_host.ts`、`cron`、`knowledgebase`、`session_run`），漏一处就静默丢事件。空订阅者时 `publish` 首行即返回，零分配、零冻结，未观测的 run 与加 bus 之前逐位相同（测试 `unobserved publish does not touch the canonical event` 钉死）。

### 3. 只读用"浅冻结克隆"表达，不用口头约定

有订阅者时每次 publish 只做一次 `Object.freeze({...event})`：观察者拿到的是副本，写它会抛（ESM 严格模式），canonical 事件本身不受影响。浅冻结是明确的成本取舍——嵌套 payload 共享引用，靠契约视为不可变；深冻结在热路径上的成本本切片不引入。文档里写清了这一点，没有把"不可改写"说成比实现更强的承诺。

### 4. 故障隔离按 §11 落在 hub 内部

监听器抛错 → 记入可选 error handler → 继续交付后续监听器；`observeAgentEvent` 的返回值与 Runtime 状态不受影响。交付前先快照监听器数组：发布过程中订阅/退订不改变本次交付的接收者集合（否则"统计审计恰好每条一次"无法保证）。

### 5. `EventSubscriptionScope` 复刻 HookScope 的可逆语义

一个贡献者（今天是有组织的适配器构建，明天是插件）持一个 scope，`release()` 逆序摘除且仅摘除自己的注册；release 幂等，release 后 contribute 抛错。两个 seam 用同一套撤销语义，P2 的 PluginScope 才能直接组合两者。

### 6. 守卫：adapter 不得自建 bus

`src/architecture/guard.ts` 新增 `NEW_EVENT_HUB` 规则：`src/agentruntime` 之外的生产代码出现 `new RuntimeEventHub(` 即违规（"observation bus is Runtime-owned, subscribe to the run's hub"）。这守的是"一个事件语义模型"：第二个 bus 就是第二个事件生产者。测试用 `src/acp/new_adapter.ts` 的合成文件钉死该规则。

## 等价性/契约如何证明

`event_hub_test.ts` 10 例：多播顺序与恰好一次；无订阅者时事件不被冻结（行为零变化）；观察者拿到的是冻结副本且 canonical 事件不变；抛错观察者被隔离且后续观察者仍收全；发布中订阅不改变本次交付；重复注册被拒、退订幂等；scope 只摘自己的且逆序；`ExecutionRuntime.observeAgentEvent` 发布的正是它观察的那条流（含终态事件）；抛错观察者下 Runtime 仍返回原 observation。

跨入口对齐：本切片对适配器零改动，对齐关系由"唯一发布点 = 唯一观察点"保证——四个生产调用点喂给 `observeAgentEvent` 的序列，就是任何订阅者看到的序列。P1d 接入真实消费者时，按既有跨入口契约测试模式（TUI/CLI/ACP 三入口同源）补渲染帧一致性用例。

## 验证

- `npm run check` ✓；`lint` 对本批文件零告警；`fmt:check` ✓。
- 焦点套件 68/68：`event_hub_test`(10) + `execution_test` + `hook_chain_test` + `tool_hook_chains_test` + `architecture_guard_test`(23)。
- 回归面：`npm test` 2519/2519；`npm run test:architecture` 29/29。

## 待续（P1d 入口）

- **P1d**：`src/browser`、`RegistryPolicy.mutators` 使用点接入（mutators 标 removal condition）；观察总线的第一个真实消费者（渲染/统计）与 TUI/CLI/ACP 三入口同源契约测试；factory 的 `composeBeforeToolCall`/`beforeToolCallForSession` 双字段形态收敛。
