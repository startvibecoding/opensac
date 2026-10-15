# W2b — markdown 链 vendored 与"助手文本即真 markdown"

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.1（展示组件层"机械剥壳"）、§12.3 W2 行、§12.4（法务与上游纪律）
- 涉及模块：`scripts/vendor_webui.ts`（种子/闭包/allowlist/README 生成）、`scripts/webui_build.ts`（新增，唯一 esbuild 配置）、`scripts/build_webui_storyboard.ts`、`webui/vendored/{primitives,utils}/`（新增 39 文件）、`webui/src/conversation-screen.tsx`、`webui/src/markdown_smoke.tsx` + `markdown_render_test.ts`（新增）、`webui/storyboard/index.tsx`、`package.json`（devDependencies）
- 状态：完成（W2 的 markdown 待续项清零；W4/决策 deadline 仍未做）

## 目标与边界

W2 对话屏当时把助手文本渲染成 `<pre>`，并在 vendored README 里留了一张"未 vendored"清单：markdown 链、`DiffBlock`/`CodeCard`/高亮、全彩图标族，以及三处上游包触碰点。本切片把这份清单做完，并让助手文本与 plan 走真 markdown。工具输出仍保持 `<pre>`——transcript 只带文本，从工具输出反推结构是 Runtime 的职责，不是屏幕的。

## 关键决策

### 1. 两个上游 dsh 包：vendored + esbuild alias，而不是改写 import

`PathLabel` 引 `@deepseek-ai/dsh-util-workspace-path`（`pathPartsOf`），`code-highlighting` 转出口引 `@deepseek-ai/dsh-util-code-language`（扩展名→grammar 表）。方案说这两类"helpers vendored 或在此重写"。选 vendored：重写等于造一个会漂移的 fork，而 vendored 有字节级往返断言兜底。做法是 vendor 脚本新增 `UTIL_PACKAGE_ROOTS`，闭包扫到这两个裸标识符时把对应上游 `src/index.ts` 排进队列，落到 `webui/vendored/utils/<name>/`；`scripts/webui_build.ts` 用 esbuild `alias` 把标识符映射到 vendored 副本。**vendored 文件因此与上游逐字节相同（含 import 语句），映射只存在于构建配置里。**

### 2. 闭包扫描补动态 import，外部模块集写进 manifest

原来只扫静态 `from`，`highlight.ts` 里 ~70 个 `import('@shikijs/langs/<lang>')` 因此不可见——意味着 vendored 树可能引用本仓没有的包而无人发现。新增 `DYNAMIC_IMPORT` 正则后，manifest 记录 `externalModules`（npm 依赖全量 + 两个 dsh 裸标识符不进该集合，因为它们被 vendored 解决），`--check` 比对；上游新增依赖会在 vendoring 阶段就失败，直到被审阅加进 `ALLOWED_EXTERNAL_MODULES` / `ALLOWED_DYNAMIC_PREFIXES`。

### 3. React 进 bundle，不再 external——顺带修掉一个 W1 起就存在的真 bug

原配置 `external: ["react", "react-dom", ...]`，而 WebUI 是 Core 静态服务下发的普通资源：bundle 里留 `import ... from "react"`，浏览器无法解析裸标识符，**整个 WebUI .load 就崩**。W1 的 storyboard 测试只查模块图和 CSS，查不出这个。现在 React 随 bundle 打包（dist 自包含），`storyboard_test.ts` 新增"入口不得含裸标识符 import"用例钉死。React dev/prod 之争保持原样（`development`），未顺手改。

同源的第二个坑：仓库根 `tsconfig.json` 的 `"jsx": "react"`（给 Ink TUI）会**覆盖** API 的 `jsx: "automatic"`——esbuild 对仓库内文件读最近 tsconfig 且其 jsx 设置优先。用 `tsconfigRaw: "{}"` 让 WebUI 构建配置自身成为权威。

### 4. lazy grammar 必须保持 lazy：splitting

不开 splitting，esbuild 会把全部 ~70 个 grammar 内联进入口（入口从 1.4MB 涨到不可接受）。开 `splitting: true` 后每个 grammar 是独立 chunk，首次用到才拉。`markdown_render_test.ts` 用 `source.python` 标记断言"入口不含、chunk 含"来钉死这个契约。

### 5. README 变成生成物（修掉第二个 W1 坑）

`write()` 是 `removeSync(VENDOR_ROOT, {recursive:true})` 后重建，而 README 是手写的——**跑一次 `npm run vendor:webui` 就把它删了**（本切片第一次重生成时实测丢失，内容从 git 历史外的会话记录复原）。现在 README 由 `readme()` 生成（内容表/外部模块表都从当次闭包推导），`--check` 比对磁盘副本，"目录内禁手改（含 README）"这条纪律才真正成立。

### 6. 渲染验证：bundle + Node 跑，而不是 import

`MarkdownText` 依赖 CSS module import 与 `katex/dist/katex.min.css`，Node 直接 import 不了；于是 `webui/src/markdown_smoke.tsx` 用 `react-dom/server` 把同一份文档的 settled/streaming 两臂渲染成 HTML 打印，测试用真实 WebUI 构建选项打包后执行。断言的是屏幕依赖的那条性质：**流式行与回放行收敛到同一组元素**。两点实测修正了直觉：SSR 不跑 effect，所以高亮（viewport 激活）在服务端渲染里落在 plain 臂——高亮改为直接 import 无 CSS 依赖的 `highlight.ts` 单测；`decode-named-character-reference` 的 `browser` export 在模块作用域碰 `document`，Node 运行需在测试构建里 alias 到表格版（出厂构建不受影响）。

## 契约如何证明

- `markdown_render_test.ts`（5 例）：markdown 块级元素真实落地（h1/strong/em/code/blockquote/ul/ol/table/hr/footnote）；代码围栏渲染成 code card 且源码逐字在 `pre` 里；高亮器直接产出 shiki css-variables HTML（`class="shiki css-variables"`、`var(--shiki-token-keyword)`、`>const<`、`> 42<`，未知语言返回 undefined 不抛）；streaming/settled 两臂元素序列一致；模块图无 `src/`、lazy grammar 不内联。
- `storyboard_test.ts`（6 例）：vendored 树与上游字节一致（`--check`）；无上游前缀残留；**磁盘静态+动态 import 集合 == manifest.externalModules + 两个 alias 标识符**；storyboard 图无 `src/`；token CSS 落地且无 `--dsh-`；**app bundle 无裸标识符 import 且 React 确在图中**。
- storyboard 新增 Markdown/Diff/Files 三个 section（settled、streaming、compact 三变体 + DiffBlock + FileTypeIcon + PathLabel），props 用组件原形状，上游 prop 变更会直接构建失败。
- `npm run check` ✓；`eslint` 零告警；`fmt:check` ✓；`npm run test:architecture` 32/32；webui 46/46；`npm run build:node` ✓。

## 体积与遗留

干净 `webui/dist` 7.2MB（入口 2.5MB 含 React dev + shiki core + katex；~70 个 grammar chunk 共 ~3.4MB，按需拉；KaTeX 字体 1.2MB 三格式；CSS 124KB），npm 包随之涨约 7MB。已记录待评估项：`process.env.NODE_ENV` 改 production 可省 ~0.9MB；grammar 表能否按需收窄；WebUI 应用代码（`webui/src/**`）**不在 `tsconfig.json` include 内**（实测纳入有 1167 处错误：React UMD 全局、CSS module 声明、prop 形状），目前唯一门是 esbuild + 测试——是否补类型面单独立项。
