# builtin-provider-plugin

- 日期：2026-12-14
- 关联：`docs/extension-points-map.md` 第 1 行、插件提案 §6.4 / §9
- 模块：`src/provider/builtin_plugin.ts`、`src/agentruntime/plugin/builtin.ts`
- 状态：done

## 决策

所有默认供应商 preset 归入一个编译期内置能力 `builtin:providers`，默认启用。`opensac plugin list`、Core `manage.plugins.list` 与 WebUI 因此只投影一行 provider 插件，不为 63 个 preset 发明 63 个生命周期。

`src/provider/builtin_plugin.ts` 是这一行的唯一 owner：稳定 id、builtin-only 的 `providers` seam、启用状态与 reason 都在这里；`builtinPlugins()` 只消费该描述符。默认 catalog 仍由 `src/config/provider_defaults.ts` 作为 settings 默认值 owner，插件通过 `builtinProviderIds()` 覆盖完整 catalog，测试钉住两者相等。

第三方 provider 插件不开放：公开 `sdk/plugin` 的 contribution kind 仍是 tools/hooks/events，避免绕过 `src/provider/factory`、凭据解析与 `src/provider/errors.ts` 的错误分类。
