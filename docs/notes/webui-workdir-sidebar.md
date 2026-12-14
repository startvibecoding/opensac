# WebUI 工作目录注入与侧栏刷新

- 日期：2026-10-18
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2（浏览器状态只存显示/输入，事实来自 Core）
- 涉及模块：`src/core/static_assets.ts`（+测试）、`src/cli/web.ts`/`src/cli/command.ts`（+测试）、`webui/src/index.tsx`
- 状态：done

## 背景

WebUI 的 `workDir()` 读取 `index.html` 的 `<meta name="opensac-workdir">`，缺省回退 `/`。而 `opensac web` 只把 bundle 原样挂到 Core 上，从未把启动 cwd 写进页面。结果：

- 在项目目录执行 `opensac web`，浏览器新建的会话仍以 `/` 为工作目录；
- `session.listPersisted` 按 workDir 精确过滤，所以侧栏看不到该项目在 TUI 下创建的历史会话；
- 侧栏只在页面加载时 `refresh()` 一次，新建会话或 run 完成后不会更新。

## 关键决策

### 1. 用静态资源层的 `transformIndex` 注入，不改协议

`StaticAssetOptions.transformIndex?: (html: string) => string` 只作用于入口文档（`/`、`/index.html` 和 SPA fallback），不作用于任何带指纹的资产。这样：

- `opensac web` 在 `webStaticAssets(distDir, workDir)` 里把启动 cwd 写成 meta，浏览器仍然只读页面事实；
- 不新增 Core RPC，不让浏览器猜 cwd，也不把 workDir 放进 URL；
- `opensac web --workdir <path>` 允许显式覆盖，默认 `process.cwd()`。

工作目录会做 HTML 属性转义（`&`、`"`、`<`、`>` 和控制字符），避免路径内容破坏文档。

### 2. 侧栏刷新由对话状态驱动，但行仍只来自 Core

Shell 订阅 `ConversationStore`：

- `phase` 进入 `running` 或 `finished` 时调用 `sessions.refresh()`；`idle` 不刷新，因为页面加载时 `startNew()` 会铸出一个空会话，不应该因此让侧栏立刻多一行。
- 刷新后如果当前没有选中项，就把正在运行的 `sessionId` 选中；resume 效果先比较 `selected` 与 `conversation.getState().sessionId`，相同就跳过，避免“刷新 → 选中 → 再 resume 一次”的循环。
- 侧栏隐藏既没有消息也没有 preview 的未选中会话（页面加载铸出的空会话），但保留当前选中行——首次 prompt 的 run 开始时 messageCount 仍可能为 0。
- 刷新后不本地插入行，只重新读取 `session.listPersisted`。

## 契约如何证明

- `src/core/static_assets_test.ts`：`transformIndex` 作用于 `/` 和 SPA fallback，且不作用于资产。
- `src/cli/web_test.ts`：
  - `injectWebWorkDir` 替换已有 meta、缺 head 时插入 fallback、并转义属性；
  - `webStaticAssets` 的 `/` 与 `/session/abc` 都带注入后的 cwd。
- 现有 `npm run check` 覆盖 `webui/src/index.tsx` 的 React 类型。

## 待续

- 工作目录选择器（浏览器内切换项目）仍未做；当前语义是“启动 `opensac web` 时所在目录”，与 TUI 的启动 cwd 一致。
- 会话切换后的决策/附件面板共用一个 `selected`，行为保持一致；多标签页的会话选择仍是每标签独立。
