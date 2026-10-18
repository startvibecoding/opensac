# W4 — WebUI 壳层与管理面（会话侧栏、设置屏、插件投影）

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2.6（管理面）、§12.3（W4 行与发现三）、§10.1（P2 收尾）
- 涉及模块：新增 `webui/src/{session-store,settings-store,session-sidebar,settings-screen}.ts*`、`webui/src/management.e2e_test.ts`、`webui/tsconfig.json`、`webui/types/css-modules.d.ts`；`webui/src/{core-client,store,transcript,index,conversation-screen,styles.css}`；`src/core/{runtime,runtime_host,dispatcher}`、`src/cli/core.ts`、`src/acp/server.ts`；`src/agentruntime/registry.ts`
- 状态：done

## 目标与边界

W4 是 §12.3 的最后一块：会话列表/侧栏、设置/模型选择，以及 §12.2.6 点名的管理面（providers/settings/MCP/skills/plugins 的 CRUD 在 Core 协议上补齐方法族）。边界沿用前三屏：**浏览器只经 Core 协议驱动这些面**，不读 `settings.json`、不碰 `sessions.db`、不建第二个 run 状态机。

## 关键决策

### 1. 管理面的插件一档是新方法，且"列表不 import 任何包"

Core 原有 `manage.*` 面覆盖 settings/providers/mcp/skills/env/cron/stats/experts/knowledge-bases，唯独缺 plugins。新增 `manage.plugins.list`，形状与 `opensac plugin list` 一致：**发现 + 信任 + 启用状态**，由 `CoreRuntimeHost.plugins()` 投影，扩展 handler 只是转发（`pluginProjection` 由 `src/cli/core.ts` 从 runtime host 注入，与既有的 `setSessionSkill` 惰性闭包同一手法）。

`loaded` 只在**已有常驻会话**持有该插件时为真：投影读会话 runtime 的 `pluginSnapshot()`，绝不为了列表去 import 一个包——这与 CLI `list` 的安全契约是同一条（盘上有坏包/恶意包时列表必须仍可用）。被拒插件记 `reason`（例如 "plugin is not trusted"），用户看到的是"怎么修"而不是空行。

### 2. 侧栏的"新建会话"不是写操作

`session.listPersisted`/`session.open`/`session.delete` 之外没有 create 按钮：Core 在**首个 prompt 被接受时**才铸持久身份，所以侧栏的 New 只把选择清空（`selectNew()`）。选择态变化由壳层驱动 conversation store：空选择 → `startNew()`（释放当前会话的订阅/队列/决策后 `open()` 铸新身份），非空选择 → `resume(sessionId)`。注意"只清选择"不够——`open()` 对已有 sessionId 直接早退，第一版就是这么写的，点 New 画面不会变；`startNew()` 先把自己清空再走 `open()`，并有测试钉死"上一个会话什么都不剩"。

### 3. 恢复会话走 `session.transcript`，并且折叠进**同一套行模型**

resume 的输入是持久分支的 `{role, text}[]`（TUI resume  reprint 用的同一投影），不是 run 事件。为它单写一个渲染器就是 §12.2.3 禁止的分叉，所以 `transcript.ts` 增加 `withDurableTurns`：把 turn 折成普通 `user_text`/`assistant_text` 行，空 turn（纯工具调用的那轮）不产空行。

顺带暴露一个真 bug：`#startRun` 原来用 `emptyTranscript()` 起新 turn，**resume 后一发 prompt 就把刚重印的历史抹掉**。改为 `beginTurn`（保留既有行、只重置 run 作用域的 identity/cursor/pending）+ `rekeyTurn`（prompt 被接受后把占位 runId 换成正身份），新 turn 落在历史下面。

### 4. 设置写入是稀疏补丁，渲染的是 Core 回答的文档

`settings.update` 的 `updates` 只放被改的字段（模型 = `{defaultProvider, defaultModel}`，模式 = `{defaultMode}`）；屏幕渲染的是 Core 返回的**刷新后 effective 文档**，不是本地乐观值——项目级 settings.json 可以覆盖全局补丁，显示"我以为写进去了"会比显示真相更糟。

### 5. 前端类型检查进门（`webui/tsconfig.json` + `npm run check`）

W1.5 起 `webui/` 就不在根 tsconfig 的 include 里，前端只有测试没有类型检查。本切片补上第二工程：`jsx: react-jsx`（根工程是给 Ink 的 classic，两者不能共用）、`paths` 把两个上游 dsh 包 alias 到 vendored 副本（与 `scripts/webui_build.ts` 的 alias 同源）、`types/css-modules.d.ts` 声明 `*.module.css`（不改 vendored 文件），`npm run check` 改为两个工程都跑。

它当场抓出真缺陷：`index.tsx` 从 `react-dom` 导入 `createRoot`（React 18 只在 `react-dom/client` 导出它，浏览器加载即崩）、storyboard/conversation-screen 一批与 vendored primitives 现行 props 不符的用法（`Button variant="secondary"`、`CommandText` 缺 `label`、`ConnectionIndicator` 缺标签组、`InlineEditor` 缺 onSave/onCancel、`SegmentedControl` 缺 `label`、`SegmentedTabs` 缺 id/panelId、`ImageLightbox` labels 形状错）、以及测试里 `FakeTransport`/`DecisionTransport` 的签名不合接口。 vendored 树**不**纳入（上游字节级断言 + 自有 tsconfig 的产物），只查 `src/` 与 `storyboard/`。

