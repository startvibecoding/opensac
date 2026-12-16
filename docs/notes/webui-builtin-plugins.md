# WebUI 内置插件（`builtin:webui-*`）

- 日期：2026-12-17
- 关联：`docs/extension-points-map.md` #24 / #26；`docs/proposal/everything-is-a-plugin-proposal.md` §12（WebUI 是 Core 投影）
- 涉及模块：`webui/src/plugins/**`、`webui/src/dsh-plugin-runtime.ts`、`webui/src/index.tsx`、`webui/src/shell/plugins_section.tsx`、`webui/src/conversation-hub.ts`、`webui/src/session-store.ts`、`webui/src/shell/sidebar.tsx`、`webui/src/shell/conversation.tsx`、`webui/src/app.css`、`src/core/runtime*.ts`、`src/cli/core.ts`
- 状态：done

## 背景

MothX WebUI 把 Cron、Experts、Skills/SkillHub、Knowledge、Stats 以及设置里的 Providers/MCP/Env/Memory 做成独立页面/标签；OpenSAC Core 已经有对应的 `manage.*` 管理面，但 WebUI 只有对话、设置（General/Models/Plugins）与会话侧栏。需求是把这些功能按 MothX 的划分拆成一个个 WebUI 插件，并以内置插件（编译进 WebUI bundle、默认可信）的形式接入 OpenSAC。

## 决策

### 1. 内置 WebUI 插件复用同一个 Cordis slot 运行时

- `webui/src/plugins/types.ts` 定义编译期描述符 `BuiltinWebuiPlugin`：`id`（`builtin:webui-<feature>`）、`name`、`description`、`panels`（`sidebar.panellist` + `main`）、`settingsSections`（`settings.section` + 可选 `settings.section.icon`）。
- `webui/src/plugins/define.tsx` 把描述符转成标准 Cordis `{ name, inject: ["slots", "opensacCore"], apply }`，挂载为 `DshPluginRuntime` 里的独立 Fiber；贡献只经 `slots` 服务以可逆 effect 登记，生命周期与第三方 `dsh.client` 包完全一致，不引入第二套生命周期/注册表。
- `DshPluginRuntime` 新增 `builtins`/`hostState`/`selectSession` 选项及 `setHostContext()`：加载时先挂内置插件再加载受信任包插件；即使 `manage.plugins.list` 不可用，内置插件仍能挂载。状态投影补 `source: "builtin" | "package"` 与 `description`，WebUI 插件面板新增 “Built-in WebUI plugins” 分组。
- 内置插件不写入 Core 的 `builtinPlugins()` 表：它们是 WebUI 编译产物，不是 Runtime 能力；Core 仍只拥有 canonical 事实，WebUI 只是投影。

### 2. 一个插件服务 `opensacCore`

`DshPluginRuntime` 通过 `root.provide("opensacCore", ...)` 向内置插件注入窄服务：`call(method, params)` 复用 `CoreClient.call`，`getState()/subscribe()` 投影当前 active session 与 workspace，`selectSession(id)` 交给 shell 的选定回调（用于专家切换 fork 后选中子会话）。模型/数据库/会话生命周期仍全部经 Core JSON-RPC，插件不直读任何本地状态。

### 3. 拆分出的内置插件（MothX 功能对照）

主面板（侧栏 `sidebar.panellist` + 中央 `main`）：
- `builtin:webui-stats`（`plugins/stats.tsx`）— `manage.stats.summary|timeseries`，区间切换、统计卡与 token 趋势。
- `builtin:webui-cron`（`plugins/cron.tsx`）— `manage.cron.list|create|update|remove|run`，创建/启停/立即运行/删除/查看错误。
- `builtin:webui-experts`（`plugins/experts.tsx`）— `expert.list|show|state|set` 与 `session.fork`：绑定、解绑、切换（非空绑定切换走 Core fork），展示团队成员。
- `builtin:webui-skills`（`plugins/skills.tsx`）— `manage.skills.list|set`，按工作区列出并启用/禁用 skill。
- `builtin:webui-knowledge`（`plugins/knowledge.tsx`）— `manage.knowledge-bases.list|create|update|delete|scan|query|mcp.apply`，目录选择经 `manage.workspace.pick`，展示快照统计与有界证据查询。
- `builtin:webui-skillhub`（`plugins/skillhub.tsx`）— `manage.skillhub.markets|targets|installed|search|install|activate|uninstall` 与 `session.skill.set`；同时贡献 `settings.section` 编辑默认市场/作用域/official handles（`manage.skillhub.get|patch`）。

设置分区（`settings.section`）：
- `builtin:webui-providers`（`plugins/providers.tsx`）— `manage.providers.list|save|delete|test`；API 类型从 `model.catalog` 投影，key 只写不读。
- `builtin:webui-mcp`（`plugins/mcp.tsx`）— `manage.mcp.list|set`，global/project 范围（project 需 active session）；已有 headers/env 只展示名称，显式“Replace headers/env”才会整体替换。
- `builtin:webui-env`（`plugins/env.tsx`）— `manage.env.get|patch`，值不回显，稀疏 set/unset。
- `builtin:webui-memory`（`plugins/memory.tsx`）— `manage.memory.get|put`，按 workspace 编辑全局 memory 文档。

未移植的 MothX WebUI 部分：serve 配置/日志/渠道管理（OpenSAC 已移除 serve/channels/API 入口，不在本仓库恢复），以及消息轨迹等 OpenSAC 没有对应 Core 投影的视图。

