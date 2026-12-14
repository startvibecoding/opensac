# plugin-hook-guards — 插件钩子的 host 侧不变式（§6.5）

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.5（权限与信任）、§11 风险 1（进程内故障半径）
- 涉及模块：新增 `src/agentruntime/plugin/guard.ts`（+测试）；`src/agentruntime/plugin/{adapters,plugin_scope,plugin_host,bootstrap}.ts`；`src/config/settings.ts`（`pluginPolicy` 段）
- 状态：done（崩溃隔离仍是远期，见下）

## 背景

§6.5 写着"强制不变式（host 侧检查，不信任插件自律）"：钩子超时（默认 5s，可配置）与返回体积上限。P2 落地时只做了两条——贡献 id 命名空间隔离、工具不得与已注册工具同名——钩子本身是裸转译：插件抛错会被 `pluginHookNode` 的 try/c 吞掉，但**畸形返回值会穿透到 Agent 的钩子调用里把工具执行搞失败**，而 `projectToolCallContext` 直接把 Agent 的 `args` 对象引用递给插件（插件改一下就把 Agent 的入参改了）。

## 关键决策

### 1. 守卫包在"节点进链之前"，不新增贡献者

`guardPluginHookNode(pluginId, node, policy)` 产出的节点 id 与 rank 与原转译完全一致，所以内核秩与可逆性不受影响：守卫是行为包装，不是第二个贡献者。`PluginScope.contributeHook` 是唯一装配点，`PluginHost` 持 policy，`loadPluginsForHost` 从 settings 解析一次——三个入口（Core/ACP/测试）因此强制同一套。

### 2. 三条可判定的不变式 + 一条只能检测的

- **上下文体积**：序列化后超过 `hookContextMaxChars`（默认 64K 字符）就**根本不调用插件**——一个 10MB 的工具入参不该变成插件的作业集。
- **返回体积**：超过 `hookResultMaxChars`（默认 8K）丢弃并记录；`PLUGIN_REASON_MAX_CHARS` 仍在最细一层兜底。
- **投影不可变**：`args` 是冻结浅拷贝。插件写它会抛（ESM strict），被守卫接住记为 fault——把一次 silent mutation 变成可见故障，Agent 的入参不受影响。
- **执行预算**：`hookTimeoutMs`（默认 5s）是**测量后**判定：超预算、返回 thenable、抛错、返回畸形决策，全部记 fault 并把该节点**隔离**（本 host 生命周期内不再运行），而不是只 no-op 一次。

### 3. 为什么"超时"只能是检测 + 禁言

工具钩子在 Agent 侧是**同步**函数：链是 `(ctx) => Res | undefined`，`invoke`/`compile` 都不能 await。同步死循环在进程内无法被打断，真正的超时/崩溃隔离需要 worker 或 subprocess（§11 风险 1，成本是每钩子一次 IPC）。因此本次落地的是：异步钩子直接判违约（契约是同步的，等它回来时决策早已做出）、超预算节点禁言、故障只记录不终止 Run。剩下的那半句（不可中断的同步死循环）明确留远期，不假装已解决。

### 4. settings 表达，且可单独关闭

`settings.json` 新增 `pluginPolicy: { hookTimeoutMs, hookResultMaxChars, hookContextMaxChars }`；负值显式关闭该项，0/未设置/NaN 回落产品默认。与 `decision.timeoutMs` 同一套读法（`resolvePluginGuardPolicy`），不引入第二种配置形状。

## 契约如何证明

- `src/agentruntime/plugin/guard_test.ts`（12 例）：默认值即文档值；settings 可分别收紧/关闭；正常节点仍能 block 且 reason 不变；投影冻结后写入抛错且 Agent 入参不变；抛错/畸形决策/oversized context/oversized result 都是记录过的 no-op；`block:true` 缺 reason 被钳成 `""` 而不是丢弃；异步钩子与超预算节点被隔离（第二次不再调用）；真 fixture 插件经 `PluginHost` 装载后每次调用都是 no-op 且插件自己的计数器确实在涨（证明是隔离不是打桩）。
- 回归：`src/agentruntime/plugin/*` 46/46；`src/agentruntime`、`src/acp`、`src/cli`、`src/core`、`src/tui` 全绿；`npm run test:architecture` 通过（守卫没有放松任何既有规则）。

## 待续

- 不可信插件的 worker/subprocess 隔离（§11 风险 1）：本次只做到"检测 + 禁言"。
- §6.5 的"同名工具需显式 `override` 声明且被确认"未实现：现状是**一律拒绝**（保守侧），`override` 通道要等第一个真实需求再开，不预先造一个没人走的门。
