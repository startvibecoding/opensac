# approval-review-mode-convergence

- 日期：2026-12-18
- 关联：mothx `b3e14cec` / `8a370b79` / `48755596`（执行模式收敛与 AI 审批审查）
- 模块：`src/config/settings.ts`、`src/config/mod.ts`、`src/config/settings_test.ts`、`src/tui/dialogs.ts`；本轮追加 `src/agentruntime/*`、`src/agent/agent.ts`、`src/core/*`、`src/cron/*`、`src/session/knowledge_bases.ts`、`src/cli/*`、`src/tui/*`、`webui/src/*`
- 状态：in-progress

## 已完成

- **旧配置保留人工审批**：`parseExistingGlobalSettings` 在解析已有全局 `settings.json` 前把 `approval.aiAutoReview` 预置为 `false`，因此旧文件缺少该字段时不会被默认值静默开启 AI 代审；新安装仍由 `defaultSettings()` 给出 `true`。
- **稀疏文件种子**：`saveGlobalSettingsPatch()` 在 `settings.json` 尚不存在时写入 `approval.aiAutoReview: true`，避免“首次设置编辑”生成的文件被旧配置规则误判为人工审批。
- **Strict 迁移守卫**：`validateSandboxLevelChange()` 拒绝新建 `strict`（仅在已有配置已是 `strict` 时保留），供 Core 应用设置/设置补丁路径调用。
- **TUI 默认页展示**：`/settings` 的 Defaults 页面始终显示 `approval.aiAutoReview`，展示与切换统一使用 `=== true` / `!== true` 语义；approval 页随后也统一为显式 `=== true` 语义。
- **测试**：`src/config/settings_test.ts` 新增旧全局配置缺少 `aiAutoReview` 时保持关闭的回归测试。

### yolo/os 正常执行收敛（2026-12-18 追加）

- **入口 source 跨恢复保留**：`session.open` 增加可选 `source`（Core 协议、`CoreClient` 自动重开、TUI/print/ACP/cron/WebUI 都声明自己的 source）；新增交互源 `web`。理由：Core 重启后冷重建会话不能退回 host 默认的空 source，否则 `yolo`/`os` 会被当成 unattended 触发高危 bash 硬守卫，成员等待与 run 记录也会丢失入口身份。空 source 的 fail-closed 语义保留。
- **显式沙盒下的 Git 写路径**：step-wise bash classifier 不再只限 agent 模式；`yolo`/`os` 在显式沙盒开启时自动获得与审批一致的 one-shot Git write scope，黑名单 git 命令仍回落到 `needsApproval`。理由：`protectGit` 只读挂载不能在没有审批层的模式里静默阻断常规 `git add/commit`；agent 模式的显式审批流程不变。
- **stale fallback 不再误伤**：`resolveRunSandbox` 仅在显式 sandbox enabled 或 agent 模式时把 None 升为 Standard，历史 `manager.fallbackError()` 不再算作当前沙盒请求。否则关闭沙盒后 yolo/os 仍会被 `sandboxError` 拦掉 bash。
- **OS 模式配套收敛**：cron 接受 `os` 模式（Core 校验、cron tool、WebUI 菜单同步）；知识库模式拒绝 `os`，WebUI 不再提供该选项。理由：cron 是 unattended 但可只靠 bash；知识库 librarian/indexer 的工具过滤不含 bash，OS 模式会让其工具集为空。
- **验证**：`npm run check`、`lint`、`fmt:check`、`test:architecture`；新增/更新 yolo/os Git scope、stale fallback、source 透传、cron os、知识库 os 拒绝、调度器与 TUI/Core 服务测试。

### 审查待办收口（2026-12-18 第二轮）

