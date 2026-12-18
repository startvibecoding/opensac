# approval-review-mode-convergence

- 日期：2026-12-18
- 关联：mothx `b3e14cec` / `8a370b79` / `48755596`（执行模式收敛与 AI 审批审查）
- 模块：`src/config/settings.ts`、`src/config/mod.ts`、`src/config/settings_test.ts`、`src/tui/dialogs.ts`；本轮追加 `src/agentruntime/*`、`src/agent/agent.ts`、`src/core/*`、`src/cron/*`、`src/session/knowledge_bases.ts`、`src/cli/*`、`src/tui/*`、`webui/src/*`
- 状态：in-progress

## 已完成

- **旧配置保留人工审批**：`parseExistingGlobalSettings` 在解析已有全局 `settings.json` 前把 `approval.aiAutoReview` 预置为 `false`，因此旧文件缺少该字段时不会被默认值静默开启 AI 代审；新安装仍由 `defaultSettings()` 给出 `true`。
- **稀疏文件种子**：`saveGlobalSettingsPatch()` 在 `settings.json` 尚不存在时写入 `approval.aiAutoReview: true`，避免“首次设置编辑”生成的文件被旧配置规则误判为人工审批。
- **Strict 迁移守卫**：`validateSandboxLevelChange()` 拒绝新建 `strict`（仅在已有配置已是 `strict` 时保留），供 Core 应用设置/设置补丁路径调用。
- **TUI 默认页展示**：`/settings` 的 Defaults 页面始终显示 `approval.aiAutoReview`，展示与切换统一使用 `=== true` / `!== true` 语义；approval 页暂时保留同一开关以兼容既有导航。
- **测试**：`src/config/settings_test.ts` 新增旧全局配置缺少 `aiAutoReview` 时保持关闭的回归测试。

### yolo/os 正常执行收敛（2026-12-18 追加）

- **入口 source 跨恢复保留**：`session.open` 增加可选 `source`（Core 协议、`CoreClient` 自动重开、TUI/print/ACP/cron/WebUI 都声明自己的 source）；新增交互源 `web`。理由：Core 重启后冷重建会话不能退回 host 默认的空 source，否则 `yolo`/`os` 会被当成 unattended 触发高危 bash 硬守卫，成员等待与 run 记录也会丢失入口身份。空 source 的 fail-closed 语义保留。
- **显式沙盒下的 Git 写路径**：step-wise bash classifier 不再只限 agent 模式；`yolo`/`os` 在显式沙盒开启时自动获得与审批一致的 one-shot Git write scope，黑名单 git 命令仍回落到 `needsApproval`。理由：`protectGit` 只读挂载不能在没有审批层的模式里静默阻断常规 `git add/commit`；agent 模式的显式审批流程不变。
- **stale fallback 不再误伤**：`resolveRunSandbox` 仅在显式 sandbox enabled 或 agent 模式时把 None 升为 Standard，历史 `manager.fallbackError()` 不再算作当前沙盒请求。否则关闭沙盒后 yolo/os 仍会被 `sandboxError` 拦掉 bash。
- **OS 模式配套收敛**：cron 接受 `os` 模式（Core 校验、cron tool、WebUI 菜单同步）；知识库模式拒绝 `os`，WebUI 不再提供该选项。理由：cron 是 unattended 但可只靠 bash；知识库 librarian/indexer 的工具过滤不含 bash，OS 模式会让其工具集为空。
- **验证**：`npm run check`、`lint`、`fmt:check`、`test:architecture`；新增/更新 yolo/os Git scope、stale fallback、source 透传、cron os、知识库 os 拒绝、调度器与 TUI/Core 服务测试。

## 待继续

- `src/core/runtime_host.ts`：接入 `validateSandboxLevelChange`，修正 `settingsView` 的布尔展示语义。
- 沙盒 Git 授权收紧：bwrap/mac 的 scope 校验、denied 路径冲突拒绝、worktree git 写路径，以及 `git_paths.ts` 的 `lstat` 失败处理。
- 工具路径策略：`src/tools/grep.ts` 正则超时 fallback 漏传文件访问检查。
- 审批审查生命周期：decision 预约/接管、`reviewAttempt` 审计、超时与取消分类、后台审查意图、审批 ID 唯一性。
- Core/TUI/ACP/CLI print 的后台 AI 审批与 F2 接管投影，以及只读 `/plan` 工作流。
- `yolo`/`os` 后续项：OS 模式与 Expert Team 的全路径校验（含 `setExpert`、TUI 本地 mode 回滚与 `buildAgent`）、已驻留会话 `session.open` 的 source 重绑、Core 接入 `validateSandboxLevelChange` 与 `settingsView` 布尔语义对齐、agent 模式 git_access 通过后复查 `bashBlacklist`、以及仍列出 `plan` 的 CLI/TUI 文案。
- 已知测试观察：`production Core compact runs as an event-only run` 在本次改动前即因 mock provider 未输出 `submit_checkpoint` 而失败，与本切片无关。
