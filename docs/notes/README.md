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
| `p2-cordis-migration-bridge.md` | P2 | P2 包装载为 Cordis Fiber，贡献经 effect 撤销，删除自研 teardown 桥 |
| `p1b-agent-manager-hook-chain.md` | P1b | agent_manager 装配点迁入同一条链（跨入口共门） |
| `p1c-event-hub.md` | P1c | canonical 观察事件多播（只读总线与故障隔离） |
| `p1d-contributions-dogfood.md` | P1d | 命名贡献门（browser/ACP 内置 dogfood）与守卫新规则 |
| `p2a-plugin-loader.md` | P2a | 仓外装载：SDK 契约、PluginLoader、trust 与 dynamic-import 守卫 |
| `p2b-discovery-wiring.md` | P2b/c | 发现源三层叠加、`settings.json` `plugins` 段、贡献进 Runtime 的接线 |
| `w1-vendored-primitives.md` | W1 | dsh token/primitives vendored 移植与还原断言 |
| `w1.5-opensac-web-entry.md` | W1.5 | `opensac web`：WebUI 与 Core 同源伺服 |
| `w2a-sdk-events-client-identity.md` | W2a | SDK 事件词汇、client 身份双通道与 WebUI Core 客户端 |
| `w2-conversation-screen.md` | W2 | 对话屏：行折叠纯函数、React-free store、队列与草稿 |
| `w2b-markdown-chain.md` | W2b | markdown 链 vendored（含两个 dsh util 包与 React 进 bundle）与助手文本真 markdown |
| `w3-interception-screen.md` | W3 | 拦截屏：Core 决策投影面、两条答题路径汇合、每 run 恰一终态 |
| `w0-webui-vendor-spike.md` | W0 | dsh UI 剥壳 spike 与 Core 线契约实测发现 |
| `w5-ws-ticket-and-packaging.md` | W5 | 认证事件 socket 的一次性 ticket 与安装包 WebUI 分发 |
| `w4-shell-and-management.md` | W4 | WebUI 壳层：会话侧栏、设置/模型屏、`manage.plugins.list` 投影、前端类型检查进门；顺带修掉 replay 信封误读与 `mutators` 桥删除 |
| `decision-deadline-owner.md` | W3/W5 待续 | 待决 deadline 的唯一 owner：一个纯函数 resolver → RuntimeRun 铸 instant → durable 记录 → Core/TUI/WebUI 只做投影 |
| `plugin-hook-guards.md` | §6.5 | 插件钩子的 host 侧不变式：执行预算、上下文/返回体积上限、故障隔离与隔离后禁言 |
| `plugin-npm-channel.md` | §8/P3 | `opensac plugin install <npm-spec>`：npm 解析、`--ignore-scripts`、先校验后落盘再授信 |
| `p3-pilot-packages.md` | P3 | 模板包与两个试点插件的独立发布形状、诚实 skip 的契约测试、发布 bundle 驱动的 CI |
| `session-db-truncation.md` | bugfix | `sessions.db` 被写探针以 `"w"` 截断：0 字节主文件 + WAL 导致 `database disk image is malformed` |
| `webui-workdir-sidebar.md` | W4 follow-up | `opensac web` 把启动 cwd 注入入口文档；侧栏在新建会话/run 完成后刷新并选中 Core 铸出的 ID |
| `webui-prompt-attachments.md` | W4 follow-up | WebUI composer 经 `input.prepare` 暂存文件，`session.prompt` 带 `preparedInputs`；附件面板与 prompt 输入的边界 |
| `webui-dsh-theme.md` | W4 follow-up | 恢复 dsh 主题：`data-ds-dark-theme` boot 行、真实 `--osaw-*` token、app chrome 与 composer 卡片；发布包 stale copy 的注意事项 |
| `w6-dsh-screens-vendoring.md` | W6 | 把 dsh 屏幕级 CSS Modules（列框/侧栏/会话/composer/消息行/工具行/设置）整体 vendored 进来，壳层按上游 DOM 结构重建；顺带修掉直播帧 assistant 文本从未折叠（`isAgentEventFrame` 只看 payload） |
| `w7-builtin-plugin-projection.md` | W7 | 补上提案 §6.4 一直缺失的 builtin 发现层：`builtin.ts` 是唯一 owner，Core `plugins()` / `opensac plugin list` / WebUI 插件面板三处同源；enablement 必须读 Runtime 同一个 settings reader 或 capability 快照 |
| `builtin-provider-plugin.md` | builtin | 全部默认供应商收敛为默认启用的 `builtin:providers` 单行投影 |
| `builtin-browser-cron-plugins.md` | builtin | browser/cron 独立 builtin 插件身份与同源投影 |
| `builtin-runtime-capability-plugins.md` | builtin | plan/image-generation 命名贡献，artifact/skills Runtime 生命周期插件投影 |
| `builtin-context-skills-contributions.md` | builtin | context-files 只读 context 贡献与 skill_ref 工具贡献门 |
| `cordis-dsh-ecosystem.md` | Cordis 对齐 | 切换到 `@deepseek-ai/cordis@4.2`，支持 dsh 标准 Cordis 插件包（`dsh.bundle.patch`/`apply`/`inject`/`Config`），内置插件改为标准 Cordis 模块并挂到同一 PluginHost |
| `cordis-appearance-plugins.md` | 外观插件 | WebUI 外观契约与 `opensacAppearance` Cordis 服务、Core `manage.appearance.*` 投影/资源、稀疏 `settings.json` 选择、dsh 声明式主题适配与 dshmarket 未完成边界 |
| `dshmarket-catalog.md` | dshmarket | 只读目录发现层：`plugins.json` 解析/搜索/缓存、可选 URL/本地来源、Core `manage.dshmarket.*`、CLI `plugin search`，安装仍转发现有 `installPluginPackage` |
| `webui-dsh-plugins.md` | WebUI 兼容 | dsh `dsh.client` 包发现与受控 bundle 读取、浏览器 Cordis + lazy-CJS 模块表、slot 服务接线、插件状态投影；附带会话搜索与 fork |
| `web-tools.md` | 内置插件 | `web_search` / `web_fetch`：Web provider seam、HTTP fetch、DeepSeek 原生搜索、设置与 WebUI 卡片 |
| `webui-workspace-picker.md` | WebUI 功能 | 新建会话 workspace picker：Core `manage.workspace.browse` 目录投影、hero 工作区按钮、切换 workspace 的会话/侧栏/设置联动 |
| `webui-builtin-plugins.md` | WebUI 内置插件 | 参考 MothX WebUI 把 Cron/Experts/Skills/SkillHub/Knowledge/Stats/Providers/MCP/Env/Memory 拆成 `builtin:webui-*` 内置 Cordis 插件；含插件启停、多项目分组与同页并发会话（ConversationHub） |
| `compaction-subsystem.md` | 压缩子系统 | mothx 新压缩子系统移植：规划器/阈值目标比、场景模板、有界读取器、隔离子循环与 `builtin:compaction` 默认可关闭插件 |
| `approval-review-mode-convergence.md` | 审批审查 | mothx 执行模式收敛与 AI 审批审查移植进度：设置/Strict 守卫与布尔语义、grep 回退、沙盒 Git 收紧、审查生命周期、yolo/os 后续与 OS+Expert Team 校验；后台 AI 审批与 Core/TUI/ACP/print/WebUI 投影、只读 `/plan`（版本/确认/只读面/页脚/replay 防重授权）已完成；仅保留旧 `plan` 兼容与 legacy `AcpServer` 人工回调为已知待办 |
