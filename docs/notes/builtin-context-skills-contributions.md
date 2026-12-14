# builtin-context-skills-contributions

- 日期：2026-12-14
- 关联：`docs/extension-points-map.md` 第 4 / 5 行、插件提案 §6.4 / §7
- 模块：`src/contextfiles/contribution.ts`、`src/contextfiles/plugin.ts`、`src/tools/skill_ref.ts`
- 状态：done

## 决策

context-files 与 skill_ref 从直接调用迁到统一贡献门：

- `builtin:context-files` 经 `ContextContribution` 贡献只读 extra context。发现/读取仍归 `src/contextfiles`，prompt、session、Agent loop 仍归 Runtime；`buildContextContributions()` 按注册顺序拼接，保持旧文本契约。
- `builtin:skills` 的 `skill_ref` 工具经 `createSkillRefContribution()` 注册/撤销，id 与 `SKILLS_PLUGIN_ID` 同源。skills manager 的发现、校验、覆盖与提示装配不变。

两都仍是 builtin-only seam，第三方 `sdk/plugin` 不新增 context/skills contribution kind。