**e2e 文件归根工程**：两个"用 WebUI 自己的客户端打真 Core"的测试（`core_client.e2e_test.ts`、`management.e2e_test.ts`）要 import `src/core/server.ts`，于是把 Runtime 源码拖进前端工程——而 Runtime 依赖 `Promise.withResolvers`（ES2024）与 Node 的 `ReadableStream`（可异步迭代），与浏览器工程的 lib 不是一套。处理方式是按文件名分工而不是降级前端 lib：`*.e2e_test.ts` 由 `webui/tsconfig.json` exclude、由根工程 include 检查（与 `src/core/decision_surface_test.ts` 反向 import WebUI 客户端的既有先例同一方向），前端工程只查前端自己的源码与单测。

### 6. e2e 抓到的第二个真 bug：`CoreClient.replay` 把裸数组当信封

`webui/src/management.e2e_test.ts` 用 WebUI 自己的客户端打真 Core（建会话→prompt→列表→transcript→resume→settings 补丁→插件投影→删除）。第一轮就跑不出终态：run 在 prompt 返回后、socket 首帧前就结束了，而 catch-up 的 replay 读到空——因为 `replay()` 读的是 `result.events`，Core 回答的是**裸帧数组**。W5 记的"变异步后补 replay 追平"因此对真 Core 一直无效。改为 `asArray()`（裸数组优先，信封形状也接受，便于 Core 长信封时不破前端），`listSessions`/`transcript`/`modelCatalog` 同法规格化。

## 契约如何证明

- `session_store_test.ts`（6 例）：列表投影 Core 行；select/selectNew 不产生任何写；delete 走 Core 且删当前会话时回落为空选择；401 → 密码提示而非失败；delete 失败保留行并报错；订阅者在反订阅后停通知而 store 仍可用。
- `settings_store_test.ts`（7 例）：文档/目录/插件三者一起投影；模型变更是一个稀疏补丁且渲染刷新后的文档；模式变更只补 `defaultMode`；未信任插件投影为 not loaded + reason；无该方法的 Core 只是没有插件面板（不报错）；401 时读写都是密码提示且未发生写；catalog 失败不殃及文档可读。
- `conversation_test.ts` 增补（4 例）：resume 重印持久对话；resume 后的下一个 prompt 是新 run 且**历史保留**；历史读不到仍可发 prompt；`startNew()` 释放上一个会话（空 transcript、空 runId、订阅关闭）。
- `management.e2e_test.ts`（2 例，真 Core + 真 HTTP + 真 WS）：上面第 6 点的全链路；以及"装上并信任的插件被投影为 loaded、未信任的可见但 not loaded"。
- 回归：`src/core/*_test.ts` 238/238、`test:architecture` 32/32、`webui/**/*_test.ts` 64/64。

## 收尾：`mutators` 过渡桥删除

P1d 给它定的 removal condition 是"最后一个内部调用者迁完且无 allowlist 使用者时删除"。生产侧早已归零（ACP 改走 `acpToolContributions()`），只剩 `session_runtime_test` 一处在验证它。W4 按条件删除 `RegistryMutator`、`RegistryPolicy.mutators` 与应用循环，守卫消息改为"匿名 registry mutators were removed; contribute named RegistryContributions instead"（静态规则保留，防止字段被改回来），`extension-points-map.md` 第 2 行与提案 §7/P1d 行同步。

## 待续（2026-10-15 复核后更新）

- §6.5 的 host 侧不变式已落地（`src/agentruntime/plugin/guard.ts`），但**不可中断的同步死循环**仍需 worker/subprocess 隔离，仍列远期（§11 风险 1 同一条）。
- npm 分发通道已打通（`opensac plugin install <npm-spec>`）；模板仓/试点插件/CI 契约测试仍是 P3 剩余项。
- WebUI 的附件上传/拉取/工件投影已补上（`attachment.store`/`list`/`fetch` + `webui/src/attachment-{store,panel}.tsx`，e2e 打穿真 Core）。仍无：会话重命名/fork——它们要先在 Core 协议上有对应方法族，不宜在 adapter 里造。
- WebUI 启动工作目录注入到入口文档、侧栏在新建会话/run 完成后刷新已落地（`webui-workdir-sidebar.md`）；浏览器内的工作目录选择器仍未做。
- WebUI composer 已能经 `input.prepare` 暂存文件并随 prompt 发送（`webui-prompt-attachments.md`）；附件面板仍只是会话文件/工件仓库，不会自动进入下一次 prompt。
- WebUI 已恢复 dsh palette 与 app chrome（`webui-dsh-theme.md`）：boot 行设置 `data-ds-dark-theme`，样式改用真实 `--osaw-*` token；主题偏好仍固定跟随系统。
