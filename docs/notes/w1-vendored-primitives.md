# W1 — token 与 primitives vendored 移植

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.3（W1 行）、§12.4（法务与上游纪律）、§10.1 状态表 W1
- 涉及模块：新增 `scripts/vendor_webui.ts`、`scripts/build_webui_storyboard.ts`、`webui/vendored/**`、`webui/storyboard/**`、`webui/storyboard_test.ts`、`LICENSES/deepseek-harness/MIT.txt`（后并入根目录 `LICENSE.md`）；`src/architecture/guard.ts`（webui 边界规则）；`eslint.config.mjs`/`.prettierignore`/`.gitignore`（vendored 与构建产物豁免）；`package.json`（`vendor:webui`、`webui:storyboard` 脚本 + react-dom/clsx devDeps）
- 状态：done（W2/W3 待续）

## 目标与边界

把 dsh 的展示层搬进主仓：**设计 token 落地 + 框架无关的 primitive 原子机械复制 + vendored 目录法务归属**，并用一个不依赖 Core 的 storyboard 证明"这批代码能独立渲染"。不做：markdown/diff/代码高亮/全彩图标族（W2 随对话屏一起）、三处上游包触碰点的改写（W2）、与 Core 协议的任何对接（W2/W3）。

## 关键决策

### 1. 移植器 = 白名单闭包 + 单一文本变换 + 还原断言

`scripts/vendor_webui.ts` 从 seed 列表（26 个 primitive 入口）出发，只沿**相对** import 计算闭包；任何裸导入必须落在 `ALLOWED_EXTERNAL_MODULES`（react/react-dom/clsx）白名单里，否则**脚本失败**。这把"闭包意外伸到未 vendored 的上游包"变成构建期错误，而不是运行期缺模块。变换只有三条前缀规则（`--dsh-`→`--osa-`、`--dsw-`→`--osaw-`、`data-dsh-`→`data-osa-`），每个文件断言"还原前缀后与源字节完全相等"。任何超出声明变换的改动都会让 `--check` 失败——vendored 树因此不可能静默漂成 fork。

`data-dsh-` 也纳入变换（W0 只做了两个 CSS 前缀）：`focus.ts` 与 `base.css` 靠 `data-dsh-automatic-focus` 联动，两侧一起改名才不留 upstream 品牌残留；还原断言同时证明这个改名没有漏一侧。

### 2. 上游第三套前缀 `--ds-*` 故意不改

`base.css` 里的 `--ds-font-family-code`/`--ds-ease-in-out` 等是 token 表内部变量，没有消费者要求改名；扩大变换面只会增加风险。已在 vendored README 记录该决定。

### 3. 依赖只加两个，且都是 web 运行时本身

`react-dom`（Modal 的 portal 需要）与 `clsx`（组件内部使用）进 devDependencies；`react` 早已是依赖。没有引入 Vite——esbuild 已是 devDep，storyboard 用它构建（99KB JS / 74KB CSS，27ms）。

### 4. 法务与工具链豁免按既有惯例落地

上游 copyright notice 随 vendored 目录一起（现记录于 `webui/vendored/README.md`；原 `LICENSES/deepseek-harness/MIT.txt` 后并入根目录 `LICENSE.md`）；`webui/vendored/README.md` 记来源/用途/变换/未 vendored 清单/更新流程（对齐 `busybox_assets` 惯例）。`eslint` 与 `prettier` 都把 `webui/vendored/` 与 `webui/dist/` 列入豁免——格式化 vendored 代码会直接破坏还原断言，这是**必须**豁免而不是图省事。

### 5. "独立于 Core"用模块图证明，不用口头声明

storyboard 构建时开 `metafile`，测试断言 bundle 的输入图里 `src/` 模块数为 0、vendored 输入 >20，且产物 CSS 含 `--osa-`/`--osaw-` 而不含 `--dsh-`/`--dsw-`。另外 `src/architecture` 新增规则：`webui/**` 不得 import `src/`。

## 踩坑

- **`.prettierignore` 被覆盖**：我用 `cat >` 新建它，实际它已存在（忽略 `*.md`、`docs/`、`.opensac/`、生成文件）。覆盖后 `fmt:check` 突然报 80 个文件。已 `git checkout` 恢复并改为追加。教训：动仓库级忽略文件前先 `git status`。
- storyboard 首版凭直觉写 props（`Button variant="secondary"`、`HoverCard trigger=`、`Modal` 缺 `closeLabel`…），构建逐条报错后改成读 vendored 组件自己的 props。这其实是好事：storyboard 不包一层适配，props 变化直接表现为构建失败。

## 契约如何证明

`webui/storyboard_test.ts`（5 例）：`vendor_webui.ts --check` 字节级复检（上游缺失时该例会失败并提示 `OSA_VENDOR_SOURCE`，属环境依赖）；vendored 树无 upstream 前缀残留；vendored 闭包的外部依赖恰好是 {clsx, react, react-dom}；storyboard bundle 图无 `src/` 输入；产物 CSS 带新 token、无旧 token。

## 验证

- `npm run check` ✓；`lint` 0 errors（vendored/dist 已豁免）；`fmt:check` ✓；`test:architecture` 32/32。
- `npm run vendor:webui` / `--check` / `webui:storyboard` 均通过；`npm test` 2578 项全绿（除 `src/core` 既有 flaky）。
- 移植规模：62 个 primitive 文件（含 25 个 CSS Module）+ 7 份 token 表。

## 待续（W2 入口）

- markdown 链、DiffBlock/CodeCard、代码高亮、全彩图标族随对话屏 vendored，并改写三处上游包触碰点（`PathLabel`、`code-highlighting`、`markdown/highlight`）——届时同步扩 `ALLOWED_EXTERNAL_MODULES`。
- **[W2 必修] 事件映射表从 canonical 常量生成**：`sdk/` 导出 EventType 常量供前端 import，架构守卫加"前端禁裸事件号"检查（§12.3 发现一）。
- **[W2 设计点] WS 认证**：一次性短时效 ticket 换 WS session（§12.3 发现二）——W5 已实现。
- **[P2 前必验 → 现为 W2 前必验] 双身份/client-id 显式化**（§12.3 发现三）。
