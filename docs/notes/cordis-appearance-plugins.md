# cordis-appearance-plugins

- 日期：2026-12-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.4 / §12.2
- 模块：`sdk/plugin/appearance.ts`、`src/plugin/appearance.ts`、`src/plugin/plugin_meta.ts`、`src/agentruntime/plugin/dsh_appearance.ts`、`src/agentruntime/plugin/appearance_controller.ts`、`src/core/runtime_host.ts`、`webui/src/shell/theme.ts`、`webui/src/shell/appearance_section.tsx`
- 状态：done

## 背景

OpenSAC 已能装载标准 dsh Cordis 插件包，但 dshmarket 的外观/主题包大多不是声明式资源：`dsh-theme-palette`、`@solvashq/dsh-theme`、`@tinyforge/dsh-theme`、`dsh-theme-center`、`dsh-theme-tuner`、`dsh-theme-splat-ui` 等都依赖 `dsh.client.inject` 的私有客户端服务（如 `@deepseek-ai/dsh-client-ui-theme`）、`window.__ModuleLoader__` 客户端脚本或 Web 路由。把它们直接挂到 OpenSAC 的 Cordis host 上会 `pending`，若伪造 DSH 服务又会违背单一边界。

本切片先建立 OpenSAC 自己的 WebUI 外观扩展点，再为 **声明式** dsh-theme JSON 提供有限适配；不移植 dshmarket 的 UI、安装器、更新器或备份系统，也不实现 DSH `webServer` / 客户端运行时。

## 决策

### 1. 公开外观契约（SDK）

- `sdk/plugin/appearance.ts` 定义 `AppearanceContribution`（`contractVersion`、稳定 `id`、名称/描述/版本、`targets: ["webui"]`、`themeType`、`modes`、结构化 `colors` 或 `variables`、可选 `wallpaper` 资源元数据、可选 `compatibility`）以及 `OpenSacAppearanceService`。
- 契约是**可序列化、声明式**的：不接受任意 CSS 文本、`url()` 或客户端 JavaScript。CSS 变量只允许 `--osa-*` / `--osaw-*`；值禁止 `url(`、`expression(`、`@import`、分号/花括号和控制字符。
- 插件 manifest 的 `contributes` 新增 `"appearance"`；`PluginContext.appearance.contribute()` 让既有 `register(context)` 插件也能登记；标准 Cordis 插件 inject `opensacAppearance` 后调用 `ctx.opensacAppearance.register()`。

### 2. 唯一 Cordis 生命周期

- `PluginHost` 在自身 host fiber 中提供 Cordis `Service` 实例 `opensacAppearance`（`src/plugin/appearance.ts`），不是第二套 manager 或 registry。
- `register()` 在调用方 Cordis fiber 上通过 `caller.effect()` 登记；插件卸载/宿主 dispose 时自动移除主题及其资源引用；重复主题 id 抛 `AppearanceValidationError`。
- 资源路径由宿主决定根：`PluginLoader` 通过子上下文 metadata（`src/plugin/plugin_meta.ts`）携带包目录，服务按包根解析资源；插件不能提供绝对路径、URL 或 `..`。宿主用 `realpath` 防符号链接逃逸，校验文件大小（≤ 4 MiB）、魔数 MIME 白名单（PNG/JPEG/GIF/WebP）、声明字节数/可选 SHA-256，绝不返回本地路径。
- 未受信任插件不会装载；pending/rejected 插件不会注册外观。

### 3. Core 投影与资源接口

- 新增 `manage.appearance.list`、`manage.appearance.get`、`manage.appearance.set`、`manage.appearance.resource`（`src/core/runtime_host.ts` + `src/agentruntime/plugin/appearance_controller.ts`）。
- `list/get` 只返回已注册、受信任、目标为 `webui` 的主题；投影不包含本地路径、`apiToken`、密码或配置内容；同时返回 `incompatible` 列表与明确原因（例如依赖 DSH 客户端服务的主题包）。
- `resource` 只接受 `themeId` + 白名单槽位 `wallpaper`，返回受控 base64 字节与 MIME/sha；拒绝未知主题、未注册/未受信任主题与非法槽位。
- 用户当前选择写入 `settings.json` 的稀疏字段 `appearance`（`SaveGlobalSettingsPatch`；清空时删除该键），不使用 `desktop-store.json` 或前端 canonical 副本。WebUI 的 light/dark/system 偏好仍是浏览器显示状态。
- Core 入口通过 `createPluginHostProvider` 让 session runtime 与外观投影共享同一个 `PluginLoader`，避免“管理面一个插件状态、会话面另一个状态”。

