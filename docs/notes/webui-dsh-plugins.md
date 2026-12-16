# WebUI 兼容 DSH 客户端插件（`dsh.client`）

- 日期：2026-12-16
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12（WebUI 是 Core 投影）
- 涉及模块：`src/agentruntime/plugin/{dsh_client,discovery}.ts`、`src/core/{runtime,runtime_host}.ts`、`webui/src/{core-client,dsh-plugin-runtime}.ts`、`webui/src/shell/{dsh_slots,settings,plugins_section,sidebar}.tsx`
- 状态：done

## 背景

此前 WebUI 只移植了 dsh 的展示层并把外观主题做成声明式适配；dsh 生态里的 WebUI 插件（package.json 的 `dsh.client.platform: "web"` + `exports["./client"]` 的 lazy-CJS factory bundle）在 OpenSAC 侧只会表现为 pending/rejected 的 Cordis 包，浏览器半边无法加载。

## 决策

### 1. 宿主只做元数据校验与受控读取，不在 Core 进程执行客户端代码

- 新增 `src/agentruntime/plugin/dsh_client.ts`：
  - 识别 `dsh.client`（仅 `platform: "web"` 支持；`inject`/`external` 仅接受字符串数组）；
  - 从 `exports["./client"]` 解析包内相对路径（拒绝绝对路径、`..`、URL scheme），`realpath` 确认仍在包目录内，文件必须存在且 ≤ 8 MiB；
  - 诊断信息进入 `DiscoveredPlugin.dshClient`，不抛异常拖垮 host 半边发现。
- `CorePluginView.webuiClient` 投影 `{ declared, platform, available, inject, external, reason }`，不暴露 bundle 路径。
- 新增 Core 扩展方法 `manage.webui.plugin.bundle`：只对已发现、受信任（`isPluginTrusted`）、未被 settings 禁用且 `dsh.client` 可用的包读出 `{ id, packageName, code, bytes }`；再次做包内 containment 与大小校验。浏览器拿不到文件系统路径。

### 2. 浏览器用 Cordis + lazy-CJS 模块表执行已信任插件

- `webui/src/dsh-plugin-runtime.ts`：
  - `LazyCjsModuleTable` 临时安装 `window.__ModuleLoader__.load({ id, factory })` 捕获工厂；`require` 先查基线模块表（`react`/`react/jsx-runtime`/`react-dom`/`@deepseek-ai/cordis`/`clsx`/vendored `@deepseek-ai/dsh-client-ui-primitives` 等），再按包名或 `<pkg>/client` 物化已注册 bundle，缺失模块给出可读失败原因。
  - `DshPluginRuntime` 使用真正的 `@deepseek-ai/cordis` `Context` 挂载每个客户端插件为独立 Fiber（`apply`/`inject` 原样传给 Cordis），保留 effect 卸载语义；失败、pending（列出缺失服务）、skipped（未信任/禁用）记录到状态投影。
  - 提供浏览器侧基础服务：`slots`（声明常用 dsh slot 目录，支持 `register`/`inject`/generator disposer）、`locale`（register/bind/t）、`theme`、`connection`、`remote`（显式拒绝未映射调用）、`resources`、`modules`、`settingsScope`（浏览器本地插件偏好镜像，不伪装成 Host 配置）。
  - `settingsScope` 目前只映射到 `localStorage` 的插件命名空间；真正的 dsh Host settings 命名空间尚未接入，因此不和 `settings.json` schema 混用。

### 3. WebUI 壳层接线

- 设置面板：`settings.section` 变成动态导航项、`settings.plugin.item` / `settings.plugins.tab` 渲染在 Plugins 页、`settings.general.item` 渲染在 General、`settings.action` 渲染在标题栏。
- 侧栏：`sidebar.footer.action` 渲染到 footer；shell 渲染 `shell.overlay`。
- 插件面板新增 "WebUI client plugins" 状态段与兼容状态标签；插件卡片展开详情显示 `webuiClient` 信息。
- 为兼容性发现新增未声明 slot 时仍可挂载：`DSH_DECLARED_SLOTS` 覆盖常用官方 slot 目录，壳层只渲染自己有 owner 的 slot。

