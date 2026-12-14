# p2-cordis-migration-bridge

- 日期：2026-12-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.3 / §10.1
- 模块：`src/plugin/`、`src/agentruntime/plugin/`
- 状态：done

## 决策

P2 仓外包不再拥有自研生命周期。`src/plugin/PluginHost` 是唯一 Cordis 组合根；`src/agentruntime/plugin/PluginLoader` 只保留包边界职责：发现、manifest/apiVersion 协商、trust 门、dynamic import，以及把公开 `register(context)` 契约适配成一个 Cordis 组件。

每个包挂载为独立 Fiber，`PluginScope` 的工具、hook、observer 贡献全部经 `ctx.effect()` 登记。Fiber 卸载即按 LIFO 撤销贡献；register 抛错时 Cordis 自动回滚该 Fiber 已登记的 effect。`PluginLoader.release()` / `shutdown()` 只等待 Fiber 与组合根 dispose，不再维护第二套 teardown 栈。

事件 observer 保留每个 run hub 的 detach handle，避免同一插件观察多个 run 时覆盖前一个订阅。Core 与 ACP 在关闭 Runtime 后统一等待插件组合根 shutdown。

## 验收

- `plugin_loader_test.ts`：register 部分贡献后抛错不回漏；同 id reload 撤销旧 Fiber 并装配新 Fiber；release/shutdown 幂等。
- `plugin_wiring_test.ts` / `three_entry_test.ts`：工具、内核秩之后的 hook、canonical observer 在三入口投影上保持等价。
- `src/architecture`：禁止 `src/plugin/` 之外再定义 `PluginHost`，禁止 P2 loader 自建 Cordis `Context`。
