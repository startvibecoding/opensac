# W2 — 对话屏（ChatView / 输入区 / 队列 / 草稿）

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2（Client model 层）、§12.3（W2 行）、§10.1 状态表 W2
- 涉及模块：新增 `webui/src/transcript.ts`、`webui/src/store.ts`、`webui/src/conversation-screen.tsx`、`webui/src/conversation_test.ts`、`webui/src/index.tsx`/`index.html`/`styles.css`；`webui/storyboard/index.tsx`（改为导出组件）、`scripts/build_webui_storyboard.ts`（入口改为 app）、`webui/storyboard_test.ts`（断言 app 模块进图、runtime 不进图）
- 状态：done（W3 拦截屏待续；markdown/diff/高亮族 vendored 为 W2 后续）

## 目标与边界

按 §12.3 的 W2 判据交付：ChatView + 输入区 + 消息队列 + 草稿，逐事件渲染；历史会话与进行中 Run **同源**。依赖方向按 §12.2：transport（`core-client.ts`）→ React-free store → 屏幕组件，组件只读快照。

## 关键决策

### 1. 行折叠是纯函数，历史与直播走同一条路

`transcript.ts` 把有序 canonical 帧折叠成行：`foldFrame`（直播一帧）/`foldFrames`（replay 一批）。同一条折叠逻辑同时服务 `run.events.replay` 的历史播种和 `run.event` 的直播——"与 TUI 同源"因此是结构性质，不是两条渲染路径的对齐。测试直接钉死：同一帧序列经 replay 与经直播得到相同的行。

### 2. 快照不可变，且折叠不污染旧快照

`foldFrame` 对 rows 做**结构化拷贝**（`rows.map(row => ({...row}))`）。第一版只拷数组，结果 delta 追加时改写了上一张快照的行对象——React 的 `useSyncExternalStore` 会读到被篡改的旧值。测试 `folding never mutates an earlier snapshot's rows` 钉死这点。

### 3. 终态有两种载体，都要处理

`run_finished` 外层帧**和** `agent_event` 内层携带 `EVENT_RUN_FINISHED` 都结束一个 run（后者是 `serializeAgentEvent` 的真实形状）。第一版只处理外层，测试立刻抓到：终态帧被静默忽略、`phase` 永远停在 running。现在两条路径都走 `applyTerminal`。

### 4. store 拥有会话/运行/队列/草稿，屏幕零 Core 知识

`ConversationStore` 管：开会话（`session.create`）、发送（运行中则入队，终态帧后自动 Drain 下一句）、取消、replay 播种、订阅直播。屏幕只调 `store.subscribe/getState/send/setDraft/cancel`。队列语义：运行中发送 → 入队并在终态后自动续发（测试覆盖）。

### 5. 路由：对话屏是默认，storyboard 退到 `#/storyboard`

`webui/src/index.tsx` 成为唯一入口；storyboard 从"自己挂载"改成导出 `<Storyboard/>` 组件。Core 端点/工作目录/（本地）密码从 `<meta>` 读，缺省用当前 origin——`opensac web` 同源伺服时零配置。

### 6. 助手文本按 pre-wrap 纯文本渲染

markdown 族（代码块/表格/公式）还没 vendored（W1 时故意留下，它们需要 katex/micromark）。屏幕如实按纯文本渲染并在注释/文档里声明，而不是假装有 markdown。工具行用 vendored 的 `CommandText`/`StateDot`/`DisclosureRow`/`Tag`/`Pill`/`TextShimmer`。

## 契约如何证明

`webui/src/conversation_test.ts`（13 例，无浏览器）：
- 行折叠：text delta 合成一行；直播保持 streaming、终态落 terminal 行；reasoning 与 text 分行；工具四事件合成一行（名字/参数/结果/失败态）；失败执行标记 failed；异 run 与旧 sequence 忽略；用户回合独立成行；**快照不被污染**。
- store：开会话→发送→直播折叠→终态；运行中发送入队且终态后自动续发；订阅者通知与退订；取消打中活动 run；replay 播种历史。

`webui/storyboard_test.ts`（+断言）：bundle 图里 `webui/src` 应用模块 ≥5、runtime `src/` 模块 0、vendored >20。

## 验证

- `npm run check` ✓；`lint` 0 errors（本批清零）；`fmt:check` ✓；`test:architecture` 32/32。
- 焦点套件 25/25（conversation 13 + core_client 4 + storyboard 5 + sdk events 3）。
- 回归面：`npm test` 2609/2609 全绿（本轮无 flaky）。
- bundle：126.3kb JS / 76.1kb CSS。

## 待续（W3 与 W2 后续）

- **W3 拦截屏**：Approval/Question 对话框（含 replay 恢复、first-response-wins、过期不复活）、retry/compaction 事件卡、plan 视图。屏幕已有 `approval_request`/`question_request` 分类与行类型，缺交互与 DecisionService 投影。
- markdown 链、DiffBlock/CodeCard、代码高亮、全彩图标族 vendored（含三处上游包触碰点改写），随后把助手文本换成真 markdown。
- WS 认证 ticket（§12.3 发现二）：W5 已实现（`core.ticket` + upgrade 消费），见 `w5-ws-ticket-and-packaging.md`。
