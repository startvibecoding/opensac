# builtin-browser-cron-plugins

- 日期：2026-12-14
- 关联：`docs/extension-points-map.md` 第 2 / 9 行、插件提案 §6.4 / §7
- 模块：`src/browser/plugin.ts`、`src/cron/plugin.ts`、`src/agentruntime/plugin/builtin.ts`
- 状态：done

## 决策

browser 与 cron 的编译期能力各有独立 builtin 插件身份，不再把元数据散在 Runtime 投影里：

- `builtin:browser` 的 id 由 `src/browser/plugin.ts` 唯一拥有，`BROWSER_TOOL_CONTRIBUTION.id` 直接引用它，保证插件清单与 registry 贡献门不会漂移；启用语义仍是 session capability，默认关闭。
- `builtin:cron` 由 `src/cron/plugin.ts` 唯一拥有，默认启用。scheduler、SQLite store 与 manage projection 仍归 `src/cron`，执行仍走 `ExecutionRuntime` canonical Run；插件模块不创建第二个 timer、scheduler 或 Run 状态机。

`builtinPlugins()` 只消费两个描述符，Core `manage.plugins.list`、`opensac plugin list` 与 WebUI 继续同源。`cron` 是 builtin-only seam，不加入第三方 `sdk/plugin` 的 contribution kind。
