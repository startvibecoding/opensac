# dshmarket-catalog

- 日期：2026-12-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.4 / §8
- 模块：`src/agentruntime/plugin/dsh_market.ts`、`src/core/runtime_host.ts`、`src/cli/plugin.ts`、`src/cli/command.ts`、`src/config/settings.ts`
- 状态：done

## 背景

dshmarket（<https://dshmarket.com>，npm 包 `dshmarket`）是 DSH 的可视化插件市场，不是 SkillHub。它消费公开目录 `https://awesome-dsh-plugin.com/plugins.json`（`dsh-plugin-catalog` npm 包也携带同一文件）：顶层 `updated` / `categories` / `plugins`，每个插件条目包含 `name`、`owner`、`url`、`category`、`description`、`npm`、`version`、`stars`、`downloads`、`install` 等字段。

本切片只接入**只读目录发现层**，为后续 WebUI 入口打基础。不移植 dshmarket 的 UI、安装器、更新器、备份系统，也不复制它的 policy/region/proxy 基础设施。

## 决策

### 1. 只读目录适配器

- `src/agentruntime/plugin/dsh_market.ts` 提供 `createDshMarketController({ settings, fetch?, now?, cacheTtlMs?, timeoutMs?, installPlugin? })`。
- 可选来源由 `settings.json` 的 `dshMarket` 配置：
  - `enabled?: boolean`：显式 `false` 时关闭目录（默认按需可用）；
  - `catalogUrl?: string`：http/https 目录 URL（默认 `https://awesome-dsh-plugin.com/plugins.json`，拒绝带凭据 URL 与非 http(s) 协议）；
  - `catalogFile?: string`：本地目录 JSON 文件或含 `plugins.json` 的目录，用于离线/测试/企业内部目录。
- 读取时只解析数据，不导入、不执行任何目录条目。URL 目录在控制器实例内按 TTL（默认 5 分钟）缓存，支持 `refresh: true` 强制刷新；本地文件按 mtime/size 缓存。缓存只在内存中，不落盘、不做后台更新。
- 目录内容是外部不可信输入：
  - 缺失 `name` 或 `category` 的条目被跳过；重复 id 只保留第一条；
  - `npm` 按 npm 包名正则校验，非法值按不可安装处理；
  - `url`/`page`/`icon` 仅保留无凭据的 http/https URL，`javascript:`、`file:` 等被丢弃；
  - description/capabilities/category 做长度与数量截断；
  - 单次响应/文件上限 64 MiB；fetch 带超时和 `accept: application/json`。
- `search` 支持 `query`（空格分词、全部命中）、`category`、`limit`（默认 50、上限 200）、`offset`、`refresh`；按相关度、stars、downloads、名称稳定排序。返回投影不包含本地绝对路径、原始 `dsh plugin ... add` 命令或未校验字段。

### 2. 安装仍走唯一安装链路

- 目录条目的 `installable` 仅在存在合法 `npm` 包名时为 true；`installSource` 就是该 npm 包名。
- `controller.install` / Core `manage.dshmarket.install` 只把 `installSource` 传给现有 `installPluginPackage`（`src/agentruntime/plugin/management.ts`），由后者完成 npm staging（`--ignore-scripts`）、包校验、复制、trust 写入；没有第二套 trust 或 npm 安装实现。
- 只有 GitHub 地址、没有 npm 包的目录条目显示为不可安装并说明原因；deprecated 条目拒绝安装并返回 replacement。
- 没有新增安装器、更新器或备份逻辑；安装后仍和普通 `opensac plugin install` 一样需要重启宿主加载。

### 3. Core 与 CLI 入口

- Core JSON-RPC：
  - `manage.dshmarket.search`：`{ query?, category?, limit?, offset?, refresh? }`；
  - `manage.dshmarket.install`：`{ name? | npm? }`，调用现有安装链路并刷新共享 settings。
- Core 没有注入 `dshMarket` 控制器时，`search` 返回 `{ available: false, entries: [] }`，`install` 明确报不可用；ACP feature 列表增加 `manageDshMarket`。
- CLI 新增只读 `opensac plugin search [query...] [--category <id>] [--limit <n>] [--refresh] [--json]`；文本输出会给出可用的 `opensac plugin install <npm>` 命令提示，但不会自行安装。

## 验证

- `src/agentruntime/plugin/dsh_market_test.ts`：目录规范化/搜索排序分页、路径不泄露、禁用来源、URL 缓存/刷新/URL 校验、安装转发、不可安装与 deprecated 拒绝。
- `src/core/dsh_market_test.ts`：Core search 投影、无路径/原始命令泄露、类型校验、install 转发、无控制器不可用。
- `src/cli/plugin_test.ts`：`plugin search` 的 JSON/文本投影与安装提示、命令树暴露 search。
- `src/config/settings_test.ts`：`dshMarket` 稀疏 round-trip。

## 边界

- 只做只读目录发现；不实现 dshmarket 的目录合并策略、policy/allow/deny/pins、区域代理、更新检查、下载统计或市场 UI。
- 目前安装仅支持目录里带合法 npm 包的条目（沿用 OpenSAC 现有 npm/local 安装器）；纯 GitHub 仓库条目只展示不可安装原因，不新增 git 安装路径。
- 目录搜索不会自动安装或加载插件，也不会自动判断某个目录外观包是否兼容 OpenSAC；兼容性仍由安装后的插件发现/装载与外观适配器给出。
