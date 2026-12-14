# docs/notes — 实施开发笔记

本目录存放**已开工切片的代码级记录**：设计取舍、等价性证明手法、踩坑与修复。它比 `docs/proposal/`（立场与阶段计划）更细，比提交信息更持久。

约定：

- 文件名 `<切片-id>-<主题>.md`，小写连字符（如 `p1-hook-chain.md`、`w0-webui-vendor-spike.md`）。
- 每篇顶部一行元信息：日期、关联提案章节、涉及模块、状态（done / in-progress / superseded-by:<file>）。
- 只记**决策与其理由**，不复述代码；引用符号/文件用路径而非贴大段源码。
- 提案进度总览在 `docs/proposal/everything-is-a-plugin-proposal.md` §10.1；本目录是其下方的细节层。
- 双语：这些是实现内部笔记，默认中文；若某结论会成为对外契约，再同步进 `docs/extension-points-map.md` 或提案正文的英文对照处。

当前索引：

| 文件 | 切片 | 主题 |
|---|---|---|
| `p1-hook-chain.md` | P1a | 工具钩子链与可逆注册的设计与等价性证明 |
| `p1-plugin-host-cordis.md` | P1a-2 | Cordis PluginHost、公开插件 SDK 与 effect 生命周期 |
| `w0-webui-vendor-spike.md` | W0 | dsh UI 剥壳 spike 与 Core 线契约实测发现 |
