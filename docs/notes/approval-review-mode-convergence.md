# approval-review-mode-convergence

- 日期：2026-12-18
- 关联：mothx `b3e14cec` / `8a370b79` / `48755596`（执行模式收敛与 AI 审批审查）
- 模块：`src/config/settings.ts`、`src/config/mod.ts`、`src/config/settings_test.ts`、`src/tui/dialogs.ts`
- 状态：in-progress

## 已完成

- **旧配置保留人工审批**：`parseExistingGlobalSettings` 在解析已有全局 `settings.json` 前把 `approval.aiAutoReview` 预置为 `false`，因此旧文件缺少该字段时不会被默认值静默开启 AI 代审；新安装仍由 `defaultSettings()` 给出 `true`。
- **稀疏文件种子**：`saveGlobalSettingsPatch()` 在 `settings.json` 尚不存在时写入 `approval.aiAutoReview: true`，避免“首次设置编辑”生成的文件被旧配置规则误判为人工审批。
- **Strict 迁移守卫**：`validateSandboxLevelChange()` 拒绝新建 `strict`（仅在已有配置已是 `strict` 时保留），供 Core 应用设置/设置补丁路径调用。
- **TUI 默认页展示**：`/settings` 的 Defaults 页面始终显示 `approval.aiAutoReview`，展示与切换统一使用 `=== true` / `!== true` 语义；approval 页暂时保留同一开关以兼容既有导航。
- **测试**：`src/config/settings_test.ts` 新增旧全局配置缺少 `aiAutoReview` 时保持关闭的回归测试。

## 待继续

- `src/core/runtime_host.ts`：接入 `validateSandboxLevelChange`，修正 `settingsView` 的布尔展示语义。
- 沙盒 Git 授权收紧：bwrap/mac 的 scope 校验、denied 路径冲突拒绝、worktree git 写路径，以及 `git_paths.ts` 的 `lstat` 失败处理。
- 工具路径策略：`src/tools/grep.ts` 正则超时 fallback 漏传文件访问检查。
- 审批审查生命周期：decision 预约/接管、`reviewAttempt` 审计、超时与取消分类、后台审查意图、审批 ID 唯一性。
- Core/TUI/ACP/CLI print 的后台 AI 审批与 F2 接管投影，以及只读 `/plan` 工作流。
