# WebUI 迁移 dsh 屏幕级样式与结构（W6）

- 日期：2026-10-18
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.1/§12.3（"搬皮不搬骨"：展示层整体来自 dsh，接口按 opensac Core 协议重新对接）
- 涉及模块：`scripts/vendor_webui.ts`、`scripts/webui_build.ts`、`webui/vendored/{chrome,screens}/`、`webui/src/{index.tsx,styles.ts,app.css,shell/*,attachment-panel.tsx}`、`sdk/events/types.ts`
- 状态：done

## 现象与根因

此前 WebUI 只 vendored 了 dsh 的 **token 表 + 原子 primitive**，壳层（列框、侧栏、会话头、composer 卡、消息行、工具行、设置面板）是**手写 CSS 近似** dsh 的规则和 token（`docs/notes/webui-dsh-theme.md` 的"剩余"一节已注明）。结果是两边"完全不一致"：布局细节（76px 会话头、内容轴、列拖拽、rail 折叠、hero chrome）全靠在本地手抄，无法与上游逐像素对齐。

## 修复：把屏幕级样式也纳入 vendoring

原则不变——**只搬皮**。dsh 的 TSX 是 Cordis/slot 装配、store 契约是 dsh Host 的，不能整份 fork；但它的 **CSS Modules 就是"皮"**，可以直接复制。于是：

1. `scripts/vendor_webui.ts` 新增 `SCREEN_STYLE_ROOTS` + `SCREEN_STYLE_MAP`：把 `ui-layout`、`ui-sidebar`、`ui-conversation`、`ui-chat`、`ui-tool`、`ui-workspace`、`ui-settings-general`、`ui-theme`、`ui-attachment`、`ui-approval` 的 **33 份屏幕级 CSS Module** vendored 到 `webui/vendored/screens/`；外壳 chrome sheet `ui-web/base.css` vendored 到 `webui/vendored/chrome/`；`ChatView.module.css` 引用的 `running-whale@2x.png` 作为**二进制资产**一并复制（新增 base64 存储 + 字节级校验路径）。
2. `webui/src/shell/*` 按上游 **同样的 DOM 结构与 class 名**重建壳层（`AppFrame`、`SidebarRoot`、`ConversationRoot` 头/滚动体/composer seat、`ChatView` 列、`MessageItem` 气泡、`ReasoningRow`、`ToolRow` 的 IN/OUT 卡、`ApprovalPanel`、`SettingsRoot` 面板）。样式表是复制的，class 名是上游的，只有驱动它的状态换成 OpenSAC 的 store。手写的 `webui/src/styles.css`（约 500 行近似 CSS）与四个旧屏幕组件删除。
3. 二进制资产在 esbuild 里以 `dataurl` 内联（保持 bundle 自包含，不散落资源文件）。
4. 顺带把工具结果卡 primitive（`TerminalBlock`/`ReadBlock`/`SearchBlock`/`WebBlock`/`JsonBlock`/`Toast`）纳入 vendored 闭包，为后续按工具类型分发预留。**当前尚未接线**：`shell/conversation.tsx` 的 `ToolRow` 仍渲染自己的 IN/OUT 卡，这些 primitive 暂时没有消费者；接线时需要用它们替换本地 IN/OUT 渲染，而不是让第二套卡片并行。

## 附带修复：直播帧的 assistant 文本从未折叠

驱动截图核对时发现迁移后的对话屏直播分支为空。根因在投影层：Core 给实时帧打的 `eventType` 是语义标签（`text_delta` / `thinking_delta` / `run_finished` / 其余 `agent_event`，见 `src/core/runtime_host.ts` `coreEventType`），而 `sdk/events` 的 `isAgentEventFrame` 只接受 `"agent_event"`，于是 `text_delta` 帧内嵌的 canonical `payload.agentEvent` 被整个丢弃。

修法（一处、SDK 层）：`isAgentEventFrame` 改为**只认 payload 里的 `agentEvent`**，不看帧标签；`CoreRuntimeEventFrame.eventType` 由闭合三值联合放宽为 `string`（它是 Core 的路由标签，会随 runtime 增长，本就不是封闭集合）。canonical 事件永远走 `payload.agentEvent`。`sdk/events/events_test.ts` 增加"`text_delta` 标签的帧仍能读出内嵌事件"一例。

这条是**既有 bug**，不是本次迁移引入；只是它让迁移后的屏表现为空，才在核对时暴露。

## 契约如何证明

- `webui/storyboard_test.ts`：vendored 树逐字节匹配上游（含新 screens/chrome/二进制）、无上游 token 前缀、闭包只 import 受审外部模块、bundle 无 `src/`、无裸 specifier、`--osa-*` token 到位。
- 截图核对（Chrome CDP，真 Core + WebSocket）：暗/亮两色下 `body` 取色为 dsh 的 `rgb(21,21,23)`/`rgb(255,255,255)`，内容字体栈为 dsh 的 `--dsw-font-family`，composer 卡 radius 28px；会话屏渲染出右侧用户气泡、折叠的 reasoning、真 markdown（标题/加粗/白底 shiki 代码卡）；设置面板渲染出 800×800 面板 + 188px 导航 rail + Appearance 立方 + mode 选择器——与 dsh 客户端同款 chrome。

## 注意：发布包里的 WebUI 是另一份副本（同 `webui-dsh-theme.md`）

`opensac web` 从已安装 bundle 启动时优先解析 `dist/node/webui/dist`。改了 `webui/src/**` 后需重跑 `npm run webui:storyboard` 再 `make node-build`（或 `npm run install:cli`），否则浏览器拿到的仍是旧副本。

## 剩余

- 直接套用上游**完整 TSX**（而非仅其 CSS 与 DOM 结构）仍不可行：那需要 dsh 的 Cordis slots 装配与 Host store 契约，与本仓"接口归 opensac"的方向冲突（§12.1）。当前是"皮=affirmed copy of CSS+DOM，骨=opensac Core 协议"的最近距离。
- 会话行尚只投影 Core 的 `session.listPersisted` 字段；dsh 的多级 tree/搜索/分组需要 Core 侧更多投影，属后续 W 切片。
