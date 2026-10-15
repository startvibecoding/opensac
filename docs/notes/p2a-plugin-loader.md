# P2a — 仓外装载：SDK 契约 + PluginHost + trust + 守卫

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.4（发现/装载/声明叠加）、§6.5（权限与信任）、§6.6（版本协商）、§6.7（守卫规则 2/3）、§10.1 状态表 P2
- 涉及模块：新增 `sdk/plugin/`（公开契约）；`src/agentruntime/plugin/`（`manifest.ts`/`loader.ts`/`adapters.ts`/`plugin_scope.ts`/`plugin_host.ts`/`trust.ts`）；`src/architecture/guard.ts`（非字面 dynamic import 只允许 plugin loader）
- 状态：in-progress（装载半段完成；发现源、`opensac plugin` CLI、三入口接线在 P2b/c）

## 目标与边界

P2 要让**仓外代码**能进 Runtime。本切片只交付"装载"这一半：公开契约、manifest 校验、apiVersion 协商、trust 门、dynamic import、register 到既有 seam、以及可逆撤销。明确不做：发现源（global/project/settings 目录扫描）、`opensac plugin install/list/remove` CLI、把插件贡献接进 `SessionRuntime.BuildAgent`/registry 构造（P2b/c）。验收标准"fixture 插件经 TUI/CLI/ACP 三入口行为一致"属于接线之后，届时补跨入口契约测试。

## 关键决策

### 1. 契约窄到三个 seam，且工具形状复用既有公开桥

v1 白名单只有 tools / hooks / events（§11 风险 3："窄面比宽面活得久"）。插件工具直接就是 `sdk/agent` 的 `ExternalTool`——宿主侧已有评审过的 `ExternalToolAdapter` 把它适配成内部 `Tool`，因此插件工具自动获得系统提示 hints、参数解码、错误映射，**不引入第二套工具形状**。hook 只开 `beforeToolCall`/`beforeToolExecute` 两个点，且 context 投影是新建的窄对象 `{toolName, args}`（内部 context 绝不外流）。

### 2. 装载即信任，trust 检查放在唯一装载门上

`PluginHost.load()` 第一件事就是 trust 判定：非 builtin 且 id 不在 `<configDir>/plugins/allow.json` 里 → rejected，**不 import**。trust 文件只由将来的 `opensac plugin install` 显式写，发现逻辑永不隐式授权。损坏的 trust 文件按"全部不信任"处理（拒绝面大于信任面）。

### 3. 失败是可用性问题，不是所有权问题

import 失败、register 抛错、贡献非法（未声明的 hook 点、工具名撞车、返回值畸形）→ 记为 rejected + onError 回调，宿主继续服务。测试用"一个炸掉的插件之后另一个健康插件仍能装载"钉死这点。

### 4. 钩子只能加严：贡献节点恒在 CONTRIBUTED_RANK

`pluginHookNode` 产出 `rank: CONTRIBUTED_RANK` 的节点，与 adapter hook 同秩；内核节点（source policy、ownership fence）在 `KERNEL_RANK`，构造上不可被插件重排。插件 hook 抛错 → no-op（既不放松也不终止 Run）；返回值畸形或 reason 超 2000 字 → 抛错被 host 记为 rejected（绝不静默 coercion 成 allow/deny）。

### 5. 撤销跨 seam 一套语义，且工具撤销不依赖 Runtime 的 registry

`PluginScope` 用一个有序 entries 表记录三种 seam 的贡献，`release()` 逆序撤销。工具撤销的难点：贡献装到哪个 registry 是 Runtime 决定的，scope 不知道。解法是把"装到了哪些 registry、各装了哪些名字"记在**贡献对象自己身上**（`installed: Map<Registry, string[]>`），`release()` 无参调用即从所有装过的 registry 上摘除。事件观察者用 `attachEvents(hub)` 在 run 开始时挂到 hub，`detach` 句柄随之替换，单个 observer 的退订只摘它自己。

### 6. 守卫：非字面 dynamic import 只剩一个合法位置

`src/architecture` 新增规则：`src/agentruntime/plugin/**` 之外的生产代码出现非字面 dynamic import 即违规（Core 文件沿用其既有专项规则，不重复报）。这让"仓外装载只有一个门"成为静态事实，而不是口头约定。

## 契约如何证明

- `plugin_host_test.ts`（10 例，fixture 写在 /tmp 下、经 host 真实 import）：manifest 七类非法声明拒绝；apiVersion 越界在 import 前拒绝；未信任插件**不被 import**；fixture 插件的工具被装上、二次注册撞名被拒、release 后恰好摘除；插件 hook 节点与内核策略链拼接后，高危 bash 仍被内核 block 且插件节点未执行；向未声明的 hook 点贡献 → rejected；register 抛错 → rejected 且后续健康插件仍 active；entry 模块必须导出 register；事件观察者收到 canonical 流、shutdown 后全部摘除。
- `trust_test.ts`（4 例，隔离 OPENSAC_DIR）：无记录即全拒、授权/撤销幂等、文件落在 configDir 下、损坏记录全拒。
- `sdk/plugin/plugin_test.ts`（2 例）：API 版本常量 + 契约形状可编译使用（§6.6 的快照雏形）。
- 守卫用例：合成 adapter 用非字面 dynamic import 被拒；全树 `productionViolations` 清零（plugin loader 自身合规）。

## 验证

- `npm run check` ✓；`lint` 对本批文件零告警；`fmt:check` ✓。
- 焦点套件 16/16：plugin_host(10) + trust(4) + sdk plugin(2)。
- 回归面：`npm test` 2547/2547；`npm run test:architecture` 32/32。

## 待续（P2b/c 入口）

- **P2b 发现源**：global `<configDir>/plugins/<id>/`、project `<workDir>/.opensac/plugins/<id>/`、`settings.json` `plugins` 段；叠加顺序 = builtin → global → project → declared（后者可覆盖启用状态，不产生代码分叉）。
- **P2c 接线与 CLI**：`SessionRuntime` 持有 PluginHost，`buildRegistry` 传入 `host.toolContributions()`、`tool_hook_chains` 的 builder 接受贡献节点、run 开始时 `scope.attachEvents(hub)`；`opensac plugin install/list/remove`（写 trust、落盘包）；随后补 TUI/CLI/ACP 三入口同源契约测试。
- **P2 前必验**：§12.3 发现三的双身份/client-id 显式化（浏览器与多连接场景）。
- §6.5 的钩子超时未实现：v1 hook 是同步函数，超时需要 worker 隔离（§11 列为远期）；当前以返回值校验 + 体积上限兜底。
