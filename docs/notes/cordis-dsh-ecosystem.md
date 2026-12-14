# cordis-dsh-ecosystem

- 日期：2026-12-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.3 / §6.4 / §10.1
- 模块：`package.json`、`sdk/plugin/`、`src/plugin/`、`src/agentruntime/plugin/`、内置插件模块
- 状态：done

## 背景

dsh（deepseek-harness）的 Cordis 生态使用 `@deepseek-ai/cordis@4.2`，插件包以标准 Cordis 模块（`name` / `inject` / 可选 `Config` / `apply(ctx, config)` 或 `Service` 子类）发布，`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml` 声明挂载行与配置。仓库原先使用上游 `cordis@4.0.0-rc.15`，缺少 `ctx.mixin`、`ctx.baseUrl` 等 API，且 PluginLoader 只接受 `opensac` manifest + `register(context)`，无法装载 dsh 生态的 Cordis 插件包。

## 决策

### 1. 主机 Cordis 对齐 dsh：`@deepseek-ai/cordis@^4.2.0`

- 依赖从 `cordis@4.0.0-rc.15` 切到 `@deepseek-ai/cordis@^4.2.0`；所有运行时导入、类型与 `declare module` 均改为 `@deepseek-ai/cordis`。
- 挂载 API 从 `ctx.use` 改为 `ctx.plugin`（dsh Cordis 4.2 的公开 API）。`PluginHost.use()` 作为宿主薄封装保留，内部调用 `ctx.plugin`。
- `sdk/plugin` 继续导出 `Context` / `Service` 与 `Disposable` / `Fiber` / `Inject` / `Plugin`；保留 `Component` 兼容别名与本地 `defineComponent`（dsh Cordis 未导出该 helper）。
- 同一版本的 `@deepseek-ai/cordis` 多副本之间可互相挂载（符号基于 `Symbol.for`），所以插件包自带的 peer 副本也能挂到宿主 Context 上。

### 2. 标准 Cordis 插件包发现与装载

- 新增 `src/agentruntime/plugin/cordis_package.ts`：
  - 识别 `opensac` manifest 之外的 dsh/Cordis 插件包（有 `dsh` manifest，或依赖/peer 中出现 `@deepseek-ai/cordis` / `cordis`）。
  - 解析 `dsh.bundle.patch`（或 `dsh.patch`）的 `cordis.patch.yml`，过滤出 `name` 属于本包的 `insert` 行，读取 `id` / `config` / 静态 `disabled`。
  - `!!js` 表达式只做标记解析，不执行；出现在 `config` 中直接拒绝（安全边界）；`disabled` 表达式按未禁用处理。
  - 支持包根入口与 exports 子路径；普通 Cordis 包无 patch 时按包根入口挂载。
  - 合成内部 `PluginManifest`，`contributes` 增加 `"cordis"` 作为标准 Cordis 包标记。
- `PluginLoader.load` 对 `contributes: ["cordis"]` 的包走标准 Cordis 路径：
  - 用 `importCordisPluginModule` 动态导入入口，按 dsh loader 的方式解包 `default` / 模块命名空间，校验其为函数/类或带 `apply` 的对象。
  - 每个 patch 组件独立 `ctx.plugin(component, config)`，挂载在同一个 `PluginHost` 上；多组件包统一记录 fibers，release/shutdown 统一 dispose。
  - 依赖服务缺失时 Fiber 保持 PENDING，`LoadedPlugin.state` 增加 `"pending"` 并记录缺失服务名；失败仍然隔离为 rejected，不影响宿主。
- `opensac` manifest 包路径保持原样，不破坏现有公开契约。

### 3. npm 安装保留运行时依赖

`npm install --prefix <stage>` 会把依赖装在 `stage/node_modules/`，原先只复制插件包目录，带运行时依赖的真实插件（如 `zod`、`@deepseek-ai/cosmokit`）安装后无法 import。现在 `installFromNpm` 同时把 staged 依赖树复制到 `<configDir>/plugins/<id>/node_modules`（排除插件自身与 `.bin` / lockfile）。

### 4. 内置插件按 dsh Cordis 标准规范

- 每个内置能力模块导出标准 Cordis 插件字段：`name`（即 builtin id）、`inject: [OPEN_SAC_CAPABILITIES_SERVICE]`、`apply(ctx)`；`apply` 用 `ctx.effect(() => ctx.opensacCapabilities.register(...))` 登记能力与贡献。
- `PluginHost` 新增 `opensacCapabilities` 服务（`src/plugin/services.ts`），作为内置能力注册的可逆副作用面；内置插件不再只是 `{ id, contributes, reason }` 描述表。
- `PluginLoader({ builtins: true })` 在 `loadPluginsForHost` 启动时把这些模块挂到同一个 Cordis host 上；内置插件不进入包插件的 `list()/active()`（管理投影仍由 `builtin.ts` 的 `builtinPlugins()` 负责，二者同源）。
- 运行时至少把 context 贡献改为从宿主内置插件读取（`builtinContextContributions()`），其余工具注册路径保持既有行为。

## 验证

- `src/agentruntime/plugin/cordis_package_test.ts`：dsh 包发现、patch 配置挂载/卸载、缺失服务 pending、动态 `!!js` 配置拒绝。
- `src/agentruntime/plugin/builtin_cordis_test.ts`：9 个内置插件均为标准 Cordis 模块、挂载后能力/贡献齐全、宿主 shutdown 后清空。
- `src/cli/plugin_test.ts`：本地 dsh 包安装、npm staged 依赖复制到安装目录。
- 真实包手测：`opensac plugin install @deepseek-ai/cordis-plugin-timer` 后可在隔离 host 上 discovery + load，`timer` 服务注册成功；`modlens` 挂载为 pending（缺 `tools/agents/attachments/llm`）；`dsh-context` 因缺 dsh host 包 import 失败而 rejected。
- `npm run check`、`npm run lint`、`npm run fmt:check` 通过；全量 `npm test` 2887/2891 通过，唯一失败为既有 vendored 上游 checkout 漂移（与本次改动无关）。


## 外观插件衔接

WebUI 外观（主题/配色/壁纸）另见 `docs/notes/cordis-appearance-plugins.md`：OpenSAC 建立自己的声明式外观契约与 `opensacAppearance` Cordis 服务，dsh 客户端主题包不会被伪装成可用；只有显式声明 `dsh-theme` JSON 的声明式外观包会被转换。
## 边界

- 标准 Cordis 包的**装载/生命周期/配置/依赖等待**已对齐 dsh；但 dsh 的功能插件仍 `inject` dsh 自己的 host 服务（如 `sessionProjections`、`agents`、`llm`、`sessions`、`webServer`）。这些服务不在 OpenSAC 中实现，插件会显示为 pending 或在缺少 dsh 包时 rejected，而不会伪装成已工作。
- 兼容层不执行 dsh patch 的 `!!js` 表达式（安全考虑），因此依赖运行时表达式的 `config` 会在发现阶段被拒绝。
