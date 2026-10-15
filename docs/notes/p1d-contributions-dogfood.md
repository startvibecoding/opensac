# P1d — 内置 dogfood：命名贡献门 + 守卫新规则

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.7（守卫与测试演进）、§7（内置组件"插件化"边界）、§10.1 状态表 P1d
- 涉及模块：新增 `src/tools/contribution.ts`、`src/acp/tool_contributions.ts`（+两份测试）；`src/agentruntime/registry.ts`、`src/agentruntime/session_runtime.ts`、`src/browser/tool.ts`/`mod.ts`、`src/acp/server.ts`（使用点迁移）；`src/architecture/guard.ts` + `architecture_guard_test.ts`（守卫规则）
- 状态：done（PluginHost/loader 属 P2；`refreshSessionExpertTools` 转换与 hub 首个消费者列为后续）

## 目标与边界

让内置功能与未来的第三方插件**走同一扇门**：dogfood 判据是"内置功能的接入代码与第三方插件接入代码除装载来源外无可观察差异"（§7）。本切片把两处内置接入从"各自硬编码/匿名回调"改成命名、可逆的 `RegistryContribution`，并给这条门加上静态守卫。不搬目录、不改公共行为、不引入 PluginHost（P2）。

## 关键决策

### 1. `RegistryContribution` 放在 `src/tools/`，不放 `src/agentruntime/`

贡献是"对 Registry 的一次命名注册 + 其精确逆操作"，Registry 的 owner 是 `src/tools/tool.ts`。类型放这里，`src/browser` 声明贡献时不必反向依赖 `src/agentruntime`（否则 browser → agentruntime，而 agentruntime/registry.ts → browser，环）。Runtime 侧从 `agentruntime/registry.ts` 再导出，适配器与未来 PluginHost 仍只有一个导入面。

### 2. 贡献自带逆操作，而不是让 scope 记录工具名

`register(registry)` / `release(registry)` 成对出现，scope 只负责顺序、id 唯一性与逆序撤销。试过"register 返回注册的工具名、由 scope 机械 remove"：对 browser 这种"注册即 createTool(registry)"的形态反而要手写一份名字清单，重复且易漂移（改名时两处不一致）。成对方法的逆操作就在注册代码旁边，review 时一眼可验；scope 的"只摘自己的"由 contribution 各自保证 + 测试钉死。

### 3. 三个 seam 用同一套撤销语义

`HookScope`（P1a）、`EventSubscriptionScope`（P1c）、`RegistryContributionScope`（本片）：都是"一个贡献者一个 scope、release 逆序、幂等、release 后注册抛错、重复 id 拒绝"。P2 的 PluginScope 才能直接组合三者而不引入第四套语义。

### 4. `mutators` 降级为有 removal condition 的桥，并由守卫堵新调用者

`RegistryPolicy.mutators` 保留（`session_runtime_test` 仍在验证它），但在 `registry.ts` 的文档里写明：无身份、无逆操作、无顺序保证；removal condition = "最后一个内部调用者迁完且无 allowlist 使用者时删除"。`src/architecture` 新增规则：生产代码（`src/agentruntime` 之外）出现 `mutators:` 即违规。迁移后 ACP 是唯一生产调用者，已改为 `acpToolContributions()`，桥在生产侧归零。

### 5. ACP 的匿名 mutator 拆成四个命名贡献

`acp:question-tool`、`acp:subagent-tools`、`acp:delegate-tool`、`acp:workflow-tools`，抽成纯函数 `acpToolContributions(opts)`（可测，不依赖 `AcpServer` 实例状态之外的任何东西），install 顺序与旧 mutator 逐项一致（question 恒装，manager 绑定组按历史顺序）。`installACPToolContributions` 返回 scope，供将来需要撤销的调用方使用。

### 6. browser 工具从硬编码分支变成内置贡献

`buildRegistry` 里 `if (policy.browser) registerBrowserTool(...)` 改为安装 `BROWSER_TOOL_CONTRIBUTION`（id `builtin:browser`）；`SessionRuntime.synchronizeCoreToolsLocked` 的 capability 开关改用该贡献的 register/release。Runtime 仍然决定 capability 开不开，贡献只负责怎么装/怎么卸。

**没有**把 Runtime 自有的注册（`ImageGenerationTool`、`SkillRefTool`、`publish_artifact`、`extend_budget`）也改成贡献：它们是 Runtime 作为 owner 在自己的装配路径里注册的，不是适配器门；§7 点名的是 browser 与 mutators 两处。过早把它们也门面化会扩大本切片的风险面而不增加约束。

## 契约如何证明

- `src/tools/contribution_test.ts`（5 例）：order 然后声明序；`orderedContributions` 不改调用方数组；重复 id 拒绝；release 逆序且只摘自己的（外来工具存活）、幂等、release 后注册抛错；空列表容忍。
- `src/acp/tool_contributions_test.ts`（4 例）：manager-less 只有 question；四组顺序与历史一致；install→release 恰好摘除 ACP 工具；外来工具在 release 后存活。
- `src/agentruntime/session_runtime_test.ts`：`buildRegistryAppliesAdapterPolicy` 改走 contributions（并保留一条桥仍在跑的断言）；新增 browser 贡献用例——capability 开时装上、关时不装、贡献的 release 恰好摘除 browser 工具。
- 守卫用例：合成 `src/acp/new_adapter.ts` 用 `mutators:` 被拒（消息指向命名贡献）。

## 验证

- `npm run check` ✓；`lint` 对本批文件零告警；`fmt:check` ✓。
- 焦点套件：`contribution_test`(5) + `tool_contributions_test`(4) + `architecture_guard_test`(24) + `src/acp/*_test`(171) 全绿。
- 回归面：`npm test` 2530/2530（连跑三次；其中一次 `src/core/integration_test.ts` 的"locked/registered/authenticated client path"偶发失败，单独跑与重跑均通过，判定为既有 flaky，与本次改动无关——该用例断言的是 Core discovery 注册行，未触及工具注册路径）。
- `npm run test:architecture` 30/30。

## 待续

- **P2**：`src/agentruntime/plugin/`（PluginHost/loader/manifest）、`sdk/plugin/` 公开面、`opensac plugin` CLI；贡献门与 HookScope/EventSubscriptionScope 由 PluginScope 统一组合。
- **P1d 剩余**：`AcpServer.refreshSessionExpertTools` 仍在直接 `registerSubAgentTools`/裸 `remove`，可改为按 session 持有一个 `RegistryContributionScope`（team manager 更换时 release 再装）；观察总线的第一个真实消费者（渲染/统计）与 TUI/CLI/ACP 三入口同源契约测试。
- factory 的 `composeBeforeToolCall`/`beforeToolCallForSession` 双字段形态收敛（P1b 遗留）。
