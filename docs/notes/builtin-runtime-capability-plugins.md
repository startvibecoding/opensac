# builtin-runtime-capability-plugins

- 日期：2026-12-14
- 关联：`docs/extension-points-map.md` 第 2 / 5 / 14 行、插件提案 §6.4 / §7
- 模块：`src/tools/plan.ts`、`src/tools/image_generation.ts`、`src/agentruntime/artifact_plugin.ts`、`src/skills/plugin.ts`
- 状态：done

## 决策

继续把剩余内置能力收敛到稳定插件身份：

- `builtin:plan-tool` 与 `builtin:image-generation` 是工具插件，分别通过 `PLAN_TOOL_CONTRIBUTION` 和 `createImageGenerationContribution(settings)` 走唯一 `RegistryContribution` 门；启用语义仍读同一 settings reader。
- `builtin:artifact` 与 `builtin:skills` 是 builtin-only 生命周期插件投影。artifact 的 intake/storage/replay/expiry/delivery 仍归 `src/agentruntime`，skills 的发现/校验/覆盖/提示装配仍归 `src/skills`；插件模块不复制资源 owner。

`builtinPlugins()` 只消费各模块描述符，Core/CLI/WebUI 继续同源。第三方 `sdk/plugin` 的 contribution kind 仍限于 tools/hooks/events，`artifacts` 与 `skills` 不对外开放。