- **Core 设置边界对齐**：`src/core/runtime_host.ts` 的 `manage.settings.patch` 与 `manage.application.patch` 接入 `validateSandboxLevelChange`（拒绝新建 `strict`、保留既有 `strict`）；`settingsView` 的 `aiAutoReview` 改为 `=== true`，TUI approval 页与 WebUI 设置页同步为显式布尔语义；新增回归测试。
- **工具路径策略**：`src/tools/grep.ts` 正则超时回退的字面量扫描复用同一个 `checkFileAccess` 谓词；新增“被拒绝文件在回退扫描中仍被跳过”的测试。
- **沙盒 Git 授权收紧**：`src/sandbox/git_paths.ts` 仅对 `NotFound` 容忍缺失（其它 `lstat` 失败 fail-closed），worktree 写路径补齐共享 `config`/`packed-refs` 与 `objects`/`refs`/`logs`，`protectedGitPaths` 纳入共享 common 目录，并新增 `verifiedGitWritePaths` 拒绝 Git 写路径与显式 denied 路径重叠；`bwrap`/`mac` 的 `gitWriteScope` 与 `wrapCommandWithGitAccess` 都校验审批时的 scope 未变化，Mac 同时把 worktree Git 路径加入可写 profile；新增 `git_paths_test.ts` 覆盖 lstat 失败、worktree 路径、denied 冲突与 bwrap/mac scope 校验。
- **审批审查生命周期**：`DecisionService` 新增单次 `reserveApprovalReview` 预约、接管撤销与 `reviewAttempt` 审计；`resolveWith` 校验审查审计归属/价值语义并拒绝过期或陈旧审查，手工接管保留 pending 并记录 `manual_takeover`；`reviewApproval` 区分审查超时（`review_timeout`）与外部取消（决策记 `cancelled`），并接入预约/接管流程；审批 ID 追加随机后缀保证跨 agent/跨重建唯一；后台 Responses 请求在提交新消息或从历史恢复时维护审查意图；新增生命周期与后台意图测试。
- **yolo/os 后续项**：`SessionRuntime.setExpert`、`setConfigOption` 与 `buildAgent` 全路径拒绝“OS 模式 + Expert Team”（`buildAgent` 覆盖持久化/恢复绕过）；Core `session.config.set` 真正经共享策略校验并持久化模式，`session.open` 对已驻留会话执行 entry source 重绑；TUI `setMode`/`cycleMode` 在 Core 拒绝时回滚本地模式；agent 模式 `git_access` 通过后复查 `bashBlacklist`；CLI/TUI 帮助文案不再列出 `plan` 模式；新增相应测试。
- **后台 AI 审批与核心投影**：审查由事件驱动，Core 拥有预约/竞态/接管/审计/通知；TUI 非模态审查页脚与 F2 接管保留草稿；ACP bridge 转发审查通知、声明能力并映射接管方法；CLI print 在后台审查进行中不误报人工审批失败；新增对应测试。

### 后台 AI 审批与接管投影（2026-12-19）

- **事件驱动态**：`SessionRuntime.BuildAgent` 与共享 `AgentManager` 不再注入自动 `approvalReview` 回调；Agent 一律发出 `EVENT_TOOL_APPROVAL_REQUEST`，由 Runtime/适配器启动后台审查与竞态处理，审查失败/超时/不可用均直接拒绝，不回退人工等待。
- **Core 后台审查与生命周期**：`src/core/runtime_host.ts` 在审批事件处注册 `withApprovalTarget` 决策、预约并运行 `runtime.prepareApprovalReview`，广播 `approval.review`（`reviewing`/`approved`/`denied`/`unavailable`）单向通知，竞态处理审查结果、人工答复、截止时间、接管与运行取消；接管时写入 `reviewAttempt` 审计并再发同一 requestId 的 `approval.request` 进入人工面板。`src/core/runtime_protocol.ts` 新增 `approval.review.takeover` 与 `approval.review` 通知名，`CoreClient` 事件连接转发通知，`CoreRuntimeHost`/dispatcher/CLI Core 贯穿接管 RPC。
- **TUI 投影**：`TUIService` 新增可选 `onApprovalReview`/`takeOverApprovalReview`；`core_service` 订阅 Core 通知并调用接管 RPC；`AppController` 维护非模态 `reviewingApprovals`，收到同 id 人工决策时清除；`tui_shell` 显示 `approval.reviewing` 页脚并在无浮层时用 F2 接管，保留输入草稿；`keys.ts` 解析 SS3 `ESC O Q` 与 CSI `ESC[12~`（含参数）。
- **ACP 投影**：生产 ACP bridge 转发 Core `approval.review` 通知为 `_opensac/session_event` 的 `approval_review` 事件，新增 `opensac/approval/takeover` → `approval.review.takeover` 映射，并在 initialize 的 `_meta` 中声明 `approvalReview`/`approvalTakeover` 能力；直接 `AcpServer` 的 feature 列表同步加入两项。
- **CLI print 投影**：`root_print` 订阅 `approval.review`，审查中的审批事件不再被当作“print 模式要求人工批准”失败，而是等待 Core 完成审查；人工审批路径保持原失败语义并继续 unattended 拒绝。
- **测试**：`approval_review_test` 改为适配器式审查 harness；`runtime_host_test` 覆盖允许、审查失败关闭与接管转人工；TUI service/shell/keys 覆盖非模态状态、F2 保留草稿与接管；ACP bridge/bridge_client/bridge_protocol/bridge_extensions 覆盖通知、接管与能力声明；`print_test` 覆盖审查中审批事件不误失败。

