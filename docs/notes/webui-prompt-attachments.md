# WebUI prompt 附件（input.prepare → preparedInputs）

- 日期：2026-10-18
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2 第 5 条（附件/工件走 Runtime 契约）；AGENTS.md「One input/content path」
- 涉及模块：`webui/src/core-client.ts`、`webui/src/store.ts`、`webui/src/conversation-screen.tsx`、`webui/src/styles.css`、`webui/src/conversation_test.ts`、`webui/src/management.e2e_test.ts`
- 状态：done

## 背景

WebUI 的附件面板走 `attachment.store/list/fetch`，那是 Runtime 的附件/工件仓库；它不会把文件送进模型输入。浏览器虽然能上传，composer 发送的却只有 `text`，所以 agent 看不到用户刚选的文件。

Core 已有唯一正确的输入门：

1. `input.prepare`：adapter 把 `name`、`mediaType`、`contentBase64` 交给 Runtime，Runtime 把资源落到会话输入目录并返回不透明的 `PreparedInput`；
2. `session.prompt`：把这些 `preparedInputs` 原样带回，Runtime 用它们构造用户消息。

## 实现

- `CoreClient.prepareInput()` 调 `input.prepare`；`CoreClient.prompt()` 增加可选 `preparedInputs`。
- `ConversationStore` 新增 `attachments: CorePreparedInput[]` 与 `attach()` / `removeAttachment()`：
  - `attach()` 在会话尚未打开时先 `open()`，然后只把字节、文件名、mediaType 交给 transport；不构造 provider content，也不接触存储路径。
  - `send()` 把当前 attachments 一起传给 `#startRun`；Core 接受 prompt 后才清空，失败时保留以便重试。
  - 切换/新建会话会清空 pending attachments（资源属于那个会话的意图）。
- composer 增加 `Attach` 按钮与多选 file input；文件用 `FileReader.readAsDataURL` 读成 base64，按选择顺序逐个 `attach()`。已暂存的文件显示为可移除 chip。
- 运行中禁用 Attach，避免把附件挂到已排队但尚未发送的文本上；队列仍只是文本。

## 契约如何证明

- `webui/src/conversation_test.ts`：
  - attach 会先打开 Core 会话，`prepareInput` 收到同一个 sessionId；
  - `send` 把 `preparedInputs` 放进 prompt，Core 接受后清空；
  - 移除后不会出现在 prompt 里。
- `webui/src/management.e2e_test.ts` 新增真实 Core 用例：浏览器 store 暂存一个 `text/plain` 文件 → 发送 → run 完成 → durable user turn 含用户文本，pending attachments 清空。
- Core 侧既有 `input.prepare` / `preparedInputs` 契约测试继续覆盖 Runtime 物化与消息构造。

## 边界

- 附件面板的 `attachment.*` 仓库与 prompt 输入资源仍是两条语义：前者是会话文件/工件，后者是本次输入。上传到附件面板不会自动进入下一次 prompt。
- 队列中的 prompt 不携带附件；运行中 Attach 被禁用，避免隐式绑定到错误的队列项。
- 浏览器内没有文档解析/缩略图；媒体类型由 `File.type` 提供，Runtime 决定 image/file/audio/video 的处理。
