# P2b/c — 发现源、settings 声明与 Runtime 接线

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.4（发现/装载/声明叠加）、§6.2（钩子链多播）、§10.1 状态表 P2
- 涉及模块：新增 `src/agentruntime/plugin/discovery.ts`（+测试）、`src/agentruntime/plugin/plugin_wiring_test.ts`；`src/config/settings.ts`（`plugins` 段）；`src/agentruntime/tool_hook_chains.ts`（三个 builder 接受贡献节点）；`src/agentruntime/session_runtime.ts`、`src/agentruntime/agent_manager.ts`（接线）；`src/agentruntime/plugin/plugin_host.ts`/`plugin_scope.ts`（observer 挂载）
- 状态：done（发现 + 接线 + CLI + 三入口契约测试完成；§12.3 发现三与 `mutators` 删除条件于 W4 收口，见 `w4-shell-and-management.md`）

## 目标与边界

P2a 交付了"装载一扇门"；本切片让这扇门接到真实世界上：插件从哪来（global/project/settings 三层 + 叠加次序），以及贡献如何流进 Runtime（工具进 registry、hook 节点进链、观察者进 run hub）。仍不做：`opensac plugin install/list/remove` CLI（因此 trust 只能手写 `allow.json`）、TUI/CLI/ACP 三入口同源契约测试。

## 关键决策

### 1. 叠加次序 = builtin → global → project → declared，后者只改"启用状态"

`discoverPlugins` 先扫 project 再扫 global（后扫的 global 不覆盖先扫的 project，同 id 记为 issue 并保留高优先级那份），最后应用 settings 声明：`enabled:false` 删除已发现的同名插件并阻止后续声明重新启用；带 `path` 的声明可指向两目录之外的包；id 与 manifest 不一致 → issue。目录里出现坏包（JSON 坏、manifest 非法）→ 记 issue 跳过，**不**影响兄弟插件，更不阻断宿主启动。

### 2. `settings.json` `plugins` 是数组字段，复用了既有解析机械

`Settings.plugins?: PluginSettingsEntry[]`（`{id, path?, enabled?, api?}`）。解析侧新增 `SETTINGS_ARRAY_KEYS` + `parseArrayInto`：只认白名单键、缺 `id` 的条目丢弃、非对象条目丢弃；序列ization 侧仅在非空时写出。既有字段语义一律未动（兼容面纪律）。

### 3. 贡献节点进链：三个 builder 各加一个可选 `contributed` 参数

`buildBeforeToolCallChain` / `buildManagerBeforeToolCallChain` / `buildBeforeToolExecuteChain` 统一经 `withContributed()` 在 **CONTRIBUTED_RANK** 追加（adapter hook 之后、插件节点按加载序）。内核节点仍由 rank 保证在前——"插件只能加严"是 builder 的性质，不是适配器的自觉。

### 4. 两条 Agent 构造路径都接，且都经由既有窄视图

- `SessionRuntime`：新增 `pluginHost` 字段与 `BuildOptions.pluginHost`（适配器发现并装载一次后交进来）；`doBuildAgent` 把 `pluginHost.hookNodes(point)` 传给两个 builder；Runtime 自建的 registry 用 `installRegistryContributions(registry, pluginHost.toolContributions())` 装插件工具；`pluginHookNodes(point)` 与 `attachPluginObservers(hub)` 供外部路径使用。
- `createAgentManager`（ACP/Core 路径）：`AgentManagerRuntime` 增加**可选**方法 `pluginHookNodes(point)`，SessionRuntime 结构满足它；manager 链与 fence 链都把该列表作为 `contributed` 传入。可选而不是必需，是为了不给测试桩与其它 Runtime 视图增加实现负担。

### 5. 观察者挂载点：run 的 hub

`PluginHost.attachObservers(hub)` → 各活动插件的 `PluginScope.attachEvents(hub)`，把已记录的 observer 订阅到该 hub 并用真实 detach 句柄替换占位句柄。因此 release 插件 = 从该 hub 上精确摘除它的 observer（测试直接验证"release 后不再收到事件"）。SessionRuntime 暴露 `attachPluginObservers(hub)`，适配器在 run 开始时调用。

## 契约如何证明