### 4. 同步完成的 WebUI 功能增强

- 侧栏会话搜索：启用原本禁用的搜索按钮，按 preview/sessionId 过滤。
- 会话 Fork：Core 已有 `session.fork`，WebUI `CoreClient.forkSession` + `SessionListStore.fork` 走 Core，刷新并选中子分支；会话行增加 Fork 按钮。

## 边界

- 不执行任何未经信任的包；目录/未信任包只显示状态与原因，`manage.webui.plugin.bundle` 拒绝读取。
- 不实现 dsh 的 `remote`/`connection.rpc` Host 网关；插件若调用这些面会得到明确错误。客户端插件能用的基线模块表是审阅过的子集，缺失模块在插件状态中显示。
- 客户端插件只随页面启动加载一次；插件安装/禁用后刷新页面生效（Core 端 trust/enable 语义不变）。
- 不修改 `webui/vendored/`。

## 验证

- `src/agentruntime/plugin/dsh_client_test.ts`：解析/包含/缺失/非 web/超限诊断。
- `src/core/webui_plugins_test.ts`：trust 门与 bundle 读取、不可用 bundle 拒绝。
- `webui/src/dsh_plugin_runtime_test.ts` + `webui/src/dsh_plugin_smoke.ts`：真实 WebUI build options 下打包运行 lazy-CJS bundle、Cordis Fiber、slot 注册、locale、dispose 清理与缺失模块失败原因。
- `webui/src/session_store_test.ts`：fork 走 Core、选中子分支、401 与缺方法错误。
## 补充（2026-12-16）：修正误判与实测 dsh-market

- 现象：已安装的 `dshmarket`（`dsh-market`）被 `dsh_appearance` 判成外观插件并拒绝，原因是它的 `dsh.client.inject` 含 `@deepseek-ai/dsh-client-ui-theme`，尽管它没有 `theme`/`appearance` 关键字或声明式主题。Core 拒绝后，WebUI 也就看不到它的客户端半边。
- 修复：
  - `dsh_appearance` 不再仅凭注入 `ui-theme` 服务判断外观插件；只有显式声明式主题字段或外观类关键字才进入外观适配路径。
  - 带可用 `exports["./client"]` bundle 的包装不再在 `PluginLoader` 被外观不兼容拒绝；Host 半边由 Cordis 正常装载/pending，WebUI 半边独立由客户端宿主加载。
  - 浏览器侧补齐 dsh 客户端插件常用服务面：`slots.entries/entriesOfSlot/subscribe(slot, cb)/factoryOf/subscribeFactory`、`locale.getSnapshot/subscribe`、`theme.getTheme/getSnapshot/subscribe` 及 `theme/change` 事件、未知槽位宽容注册（壳层只渲染有 owner 的槽位）、`settings.section.icon` 图标槽位。
- 实测本机 `~/.opensac/plugins/dsh-market/client/client.js`：lazy-CJS bundle 在客户端宿主中状态为 `active`，注册 `settings.plugin.item`、`settings.plugins.tab`、`plugins.tab`、`shell.overlay` 等槽位；Host 半边因缺少 dsh 私有 peer 仍可能 pending/rejected，但不影响 WebUI 半边出现。
## 补充（2026-12-16）：插件页面/侧边栏/会话视图入口

- 壳层新增 dsh `main` / `sidebar.panellist` / `layout` 投影：`DshPluginRuntime` 提供 `layout` 服务（`panelInfo.getSnapshot/subscribe`、`selectPanel`），侧栏渲染 `sidebar.panellist` 条目，点击切换中央 `main` 面板；切回会话或新建会话时清空面板选择。
- 会话屏渲染 `conversation.view`（list）标签，插件贡献的会话视图（例如 bili 的上下文面板）可在页头切换显示。
- 侧边栏底部增加 Settings 旁的 Plugins 快捷入口，直接打开设置面板的 Plugins 分区（`#/settings/plugins`），插件设置卡片/页签在该分区内展示。
- 注意：dsh-market 自己把 `sidebar.panellist` 做成 opt-in 入口，默认由它自己的 Host API (`/dsh-market/sidebar-entry`) 决定是否显示；OpenSAC 的 Core 没有承载该 Host 路由，因此它默认不会注册侧栏行，但 `sidebar.panellist`/`main` 已对所有注册该 slot 的插件生效。

