# Web 能力插件：`web_search` / `web_fetch`

- 日期：2026-12-16
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12（WebUI 投影）、dsh `packages/web/*`、`packages/web/tool-web`
- 涉及模块：`src/web/*`、`src/agentruntime/plugin/{builtin,builtin_cordis}.ts`、`src/agentruntime/session_runtime.ts`、`src/config/settings.ts`、`webui/src/{tool_cards,shell/conversation,shell/settings,settings-store}.ts*`
- 状态：done

## 决策

- 新增 capability-neutral seam `WebRuntime`（`src/web/runtime.ts` + `types.ts`）：搜索/抓取 provider 注册表与默认选择；工具只依赖这层，不直接做网络。
- 内置 provider：
  - `HttpFetchProvider`：匿名 HTTP(S) 抓取，拒绝非 http(s) 与 URL 凭据，手动同源跳转且最多 5 跳，30s 超时，2 MiB / 200k 字符上限，Content-Type 分类，保守 HTML→Markdown。
  - `DeepSeekSearchProvider`：沿用 dsh `web-search-deepseek` 的 Anthropic-compatible Messages + `web_search_20250305` 协议，解析 `web_search_tool_result` 与 citation snippet，去重来源。
- 配置复用 `settings.json` 的 `webSearch` 段：`enabled` 同时控制 hosted web search 与本地工具；新增可选 `baseUrl`/`apiKey`/`apiKeyEnv`/`maxResults`/`maxQueries`/`searchTimeoutMs`/`fetchTimeoutMs`/`maxOutputChars`。搜索 key 优先级：`webSearch.apiKey` → 兼容 provider 的 key → `webSearch.apiKeyEnv`（默认 `DEEPSEEK_API_KEY`）；`web_fetch` 无需 key。
- 作为 `builtin:web-tools` 投影进 builtin 行与 Cordis 插件表；SessionRuntime 通过 RegistryContribution 可逆注册/卸载 `web_search`/`web_fetch`，并随 session `web_search` capability 同步。
- WebUI：
  - Settings → General 增加 Web search & fetch 开关（稀疏 patch `webSearch`，保留同段其它字段）。
  - 工具调用卡片通过 `WebBlock` 渲染搜索来源与抓取头，`web_fetch` 正文用 Markdown 渲染。

## 边界

- `DeepSeekSearchProvider` 仅支持 Anthropic-compatible/DeepSeek 端点；其它 provider 没有可用搜索 key/端点时不注册 `web_search`（`web_fetch` 仍可用）。
- 网页内容一律以 `External web content follows...` 前缀作为不可信数据提示。
