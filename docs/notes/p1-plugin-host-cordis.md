# p1-plugin-host-cordis

- 日期：2026-12-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.3 / §9 / §10.1
- 模块：`src/plugin/`、`sdk/plugin/`、`src/agentruntime/hook_chain.ts`
- 状态：done

## 决策

插件系统不再自研，直接使用 Cordis：

- `src/plugin/PluginHost` 持有一个根 `Context`；插件通过标准 `ctx.use()` 挂载，用 `inject` 声明依赖，用 `ctx.effect()` / `ctx.on()` 登记可逆副作用。
- OpenSAC 不做第二套 PluginScope / 依赖图 / 装载器。扩展点以 Cordis 服务暴露，当前是 `opensacHooks`。
- `sdk/plugin` 是仓外插件的公开面：重导出 Cordis 原语 + 定义 `HookNode`/`HookChainView`/`OpenSacHooksService`，并负责 `Context.opensacHooks` 的声明合并。
- `src/plugin/host.ts` 只导入 SDK 的服务类型，不再本地重复声明 `Context` 属性；否则两份声明合并会冲突。

## Hook 贡献的生命周期

`HookScope.contribute()` 内部调用 `ctx.effect()` 注册节点，并返回该 effect 的 disposer。插件侧再把 disposer 作为自己 `ctx.effect()` 的返回值提交：

```ts
ctx.effect(() => ctx.opensacHooks.contribute(HOOK_CHAIN_BEFORE_CALL, node))
```

两层 effect 各司其职：内层让 scope 能整体撤销，外层把撤销权绑定到插件 Fiber。Cordis 卸载插件时先移除贡献；`PluginHost.dispose()` 再统一 release scope 兜底。

## 内核秩不变

`KERNEL_RANK` 节点仍由 `installKernel()` 直接写入 slot，不经 contributor effect，因此插件卸载不会移除 source-policy/ownership-fence，也不能把贡献节点排到它们前面。Cordis 只承担组合与生命周期，不替代 `src/architecture` 对 Agent loop、执行、DAO/持久化的边界守卫。

## 验证

- `src/plugin/host_test.ts`：插件卸载撤销贡献、kernel 节点存活、host 卸载级联、缺依赖 Fiber 保持 PENDING。
- `sdk/plugin/plugin_test.ts`：公开常量和 `opensacHooks` 服务可 provide/lookup，且 SDK 不导入 `src/`。
- `src/agentruntime/hook_chain_test.ts`：既有 chain 顺序/可逆语义不变。