- `discovery_test.ts`（10 例，隔离 OPENSAC_DIR）：project 目录发现与 entry 解析；project 覆盖 global 同 id（被覆盖者记 issue 而非静默加载）；声明禁用已发现插件；声明指向目录外包；声明 id 与 manifest 不符 → issue；声明无 path 无包 → issue；坏包跳过且不拖累健康插件；无 manifest 目录不是插件；目录布局；settings `plugins` 往返解析（含脏条目丢弃与二次解析不合并）。
- `plugin_wiring_test.ts`（5 例，fixture 真实 import）：插件工具经贡献门装上 registry 并能执行（走 `ExternalToolAdapter` 桥）、release 后恰好摘除；插件 hook 节点在 builder 输出的链里位于内核策略之后且高危 bash 仍被 block；**AgentManager 路径**（`createAgentManager` + 真 session manager）装上含插件节点的链，强制 source 下高危 bash 被 block、安全调用放行；插件 observer 收到 run 的 canonical 事件且 release 后停止；无强制 source 时插件节点是链上唯一节点。
- 既有守卫与契约测试全绿（`tool_hook_chains_test`、`session_runtime_test`、`architecture_guard_test`）。

## 验证

- `npm run check` ✓；`lint` 零新增告警；`fmt:check` ✓。
- 焦点套件：plugin 全部 31/31（host 10 + trust 4 + discovery 10 + wiring 5 + sdk 2）。
- 回归面：`npm test` 2562 项中仅 `src/core` 的**既有 flaky** 偶发失败——已用干净树连跑两次复现同类失败（每次是不同的 Core 子进程时序用例），与本次改动无关；`npm run test:architecture` 32/32。

## P2 收尾：`opensac plugin` CLI

`src/cli/plugin.ts` + `command.ts` 的 `createPluginCommand()`，三个子命令都走项目自有的 `command_parser.ts`（positional 经 action 参数传入，与 root prompt 同形）：

- `install <package-dir>`：读 manifest → 递归复制到 `<configDir>/plugins/<id>/` → `trustPlugin(id, "global", source)`。**trust 的唯一写者**；发现逻辑永不隐式授权。npm spec 明确拒绝并提示（v1 只支持本地目录，避免为一个尚未验证的分发通道引入 `npm pack` + 解包 + Windows 路径依赖）。
- `list [--json]`：只做发现 + trust 投影，**不 import 任何插件**——列表必须是安全的，即使盘上有坏包或恶意包。
- `remove <id>`：只删 `<configDir>/plugins/<id>`（拒绝含 `/`、`..` 的 id，项目/声明目录属于用户目录树，绝不代删）+ 撤销信任。

冒烟测试（真实 `opensac plugin install/list/remove`，隔离 OPENSAC_DIR）暴露并修掉一个真 bug：**插件目录里的 `allow.json` 被当插件包扫描**（ENOTDIR issue）。修复：`collectDirectory` 只处理目录项，并补测试钉死。同时注意到该冒烟首轮因 env 传递问题写到了开发者真实配置目录，已清理干净——测试侧全部走 `withIsolatedConfig`，此类残留不应再发生。

## P2 收尾：三入口契约（共享 bootstrap）

`src/agentruntime/plugin/bootstrap.ts` 的 `loadPluginsForHost({workDir, settings})` 是**唯一的发现→装载入口**：两个 runtime owner 各调一次并把 host 交进去——

- Core host（`src/core/runtime_host.ts#ensurePluginHost`，TUI 与 CLI print 的共享宿主）：host 经 `BuildOptions.pluginHost` 进 `Builder.build`；
- ACP bridge（`src/acp/server.ts#loadPlugins`，在 `initialize` 时调一次）：host 经 `AttachedResources.pluginHost` 进 `attachSessionResources`，工具贡献装到 ACP 自建的 registry 上；
- `attachSessionResources` 也接受 `pluginHost` 并把工具贡献装上适配器提供的 registry，runtime 保留 host 供后续 agent 的 hook 节点与 observer 使用。

发现/装载问题在两侧都是**诊断**：Core 侧静默记录，ACP 侧收进 `pluginIssues`（不新增 ACP wire 扩展——那需要单独的能力门控评审）。

`three_entry_test.ts`（4 例）：同一 fixture 插件（装在 project 插件目录）经两条 owner 路径产生的三种可观测效果完全一致（工具在 registry、hook 节点 id、observer 收到的 canonical 事件）；共享 bootstrap 二次装载得到同一批贡献（host 重启/第二会话可复用同一扇门）；未信任插件在三个观测面上全空且记为 issue；register 抛错的插件被跳过并记录，门本身仍可用。

## 待续（P2 收尾）

- §6.5 钩子超时（需 worker 隔离，远期）；npm 分发通道（`npm pack` + 解包 + Windows 路径）在试点插件验证后再开。

已于 W4 收口：三入口同源契约测试（`three_entry_test.ts`，见上）；§12.3 发现三的双身份/client-id 显式化（浏览器路径 + 真 Core 断言，见 `w4-shell-and-management.md` 第 6 节）；`RegistryPolicy.mutators` 桥按 removal condition 删除。