### 4. dsh 声明式主题适配

- `src/agentruntime/plugin/dsh_appearance.ts` 只识别显式声明的 `dsh.appearance` / `dsh.themes` / `dsh.theme` 字段，读取包内 JSON 文件或内联对象；格式为真实 dsh 生态导出的 `dsh-theme` v1（`format`、`version: 1`、`id`、`name`、`colorScheme`、`tokens`，并可扩展 `wallpaper` 路径）。
- 转换规则：`--dsw-*` → `--osaw-*`、`--dsh-*` → `--osa-*`；未知 token 名直接拒绝而不是静默忽略；主题 id 以插件 id 为前缀避免跨包冲突；`colorScheme` 映射为 `light`/`dark` 模式；`compatibility` 记录来源与格式。
- 对检测为外观插件但**没有声明式主题**且**没有可用 WebUI 客户端 bundle**的包（带 theme/wallpaper/appearance 等关键字；仅注入 `@deepseek-ai/dsh-client-ui-theme` 不再足以判为外观插件），在导入前直接 `rejected`，原因以 `incompatible DSH appearance plugin:` 开头；带可用 `exports["./client"]` 的包交给 WebUI 客户端插件宿主加载，不再在此拒绝。不会伪装成 active，也不在 Core 进程执行客户端脚本。
- 若包同时提供声明式主题和客户端半部，声明式主题可用，`compatibility.unsupported` 明确记录未导入的 DSH 客户端服务/脚本。

### 5. WebUI 应用

- `webui/src/shell/theme.ts` 保留 light/dark/system 偏好与 `data-ds-dark-theme` 行为；外观主题以 `body` 与 `body[data-ds-dark-theme]` 两条 CSS 变量规则写入专用 `<style id="opensac-appearance-style">`，切主题/清理时移除旧 style。
- 壁纸经 `manage.appearance.resource` 读取，仅接受白名单 MIME 与 base64；写入专用 `data-opensac-wallpaper-layer` 固定层（`background-size: cover; background-position: center`），用 CSS 遮罩与半透明侧栏保证可读性；切换/清空先移除旧层，异步返回带 generation 防串主题。
- 存储不可用时 `readTheme` 回退 `system`，`applyAppearance` 不依赖 `localStorage`；设置页新增 OpenSAC 自己的薄组件 `appearance_section.tsx`（不修改 `webui/vendored/`）列主题、启用/停用与不兼容原因。

## 验证

- `src/plugin/appearance_test.ts`：SDK 契约/宿主校验、重复 id、卸载清理、路径穿越/符号链接/超限/非法 MIME。
- `src/agentruntime/plugin/dsh_appearance_test.ts`：声明式转换、fixture、未知 token、客户端专用主题 rejected 原因、声明式主题挂载/资源/卸载。
- `src/core/appearance_test.ts`：信任与兼容过滤、投影不含路径/凭据、资源授权、稀疏 `settings.json` 写入/清除、共享插件 host、无 controller 能力拒绝。
- `webui/src/shell/theme_test.ts`、`settings_store_test.ts`、`management.e2e_test.ts`：默认/明暗/系统、变量应用、壁纸切换清理、异步竞态、存储拒绝、Core e2e 列表/选择/资源。
- `sdk/plugin/plugin_test.ts`、`src/config/settings_test.ts`：公开导出与设置字段 round-trip。
- 示例：`examples/plugins/appearance-aurora`（OpenSAC manifest 外观插件）与 `examples/dsh-theme-fixture`（dsh 声明式 fixture）。

## 边界与未完成

- 当前仅支持 `targets: ["webui"]`；TUI 的 ANSI/256 色外观尚未实现。
- 真实 dsh 外观包绝大多数依赖 DSH 客户端 UI 服务或客户端 JavaScript，OpenSAC 明确标记不兼容，不支持导入其客户端代码；不支持 SVG 壁纸或远程 URL 壁纸。
- 声明式识别要求包在 `dsh.appearance`/`themes`/`theme` 中显式声明；未声明的旧包不会被猜测扫描。
- **dshmarket 只读目录发现层**已由 `docs/notes/dshmarket-catalog.md` 接入（Core `manage.dshmarket.search|install` 与 CLI `opensac plugin search`）；安装仍全部走现有 `opensac plugin install`/`installPluginPackage` 链路，未新增第二套 trust/npm 安装逻辑或市场 UI。