### 4. 样式边界

插件样式集中在 `webui/src/app.css` 的 `.plugin-*` 段，只使用 vendored `--osaw-*` tokens，不修改 `webui/vendored/`，不新增主题/状态 store；插件组件自身只持有表单草稿与加载状态。

## 边界

- 插件不 import `src/`，所有数据经 Core JSON-RPC；不直接读 `settings.json`/SQLite。
- 每个插件是独立描述符与独立模块，但共用 `kit.tsx` 的加载/展示原语与 `define.tsx` 的注册器；无第二套 slot registry。
- 绑定/切换专家遵守 Core 的 fork 语义；插件只发 `session.fork` 并在成功后调用 `selectSession`。
- 第三方 `dsh.client` 包仍按原有 trust 门加载；内置 WebUI 插件是编译期可信，但运行时可作为 WebUI 显示偏好关闭/开启。
- 插件启停不新增第二套生命周期：内置 WebUI 插件在 `DshPluginRuntime` 中按 id 持有 Cordis fiber，关闭时 dispose fiber 使其 slot 可逆移除、开启时重新 `root.plugin(...)` 挂载；选择只存浏览器 `localStorage`（`opensac.webui.disabled-builtins`）并在 `statuses()` 中投影为 `skipped`。`statuses()`/`slotEntries()` 的 `useSyncExternalStore` 快照必须缓存，否则 React 会触发无限渲染（实测 Plugins 页空白即此因）。
- Core 内置能力的启停映射到 `settings.json` 既有字段（`contextFiles.enabled`/`compaction.enabled`/`enablePlanTool`/`webSearch.enabled`/`imageGeneration.enabled`/`enableArtifact`），经 `SettingsStore.setBuiltinPluginEnabled()` 做稀疏 patch 后刷新 `manage.plugins.list`；无法由设置表达的能力明确提示不可切换，不伪造状态。
- 第三方 dsh WebUI 包启停走 Core `manage.plugins.set`（既有 `setPluginEnabledEntries`），随后 `DshPluginRuntime.reloadPackages()` 卸载旧 Cordis fiber 并按 Core 新投影重载浏览器半包。

### 5. 多项目共存与同页并发会话

- 会话列表使用 Core 新增的 `session.listPersisted { all: true }`（`CoreRuntimeHost.listPersistedSessions` 走 `listAllDetailed` + `listSessionMetadata` 投影 `projectId`/`pinned`）；默认不带 `all` 仍按 workDir 过滤以兼容 TUI。
- 项目分组与元数据仍归 Core：项目 CRUD 走既有 `project.create|rename|delete|list`，会话归属/置顶走新增 `session.setMeta`（dispatcher + `CoreRuntimeHost.setSessionMeta`；生产 `src/cli/core.ts` facade 必须转发该方法，否则浏览器收到 “Core session metadata is unavailable”）。
- `SessionListStore` 在存在 `listAllSessions` 时拉取跨 workspace 列表；新增 `setDefaultWorkDir()` 只切换新会话默认目录，不丢已有项目和会话；旧 `setWorkDir()` 保留原测试语义。
- `ConversationHub` 按 session id 维护多个 `ConversationStore`，切换/隐藏标签不关闭任何 store 的 live subscription，因此多个项目会话可同时运行；关闭标签仅隐藏，后台继续接收事件，重开复用同一 store。`webui/src/index.tsx` 只投影 active store、tab strip、运行状态和侧栏选中。
- 侧栏重写为 Projects（Core 项目分组）+ Workspaces（按 workDir 的未分组会话）两段，保留搜索、新建/重命名/删除项目、会话菜单（置顶、移动到项目、Ungrouped）、workspace 内新建会话；会话 tab strip 渲染在对话 header。

## 验证

- `webui/src/webui_plugins_test.ts` + `webui/src/webui_plugins_smoke.ts`：以真实 WebUI build options 打包运行，断言 10 个内置插件 Fiber 全部 active、slot 注册（6 个主面板、5 个设置分区及图标）、`opensacCore.call/selectSession/hostState` 投影、初始 SSR 渲染非空、dispose 后全部 slot 清空。
- `webui/src/conversation_hub_test.ts`：多会话独立订阅、隐藏标签后台继续运行、重开复用 store、remove/dispose。
- `webui/src/management.e2e_test.ts` 新增真 Core e2e：跨两个 workDir 建会话、Core 项目与 `session.setMeta` 往返、同一浏览器 `ConversationHub` 并发启动两个 session 的 prompt（provider gate 证明同时 running）并各自完成。
- `src/core/runtime_host_test.ts` 新增跨 workDir `listPersistedSessions({all:true})`、`setSessionMeta` 与项目元数据投影测试；`webui/src/session_store_test.ts` 新增全量列表/项目 CRUD/元数据投影测试；`webui/src/webui_plugins_test.ts` 新增内置插件启停与 statuses 快照稳定性测试。
- 手动用 headless Chromium 驱动真实 `opensac web`：Settings→Providers 真实指针点击与 Edit 编辑可用；Settings→Plugins 启停内置 WebUI 插件（Stats 消失/恢复并跨刷新持久化）与设置型内置能力切换可用；新建 Alpha/Beta 两项目并把会话移入项目后跨刷新保留。
- `npm run check:webui`、目标文件 `eslint`、`npm run webui:storyboard`、`npm run test:architecture` 通过。
