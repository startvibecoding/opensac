# P1a — 工具钩子链与可逆注册（hook_chain）

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.2（事件即扩展点）、§6.3（注册是可逆副作用）、§10.1 状态表 P1a
- 涉及模块：`src/agentruntime/hook_chain.ts`、`src/agentruntime/session_runtime.ts`（buildAgent 装配点）、`src/agent/factory.ts` / `src/agentruntime/tool_policy.ts` / `tool_fence.ts`（被复用方，未改语义）
- 状态：done（地基切片；P1b/c/d 待续）

## 目标与边界

P1 要把散落在 Runtime 里的"隐形插件"（source policy、ownership fence、adapter 钩子）站到一条**有序、可撤销**的链上，为后续第三方贡献铺门。本切片只交付**机制**，不改变任何现有行为：迁移前后 buildAgent 产出的 hook 函数对同一输入的返回必须逐位相同。明确不做：EventHub 观察事件多播（P1c）、`src/browser` dogfood 接入（P1d）、仓外装载（P2）。

## 关键决策

### 1. 用「有序秩 + 不可变快照」而非「可变数组就地改」

`HookChain<Ctx,Res>` 是冻结的排序数组，`with()/without()` 返回新链。理由：Agent Core 把 hook 当纯函数持有，就地突变会让"Run 固定启动时插件快照"（提案 §6.3）无从保证。编译期 `compile()` 把当前快照闭包捕获成单个 `(ctx)=>Res|undefined`，运行期零分配，成本剖面与旧的二元 compose 一致。

排序键三级：`rank` 升 → `order` 升 → 插入序号 `seq` 升。`KERNEL_RANK=0`、`CONTRIBUTED_RANK=1000` 两个常量就是"内核节点恒在贡献节点之前"的全部机制——不依赖注册顺序，插反了也会被 rank 重排回正确位置（测试 `kernel rank always runs before contributed rank regardless of insert order` 钉死这点）。

### 2. 短路语义与原 compose 严格对齐

原 `composeBeforeToolCall/composeBeforeToolExecute` 是"首个 block 胜出，否则取右侧结果"。`invoke/compile` 复刻为：遍历节点，遇 `isBlocking(result)` 立即返回；否则记住最后一个非 undefined 值。`isBlocking` 作为参数显式传入而非写死 `res.block`，是为了让本模块不 import Agent 类型（保持 generic，避免 agentruntime→agent 的新耦合方向）。

### 3. 可逆性放在 Scope，而不是每个节点自带 dispose

`HookScope` 追踪某贡献者登记的全部 `{name,id}`；`release()` 按**逆插入序**从各槽位 `without(id)`。内核节点经 `installKernel()` 装在 tracked 集之外，因此天然穿越每一次 release——这就是"fence 不可被插件摘除"的**机制表达**，而非口头约定。release 幂等；released 后再 contribute 抛错（防止悬挂注册）。

这个切分让 P2 的 PluginScope 可以直接组合：一个外部插件 = 一个 HookScope + 它的贡献 id 命名空间，卸载即 release，无需触碰内核链。

### 4. 类型擦除只发生在一处边界

异构链存成 `Map<string, ChainSlot>`，slot 类型为 `HookChain<never, unknown>`：`Ctx` 定在逆变位的 `never` 使任意真实 context 都能流入，`Res` 留 `unknown` 因为 block 谓词是显式传入的。精确类型由 `HookChainView<Ctx,Res>` 在每个槽位边缘恢复。中途试过 `Record<string, HookChain<never,never>>` 和方法级 eslint-disable，都因逆变赋值失败或 lint 噪声被否掉；最终形态无 `any`、无 disable 指令残留。Node strip-only 模式不支持 TS parameter property，故 `HookChainView` 构造函数改为显式字段赋值。

### 5. kernel 节点复用现成函数，不复制求值逻辑

`buildBeforeToolCallChain` 的内核节点直接包装 `beforeToolCallForPolicy(policy, undefined)` 的产物（它已在无强制项时返回 null），而不是把 `evaluateToolCall` 内联第二遍。曾写过内联版本，违反"一个 owner"当场回退。policy/fence 的逻辑归属不变，chain 只负责编排它们的调用次序。

## 等价性如何证明（方法可复用）

`hook_chain_test.ts` 的两组 parity 用例对四种入参形态 `(undefined,undefined)/(first,second)` 逐一断言 `chained === composed`（引用相等，不只是深比较）。要点：旧 compose 收的是 **hook 函数**而非结果值，所以先用 `hookFor(result)` 把固定结果包成函数再喂给两侧——这是初版测试踩的坑（直接把 `{block:true}` 当 hook 传进去，得到 object 而非 function）。这套"包一层再对比"的手法对任何"用链替换两两组合"的重构都适用。

## 验证

- `npm run check` ✓；lint 对本二文件清零（`knowledge_indexer.ts` 的既有告警非本次改动，未动）。
- 焦点套件 30/30：`hook_chain_test`(9) + `session_runtime_test`+`tool_fence_test`+`tool_policy_test`(21)。
- 回归面：`src/agent/*_test.ts` 240、`npm run test:architecture` 29 全绿。
- 行为零变化由 parity 测试 + 上述既有用例共同兜底。

## 待续（P1b/c/d 入口）

- **P1b**：`agent_manager.ts:153/170/185` 仍用旧 compose 拼装，迁到同一 chain，令 SessionRuntime 与 AgentManager 两个构造入口共用一条门（消除"两条装配路径"）。
- **P1c**：canonical `CoreRuntimeEvent` 只读订阅面（观察事件永久开，拦截钩子白名单开）。
- **P1d**：`src/browser`、`RegistryPolicy.mutators` 使用点接入 PluginHost（mutators 标 removal condition）；`src/architecture` 增插件边界静态规则。
