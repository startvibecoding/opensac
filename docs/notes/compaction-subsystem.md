# compaction-subsystem

- 日期：2026-12-16
- 关联：压缩子系统迭代（参考 mothx 新压缩子系统）；`docs/extension-points-map.md` #25
- 模块：`src/context/compaction.ts`、`src/context/compaction_reader.ts`、`src/agent/compaction_checkpoint.ts`、`src/agent/isolated_turn.ts`、`src/context/compaction_plugin.ts`、`src/context/compaction_contribution.ts`
- 状态：done

## 唯一归属与行为

- **内置默认开启插件**：`builtin:compaction` 以标准 Cordis 模块挂在唯一 `PluginHost`，经 `opensacCapabilities` 的可逆 effect 注册 `compaction` 贡献；管理投影在 `builtinPlugins()` 同一行读取 `isCompactionEnabled(settings)`（默认 true，`settings.json compaction.enabled=false` 显式关闭）。
- **策略解析**：`CompactionContribution.resolve(settings)` 拥有 settings → Agent `CompactionSettings` 的映射；`SessionRuntime.compactionSettings` / `createAgentManager` / factory 运行期更新都走同一贡献，不在 adapter 里重算默认值。
- **规划**：`planCompaction()` 按 `threshold` 触发、`targetRatio` 目标预算，`recentBudget()` 在 `keepRecentTokens=0` 时按模型窗口自动取尾，`completeBoundaries()` 保证不切散 tool-call/result 组；当前用户消息可 `pinnedUser` 跨 tool 组保留。
- **总结隔离**：摘要请求在独立 child Agent loop 中运行，只带 `submit_checkpoint`（超预算时再加 `context_read`/`context_search`），通过 `IsolatedTurnPolicy` 强制 `toolChoice=required`、`suppressConversation`，每轮先校验后执行；失败时以 system-injected 反馈重试，最后给出 `CompactionReadingBudgetError`。父 Agent 的 prompt/tools/history 不受影响。
- **有界自适应阅读**：`CompactionReader` 输出概览/分页/搜索（UTF-8 字节偏移与续读标记），`newCheckpointReading()` 给子循环分配读预算与 turns；后续读/搜索必须给完整 notes，且提交前必须读完未展示的 user 文本。
- **提交原子性**：`Agent.commitCompaction()` 校验边界、禁止不缩小的摘要、检测并发历史变化，并将 `pinnedUserEntryId` 随 canonical compaction entry 持久化；`replay.ts` 与 `fork.ts` 重放/重映射该边界。
- **设置面**：`compaction.threshold`（默认 0.65）与 `compaction.targetRatio`（默认 0.35）加入 schema、稀疏解析、Core 应用视图/补丁校验和 TUI 设置对话框；`compaction.template` 默认 `auto`，按最近对话自动选 review/debug/architecture/task/team/research/code/conversation 场景。
- **验证**：`src/context/compaction_subsystem_test.ts` 覆盖规划器、场景模板、读取器与预算回退；`src/agent/compaction_checkpoint_test.ts` 覆盖隔离提交、读预算耗尽、自适应读取、父回合不受影响、提交拒绝增长/陈旧历史与 pinned-user 重放/fork。