### 只读 `/plan` 与剩余投影收口（2026-12-19）

- **规划回合模型**：新增 `src/agentruntime/planning.ts`；`provider.Message`、`sdk/agent/types.ts` 与 `agent/bridge.ts` / `bootstrap/provider_bridge.ts` 增加并透传 `planVersion` / `planPolicy` / `planMode`；规划解析器提供历史窗口、规划版本、SHA-256 策略指纹、确认绑定与 stale/权限变更拒绝对话、OS 无只读 shell 提示、中英文规划页脚；`latestPlanVersion` 兼容已提交终态 durable Run。
- **Agent 只读面**：Agent 新增 `PlanningResolver` 与 `planning` / `backgroundPlan`，循环在规划回合过滤为 `read`/`ls`/`find`/`grep`/`plan`/`question`（hosted 工具剔除），追加规划提示与页脚，持久化规划元数据；replay（`submitted=false`）禁止直接确认执行；后台 Responses 请求与 `executeBackgroundToolCall` 同样按规划面限制；`agentruntime/planning_test.ts` 覆盖版本重载、策略变更、OS 提示、replay 防重授权、只读工具面与后台阻挡。
- **Core/TUI 接入**：`SessionRuntime.BuildAgent` 与 `AgentManager` 注入共享规划解析器；Core 在 hydration 前同步 reload manager，保证确认绑定看到已提交历史；TUI `/plan` 加入命令提示与中英文文案，提交路径将规划请求作为 prompt 而不是 slash command；`/systeminit` 对只读旧 `plan` 会话返回只读拒绝而不是隐式切换模式。
- **OS + Expert Team 边角**：TUI 在 `/expert bind` 与 `/expert switch` fork 前本地校验目标专家类型，OS 模式拒绝 team 且不调用 Core形成空分叉；新增对应测试。
- **WebUI 审查投影**：WebUI `core-client.ts` 解析 `approval.review` 通知并提供 `onApprovalReview` / `takeOverApprovalReview`；`store.ts` 维护非模态审查状态并对人工接管发出 RPC，收到人工 decision 时清除；`conversation.tsx` 渲染审查中状态与 Take over 按钮；Core 接管时额外广播 `manual` 状态。
- **直接 AcpServer 旧路径补齐**：`src/acp/server.ts` 的 `requestPermissionContext` 在传入父 Agent 且启用 AI 审查时，通过 `withApprovalTarget` / `prepareApprovalReview` 启动后台审查，广播 `_opensac/session_event` 的 `approval_review` 状态；审查失败/不可用直接拒绝，不退回人工等待；新增 `handleApprovalTakeover` 与 `approvalTakeovers` 接管钩子，接管时持久化 `reviewAttempt` 并发送同一 requestId 的 `session/request_permission`，`replayPendingDecisionRequests` 对带 `reviewAttempt` 的待决审批补发 `manual` 状态；`handlePrompt` 将当前父 Agent 传入审批路径；`/systeminit` 改为只读会话直接返回 -32602（提示选择可写模式），并按 effectiveMode 是否为 Agent 选择交互/自动提示词，不再把旧 plan 模式隐式升级为 agent；`prompt_test.ts` 新增审查允许、无效审查拒绝、接管转人工与只读 `/systeminit` 拒绝测试。

## 待继续

- 旧 `plan` 模式仅作为显式迁移桥保留在 `src/agentruntime/source.ts` 的 `MODE_PLAN`（拥有者：Runtime source/mode resolver；移除条件：持久化会话与 workflow 定义不再产出 `plan` 后删除该模式及相关分支）；新调用方继续使用 `/plan` prompt 规划或显式工具白名单，不做破坏性删除以免破坏既有持久化会话。
- 已知测试观察：`production Core compact runs as an event-only run` 在本次改动前即因 mock provider 未输出 `submit_checkpoint` 而失败，与本切片无关。