## 补充：插件 API fetch 不再被 SPA fallback 成 HTML

- `src/core/static_assets.ts` 的 SPA fallback 现在读取 Request 的 `Sec-Fetch-Dest`/`Accept`：浏览器 document/iframe 导航仍回落 `index.html`，插件 `fetch`（`Sec-Fetch-Dest: empty`）或 JSON 请求不再拿到 HTML，而是让 Core 返回 404 JSON-RPC 错误。
- 修复 dsh 客户端插件在设置面板里请求 `/dsh-market/*`、`/bili/*` 等未挂载 Host 路由时，把 `<!doctype html>` 当 JSON 解析而抛 `Unexpected token '<'` 的问题；插件按自身错误分支显示 degraded/离线状态。
- 注意这不会让未实现的 Host 路由变成可用；只是让插件客户端得到可解析的 404 而不是 HTML。
## 补充：dsh Host 服务兼容（让 /dsh-market/* 真正可用）

- 参考 `deepseek-harness/packages/host/webserver` 与 `vendor/schemastery` 的最小面：
  - `src/plugin/dsh_compat.ts` 提供 `webServer`（exact/prefix 路由、Node `IncomingMessage`/`ServerResponse` 原生 handler、resource/fallback 简化支持）、`loader`（投影已装载插件 entries）、`connection`（请求准入视图）以及 `version`/`directory`。
  - `@deepseek-ai/schemastery` 在包内未安装可选 peer 时由 ESM resolve hook 回退到声明式 schema builder shim；真实包存在时优先走正常解析。
  - `PluginLoader` 将已加载包同步进 `loader.entries()`；`PluginHost` 在共享 Cordis 上下文提供上述服务。
  - `CoreServer` 新增可选 `webRoutes` 投影，放在 Core `/rpc`、`/health`、`/events` 之后、静态资源/SPA fallback 之前；`runtime.serve` 把原始 Node req/res 作为隐藏 context 附加到内部 Request，并允许已由 handler 接管的响应返回 `undefined` 跳过 Fetch 回写。
  - `src/cli/core.ts` 把插件宿主的 `webServer.handleRequest` 接到 Core HTTP listener。
- 实测本机 dsh-market：`/dsh-market/status`、`/dsh-market/entry-visibility`、`/dsh-market/sidebar-entry`、`/dsh-market/installed`、`/dsh-market/registry` 均返回 JSON 200；市场页面/设置卡片和侧栏入口可在 WebUI 中使用。
- 仍为兼容视图而非完整 dsh kernel：`settings`/`hmr`/`pluginNavigation`/`actionCards` 等 dsh 私有服务未实现；dsh-market 的安装/卸载等操作默认走它自己的 profile/CLI 路径，OpenSAC 的插件信任/安装仍以 `opensac plugin` 为准。

## 补充：工具调用结构化卡片与插件 toolview

- `webui/src/tool_cards.ts` 将 OpenSAC 工具输出解析为 dsh primitives 需要的模型：`bash`→`TerminalBlock`（命令/cwd/输出/退出码）、`read`→`ReadBlock`（行号/语言/总行数）、`grep`/`find`→`SearchBlock`、`write`/`edit`/`insert`→`DiffBlock`（来自 canonical `toolDiff`）。
- `transcript.ts` 把 `toolDiff`/`toolImages` 保留在 row detail；工具图片用 `ImagePreview` 展示并做 MIME/base64 校验；未知格式仍回退到通用 IN/OUT 卡片。
- 工具行优先派发 `tool.call.toolview` keyed slot（插件可按 wire tool name 注册自定义视图），未注册时使用内置结构化卡片。
- 工具折叠摘要补充 read/write/edit/insert/ls/grep/find 的参数摘要，避免直接显示原始带行号输出。
