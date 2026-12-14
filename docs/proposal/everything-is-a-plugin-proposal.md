# 万物皆插件：OpenSAC 内置插件保留 + 多仓第三方插件落地方案

- 状态：设计提案
- 日期：2026-10-14
- 参考：deepseek-harness「一切皆插件」架构（`docs/architecture.zh.md`、`docs/capability-seams.zh.md`、Cordis 微内核讨论）
- 适用范围：`src/agentruntime`、`sdk/`、`src/bootstrap`、`src/config`、`src/architecture`、CLI/TUI/ACP 入口、`docs/`
- 关联提案：`docs/proposal/opensac-core-runtime-design.md`（单一 Core 进程）、`docs/proposal/opensac-core-acp-bridge-design.md`
- 修订（2026-12-14）：**插件系统不再自研，直接采用 Cordis**。`src/plugin/PluginHost` 持有根 `Context`，插件通过 `ctx.plugin()` 挂载、用 `inject` 声明依赖、用 `ctx.effect()`/`ctx.on()` 注册可逆副作用；OpenSAC 只提供扩展点服务（`opensacHooks`、`opensacCapabilities`），不实现第二套注册/生命周期/依赖图。
- 修订（2026-12-15）：主机 Cordis 对齐 dsh 生态的 `@deepseek-ai/cordis@4.2`；除 `opensac` manifest 外，`PluginLoader` 也装载 dsh 标准 Cordis 插件包（`dsh.bundle.patch` 行 + `name`/`inject`/`Config`/`apply`，或 `Service` 子类，缺服务保持 pending）；仓库内置插件同样以标准 Cordis 模块导出并挂到同一个 `PluginHost`。

## 1. 背景与立场

deepseek-harness 的「一切皆插件」由五条纪律支撑：事件即扩展点、能力 seam（Definition/Provider/Consumer 三件套）、注册是可逆副作用、入口差异是声明式叠加而非代码分叉、无需要打补丁的特权内核。OpenSAC 的现有哲学（One core, many projections / Policy, not forks / 静态架构守卫）与其中三条高度同构，但当前扩展面是**仓内源码级**的：loop、decision、compaction、attachment、持久化对仓外代码不可达，第三方只能经 MCP 和 skills 扩展工具内容与提示词。

本方案的立场一句话：

> **现有组件保留为 monorepo 内的"内置插件"，新的可选能力以多仓"第三方插件"形式发布；插件系统直接使用 Cordis，由 `src/plugin/PluginHost` 装配根 `Context`，OpenSAC 只定义扩展点服务与内核边界。**

采用 Cordis 的理由：

1. 可逆副作用、依赖驱动的加载/卸载、热重载已经由框架在结构上保证，自研 `PluginScope` 只会重复实现且更容易漏清理；
2. Cordis 的 `inject` 声明把"插件何时可用"变成运行时契约，不需要入口自己编排加载顺序；
3. 现有架构守卫（`src/architecture`）继续负责 OpenSAC 的内核边界（Agent loop、执行/持久化、DAO 方向），Cordis 只负责组合与生命周期，两者职责不重叠；
4. 第三方插件可以直接使用标准 Cordis 插件形态（函数/对象/Service），无需学习 OpenSAC 私有插件 API。

内核边界不变：Agent loop、`ExecutionRuntime`、source/policy 解析与持久化仍是 OpenSAC kernel，不可由插件替换；插件只能通过文档化的扩展点服务贡献行为（见 §9）。

## 2. 目标

1. 把 `src/agentruntime` 已有的隐形 seam（tool hooks、`RegistryMutator`、`tool_fence`、`execution_admission`、compaction）**正规化为一个公开插件 API**；
2. 现有组件**不移动目录、不改行为**，但按"内置插件"的标准接入同一注册机制（dogfood：内置与第三方走同一扇门）；
3. 第三方插件仓只依赖 `opensac` 发布的类型/SDK 包，通过 `package.json` 的 `opensac` manifest 字段声明能力，运行时经 ESM 动态 `import()` 装载；
4. 注册是**可逆副作用**：插件卸载（reload、禁用、shutdown）时其全部工具/hook/命令注册被逆序撤销；
5. 入口差异继续走 `ResolveSource`/`ResolvePolicy`，插件启用状态是其输入之一，不在 adapter 里出现插件代码分支；
6. 架构守卫升级：插件是**唯一合法的仓外扩展通道**，任何绕过 host 注册的旁路都被静态拒绝。

## 3. 非目标

见 §9。

## 4. 核心概念映射（dsh → OpenSAC）

| dsh 概念 | OpenSAC 对应 | 现状 |
|---|---|---|
| `ctx.tools` 注册表 | `src/tools/tool.ts` `Registry` + `agentruntime.buildRegistry` | 已有，仅仓内可达 |
| waterfall 事件 `tools/pre-execute` 等 | `agent.Config.beforeToolCall/beforeToolExecute/afterToolCall` | 已有钩子，但每 session 单一函数，非多播可扩展 |
| `agent/pre-step`、`agent/request` | 尚无（loop 内部固定流程） | P1 增设只读事件，不开改写 |
| LLM 适配器注册 `ctx.llm` | `src/provider/factory` | 已有，仓内 |
| profile / bundle 叠加 | `settings.json` + `ResolveSource` + 新增 `plugins` 层 | 部分，见 §6.4 |
| 可逆卸载 | `SessionRuntime.Shutdown`（集中清理，无 per-provider 撤销） | 需新建 PluginScope |
| 能力 seam 三件套 | 提案中以 `sdk/plugin` Definition + host Provider + 插件 Consumer 落实 | 本方案产物 |
| 模型可见即已记录 | canonical Run / `sessions.db` / RunStore | 已对齐，插件注入内容必须过它 |

结论：OpenSAC 的插件主机**一半已经存在**，缺的是公开契约（`sdk/plugin`）、多播事件总线、可逆注册范围和仓外装载器。

## 5. 总体架构

```text
                    ┌───────────────────────────────────────────┐
                    │              opensac core (单进程)          │
  第三方插件 (多仓)  │  ┌─────────────────────────────────────┐  │
  ┌───────────┐     │  │        src/agentruntime             │  │
  │ npm:      │import│  │  PluginLoader ── Cordis Fiber/Scope  │  │
  │ opensac-* ├─────┼─▶│    │            每包 effect / 卸载撤销   │  │
  └───────────┘ ESM │  │    ├─ EventHub (多播 hook 总线)      │  │
                    │  │    ├─ ToolRegistry 贡献              │  │
  内置插件 (本仓)    │  │    ├─ CommandRegistry 贡献           │  │
  src/browser ──────┼─▶│    └─ 权限/信任检查                   │  │
  src/mcp   ────────┼──│  └──────────────┬────────────────────┘  │
  src/skills ───────┼──┘                 │ 同一扇门               │
  (声明式,不变)      │            Agent Core / SessionRuntime     │
                    │        (one construction / execution path) │
                    └───────────────────────────────────────────┘
```

要点：内置插件和第三方插件**汇聚到同一个 PluginHost 注册面**。区别只在装载来源（静态 import vs 动态 `import()`）与信任级别（内置默认可信，第三方需显式安装 + 首次信任确认）。

## 6. 设计

### 6.1 公开契约：`sdk/plugin/`

新增 `sdk/plugin/`（公开 SDK 边界，不得 import `src/`），插件作者只依赖它：

```ts
// sdk/plugin/mod.ts（草案）
export interface OpenSACPlugin {
  id: string;                      // 唯一 ID，manifest 中声明并与之一致
  apiVersion: number;              // 与 host 协商，见 §6.6
  setup?(api: PluginApi): void | Promise<void>;   // 同步注册期
  teardown?(ctx: PluginTeardownCtx): Promise<void>; // 可逆卸载
}

export interface PluginApi {
  tools: ToolContributionApi;      // register/deregister，带 scope 校验
  commands: CommandContributionApi;// slash 命令（如 /speedtest 的插件化形态）
  hooks: HookApi;                  // 订阅事件（§6.2），返回 unsubscribe
  config: PluginConfigApi;         // 命名空间化的 settings 读写（仅本插件命名空间）
  logger: PluginLogger;
}
```

v1 **不提供**的 API：直接构造 Agent、访问 `sessions.db`/DAO、改写 provider 请求、替换 loop、注册 LLM 适配器（这些留在仓内，见 §9）。

host 侧实现放 `src/agentruntime/plugin/`：`plugin_host.ts`、`plugin_scope.ts`、`event_hub.ts`、`loader.ts`。`src/architecture` 守卫把 `src/agentruntime/plugin/**` 视为与 `runtime_host.ts` 同级的审阅边界。

### 6.2 事件即扩展点：EventHub 多播

把现有单一函数钩子升级为多播总线，语义分层对齐 dsh 的三个事件域：

1. **观察事件（只读，永久开）**：canonical `CoreRuntimeEvent` 词汇（`src/agentruntime/events.ts`）的订阅投影。插件可渲染、统计、审计，**不可**改写；
2. **拦截钩子（waterfall，白名单开放）**：
   - `beforeToolCall` / `beforeToolExecute` / `afterToolCall`：现有 `agent.Config` 三钩子改为 EventHub 上的串行瀑布，插件按声明顺序依次获得 `next()` 委托权；`tool_fence` 作为内核级首节点保留在链首（所有权栅栏不可被插件绕过或重排）；
   - `decision/preview`（审批/提问策略附加判断，只可加严不可放松——沙箱、allow 规则、高危命令保护的"forced yolo 不绕过安全"同一原则）；
   - `compaction/request`（可选：插件贡献提示片段或裁剪策略，P2 再开）；
3. **持久事实**：插件若要向模型注入可见内容，**唯一通道**是走 Runtime 输入契约（`src/agentruntime/input.ts`）产生带来源标记的输入，经 `ExecutionRuntime` 落 canonical Run——即"模型可见即已记录"。钩子返回值设大小/超时上限，超限视为 no-op 并记录。

### 6.3 注册是可逆副作用：Cordis effect

每个激活插件运行在自己的 Cordis Fiber 中。所有贡献都通过框架登记：

- `ctx.on(...)` 事件监听、`ctx.plugin(...)` 子插件在 Fiber 卸载时自动移除；
- 自定义资源（定时器、连接、钩子节点）放进 `ctx.effect()`：setup 返回 disposer，卸载时逆序调用；
- OpenSAC 扩展点服务（如 `ctx.opensacHooks`）返回 disposer；插件把它作为 `ctx.effect()` 的返回值提交，即可由 Cordis 托管；
- Core/ACP 在 SessionRuntime 关闭后 await `PluginLoader.shutdown()`，由 `src/plugin/PluginHost` 统一卸载所有 Fiber，保持幂等 shutdown 契约；
- Fiber 卸载后旧服务/工具引用失效，查找返回明确的 "plugin not loaded" 语义，而不是静默 undefined。

配置热重载（settings 中禁用/启用插件）只允许在 **idle session** 上生效（对齐 expert 绑定"仅 idle 可切换"规则）；运行中 Run 固定使用启动时的插件快照，并把该快照记入 Run 记录（可复现）。

### 6.4 发现、装载与声明式叠加

装载来源（优先级 = 叠加层序，后者可覆盖前者的启用状态，不产生代码分叉）：

1. **内置**：静态编译进 bundle，在 `src/bootstrap` 里注册到 PluginHost（`src/browser`、`vibe-browser` skill 等首批 dogfood，见 §7）；
2. **全局**：`~/.opensac/plugins/<id>/`（`opensac plugin install <npm-spec>` 落盘，或手工放置）；
3. **项目**：`<workDir>/.opensac/plugins/`；
4. **声明**：`settings.json` 新增 `plugins` 数组段（`{ id, path?, enabled, api? }`），保存走 `SaveGlobalSettingsPatch`。

manifest 放 `package.json` 的 `opensac` 字段（对齐 dsh 的 `dsh` 字段做法，但只用于声明不做 patch）：

```json
{
  "name": "@acme/opensac-search",
  "opensac": {
    "id": "acme.search",
    "entry": "./dist/plugin.js",
    "apiVersion": 1,
    "contributes": ["tools", "hooks"],
    "hooks": ["beforeToolExecute"],
    "engines": { "opensac": ">=0.x" }
  }
}
```

装载用 Node ESM 动态 `import()`（file URL 绝对路径，bundle 外部依赖解析不受影响，与发布包从 `node_modules` 解析 `ink`/`react` 同机制）。加载失败 = 可用性问题：记录、跳过、不阻断 core 启动（对齐"瞬态失败不是所有权丢失"的可靠性基调）。

### 6.5 权限与信任

- 安装即授权声明：首次启用某插件时，在 CLI/TUI 显示其 manifest `contributes`/`hooks`，用户确认后写入 `~/.opensac/plugins/allow.json` 风格的信任记录（复用现有 allow 机制形态）；
- 插件是**进程内代码**，v1 信任模型等价于"你 npm install 的东西"：只接受用户显式安装；不提供不可信沙箱承诺（那属于 worker/subprocess 隔离，列为远期，见 §10）；
- 强制不变式（host 侧检查，不信任插件自律）：钩子超时（默认 5s，可配置）与返回体积上限；`tool_fence` 与高危命令保护在钩子链首/链尾不可被插件摘除；插件不可注册与内置工具同名的 ID 除非显式 `override` 声明且被确认。

### 6.6 版本与兼容性

- `apiVersion` 整数协商：host 声明支持的区间，插件声明所需版本；不匹配 = 拒绝装载并给出可读错误；
- 公开面从 `sdk/plugin` 走 semver；未稳定能力先落 `experimental.*` 命名空间，`doctor` 子命令列出已加载插件及通道；
- 每次发布前跑 API 快照测试（`sdk/plugin` 导出面），破坏性变更必须走提案（本仓惯例）。

### 6.7 守卫与测试演进

`src/architecture` 新增静态规则：

1. `sdk/` 不得 import `src/`（已有）；`sdk/plugin/` 是插件契约唯一出处；
2. 生产代码中除 `src/agentruntime/plugin/**` 外不得动态 `import()` 用户路径（堵旁路装载）；
3. 钩子链不得绕过 `tool_fence`（fence 节点注册位置静态固定）；
4. TUI/CLI/ACP 不得 import 任何插件实现或 PluginHost 实现细节，只能经 Core/TUIService 投影启用状态。

跨入口契约测试扩展：安装一个 fixture 插件后，证明 TUI、CLI、ACP 三条路径的 canonical 事件、Run 归属与插件贡献行为一致（输入/工件契约测试的既有模式）。

## 7. 内置组件的"插件化"边界（不搬家，只换门）

现有组件**不移动目录、不改公共行为**。收敛动作限于：

1. `src/browser` 工具注册、`RegistryPolicy.mutators` 的各处使用点：改为向 PluginHost 贡献（mutators 过渡桥按 removal condition 已于 W4 删除，字段与调用点一并移除，守卫改为拒绝重新引入）；
2. `agent.Config` 三钩子改为 EventHub 消费方；`tool_fence`、`execution_admission`、decision 超时策略等内核政策保持在链固定位置，标注为"内核节点，不对第三方开放重排"；
3. MCP、skills、experts **保持现有独立机制**（它们是声明式/协议式扩展，已解决自己的问题），不强行塞进 PluginHost——插件 API 学的是 seam 纪律，不是"一切机制物理归一"。

dogfood 判定标准：内置功能的接入代码与第三方插件接入代码除装载来源外无可观察差异，才算"同一扇门"成立。

## 8. 多仓第三方插件工作流

- **模板仓**：`opensac-plugin-template`（TS + `sdk/plugin` 类型 + manifest + vitest/`node:test` 契约测试），插件 CI 用发布版 `opensac-installer` 跑 host 契约测试；
- **分发**：npm（话题标签 `opensac-plugin`，对齐 dsh 的 `dsh-plugin`），`opensac plugin install/remove/list/update` 管理；安装写盘 + 信任确认，不自动执行 postinstall 之外的逻辑；
- **仓库纪律**：插件仓不受本仓 AGENTS.md 约束，但违反 host 不变式（超时、绕过）的行为由 host 兜底拒绝；官方对插件的兼容承诺只到 `apiVersion`；
- **试点**（P2 之后择一验证多仓链路）：搜索类工具（`web_search` 提供方）、图像生成/发布 artifact resolver、以及 `speedtest` 这类独立能力——优先挑**不需要碰 loop 与持久化**的纯工具贡献者。

## 9. 非目标（Cordis 负责组合，不负责替换内核）

1. **loop 可替换**：Agent loop 与 `ExecutionRuntime` 是内核，不对任何插件开放替换或改写；dsh 的"agent-loop 也是插件"服务于多产品形态实验，OpenSAC 的对应需求由 ResolvePolicy 满足；
2. **不用 Cordis 替代 OpenSAC 内核边界**：Cordis 负责插件组合、依赖与生命周期；Agent 构造/执行、DAO/SQL、canonical 事件与 Run 持久化仍由 `src/architecture` 守卫。插件启用层来自 `plugins` 配置（§6.4），可 dump（`opensac plugin list --json`）即可审计；
3. **替换持久化/事件词汇**：`sessions.db`、RunStore、canonical 事件语义唯一，插件只能贡献输入与观察输出；
4. **provider 适配器插件化**：供应商行为收敛在 `src/provider/vendor_*.ts` 的现有纪律内，暂不开放（防止凭据处理与错误分类被旁路）；
5. **不可信沙箱执行**：v1 插件是进程内受信代码，不提供"运行任意用户代码"的安全承诺（远期见 §10）。

## 10. 分阶段落地

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 文档化归属** | `docs/` 增加「新行为归属位置」映射表（目标→机制，仿 dsh）；AGENTS.md 引用之 | 表覆盖 loop 全部固定扩展位；评审通过 |
| **P1 内核 seam 正规化** | `PluginHost` 在根 Cordis `Context` 上装配扩展点服务；hook 贡献改为 `ctx.effect`；`src/browser`、mutators 使用点接入；架构守卫新规则落地 | 跨入口契约测试 + Cordis 卸载撤销测试 + fence 不可绕测试 |
| **P2 仓外装载** | `sdk/plugin/` 公开面与 apiVersion；Cordis 插件模块动态 import；`settings.json` `plugins` 段；`opensac plugin install/list/remove`；信任确认 | 本地 fixture 插件（仓外路径 import）经 TUI/CLI/ACP 三入口行为一致 |
| **P3 多仓生态** | 模板仓 + npm 发布；1–2 个真实试点插件迁出本仓；插件契约测试进 CI（用发布版） | 试点插件不修改本仓代码即可独立发版 |
| **P4 收敛（可选/远期）** | 非核心仓内能力（如 `stats` dashboard 资产、knowledge 索引引擎的后端替换 seam）评估是否转为内置插件形态；不可信代码的 worker/subprocess 隔离方案单开提案 | — |

每阶段独立可交付、可回退；P1 不产生任何仓外可见行为，纯内部重构 + 守卫；P2 起才有第三方意义。

### 10.1 实施状态（随进度更新）

| 切片 | 状态 | 交付物 / 证据 |
|---|---|---|
| P0 归属映射表 | ✅ 完成 | `docs/extension-points-map.md`（20 行目标→机制→owner→硬约束 + 判据速查）；`AGENTS.md` Important directories 引用条目 |
| W0 剥壳 spike | ✅ PASS | 仓外 `/tmp/osac-w0-spike`：17 文件前缀改名 vendoring 脚本（字节级断言）、浏览器端 Core client、live=replay 实测；四项发现已回填 §12.3 |
| P1a hook chain 地基 | ✅ 完成 | `src/agentruntime/hook_chain.ts`（HookChain/HookScope/HookChainView，KERNEL_RANK 钉死内核节点）+ `hook_chain_test.ts` 9 例（含与两个旧 compose 的四形态 parity）；`session_runtime.ts` buildAgent 装配点迁移，行为零变化 |
| P1a-2 Cordis PluginHost | ✅ 完成（2026-12-14） | `src/plugin/`（PluginHost + `opensacHooks` 服务 + `ctx.plugin`/`ctx.effect` 集成）+ `host_test.ts`：插件卸载撤销贡献、kernel 节点存活、host 卸载级联、缺依赖 PENDING |
| P1b agent_manager 装配点迁移 | ✅ 完成 | `src/agentruntime/tool_hook_chains.ts` 共享 builder（内核节点 id 常量 + manager 双策略链）；`agent_manager.ts` 两个钩子改走 builder，SessionRuntime.BuildAgent 与 createAgentManager 共一条门；`tool_hook_chains_test.ts` 8 例（含跨入口契约 + createAgentManager 端到端） |
| P1c EventHub 观察事件多播 | ✅ 完成 | `src/agentruntime/event_hub.ts`（`RuntimeEventHub` 多播 + 浅冻结克隆只读 + `EventSubscriptionScope` 可逆撤销）；`ExecutionRuntime.observeAgentEvent` 为唯一发布点，hub 常驻 Runtime；`event_hub_test.ts` 10 例；`src/architecture` 新增“adapter 不得自建 bus”规则 |
| P1d 内置 dogfood + 守卫新规则 | ✅ 完成 | `src/tools/contribution.ts`（`RegistryContribution`/`RegistryContributionScope`/`installRegistryContributions`）作为唯一注册门；`BROWSER_TOOL_CONTRIBUTION` 与 ACP 四组命名贡献（`src/acp/tool_contributions.ts`）替换硬编码分支与匿名 `mutators`；`mutators` 一度降级为有 removal condition 的桥，其最后内部调用者迁完即于 W4 删除（守卫改为拒绝重新引入该字段）；另 P1c 的“adapter 不得自建 bus”规则；PluginHost/loader 属 P2 |
| W1 token+primitives vendored 移植 | ✅ 完成 | `scripts/vendor_webui.ts`（白名单闭包 + 单一变换 + 还原断言）；62 个 primitive 文件 + 7 份 token 表；`LICENSES/deepseek-harness` + vendored README |
| W2 对话屏 | ✅ 完成 | `sdk/events` 词汇与 parity、前端禁自定义 EVENT_ 常量（发现一）；client 身份双通道（发现三）；`webui/src/{transcript,store,conversation-screen}.tsx`——行折叠纯函数（replay 与直播同源）、React-free store（队列/草稿/取消）、输入区与消息队列；storyboard 退到 `#/storyboard`。W2b 补齐 markdown 链：`webui/vendored/{primitives/markdown,DiffBlock,FileTypeIcon,PathLabel,utils/}` + 两个上游 dsh 包经 alias 落 `utils/`、React 打进 bundle（修掉 W1 起“bundle 留裸 react import、浏览器加载即崩”的 bug）、lazy grammar 保持 chunk 化；助手文本与 plan 走真 markdown（流式与回放收敛同一组元素） |
| W3 拦截屏 | ✅ 完成 | Core 决策投影面（`decision.list` + `approval.resolve`/`question.resolve`，从 extension 前缀收回到 Host 域方法）+ run 级 `RuntimeRun` 决策生命周期（register/persist/resolve/terminalize，与 ACP 同一 DecisionService）；WebUI 对话框（直播 socket 应答 / 刷新后 Core 答题两条路径在同一 race 汇合）、pending 折叠（replay 与直播同源）、retry/compaction/plan 卡；端到端用 WebUI 自己的 `CoreClient` 打穿真 Core |
| W5 认证事件 socket + 安装包分发 | ✅ 完成 | `src/core/ticket.ts` 一次性/短时效/绑客户身份的 ticket authority + `core.ticket`（只能给自己签发）与 `/events` upgrade 消费，Node `CoreClient` 与 WebUI `CoreClient` 同一条 best-effort 拨号路径（重连重新签发），`core.auth=true` 从此对 TUI/CLI/ACP/WebUI 全部可用；`scripts/build_node.ts` 把 `webui/dist` 打进 npm 包（`<package>/webui/dist`），`webDistCandidates` 双布局解析。含浏览器登录面（401 → 密码表单，密码只在内存） |
| P2 仓外装载 | ✅ 完成 | `sdk/plugin/` 公开契约（tools/hooks/events 三 seam，工具形状复用 `sdk/agent` `ExternalTool`）；`src/agentruntime/plugin/`（manifest 校验、apiVersion 协商、trust 门、唯一 dynamic-import 装载、PluginLoader 将包挂载为 Cordis 组件，PluginScope 经 effect 可逆撤销，`src/architecture` 新增“非字面 dynamic import 只允许 plugin loader”规则）；发现源四层叠加（builtin→global→project→declared，后者只改启用状态）与 `settings.json` `plugins` 段；`opensac plugin install/list/remove`（trust 的唯一写者，list 不 import 任何包）；`loadPluginsForHost` 是唯一发现→装载入口，Core host 与 ACP bridge 各调一次；贡献经既有窄视图进 Runtime（工具进 registry、hook 节点进链 CONTRIBUTED_RANK、observer 进 run hub）；`three_entry_test.ts` 证明同一 fixture 插件在三条 owner 路径产生的可观测效果一致；§6.5 的 host 侧不变式落地（`src/agentruntime/plugin/guard.ts`：执行预算、上下文/返回体积上限、故障隔离与隔离后禁言），npm 分发通道打通（`opensac plugin install <npm-spec>`）。待续：不可信插件的 worker/subprocess 崩溃隔离（§11 风险 1，同步钩子无法进程内打断） |
| P2 lifecycle Cordis 迁移 | ✅ 完成（2026-12-14） | `src/plugin/PluginHost` 成为唯一组合根；`src/agentruntime/plugin/PluginLoader` 保留包边界并把每个包挂载为独立 Fiber，工具/hook/observer 全经 `ctx.effect` 撤销；register 失败由 Cordis 回滚；Core/ACP 关闭时等待组合根 shutdown；架构守卫禁止第二个 `PluginHost` 或 P2 自建 `Context`。见 `docs/notes/p2-cordis-migration-bridge.md` |
| dsh Cordis 生态兼容 | ✅ 完成（2026-12-15） | 主机切到 `@deepseek-ai/cordis@4.2`；支持 dsh 标准 Cordis 插件包发现/装载（`dsh.bundle.patch`、`name`/`inject`/`Config`/`apply`、缺服务 pending、npm 依赖随包复制）；内置插件改为标准 Cordis 模块（`name`/`inject`/`apply` + `opensacCapabilities` 服务）挂到同一 host。见 `docs/notes/cordis-dsh-ecosystem.md` |
| W4 周边与管理面 | ✅ 完成 | WebUI 壳层：会话侧栏（`session.listPersisted`/`session.open`/`session.delete`，新建会话只是选择态——Core 在首个 prompt 被接受时铸身份）、设置屏（`settings.get`/`settings.update` 稀疏补丁 + `model.catalog` 模型选择 + `defaultMode`）、插件面板（只读投影，信任仍只由 CLI 授予）；Core 新增 `manage.plugins.list`（ACP `opensac/manage/plugins/list` 与 `managePlugins` 能力键随之可用）；`webui/tsconfig.json` + `npm run check` 覆盖前端类型（修掉 `react-dom/client` 导入错误等一批既有类型缺陷）；`webui/src/management.e2e_test.ts` 用 WebUI 自己的客户端打穿真 Core（建会话→prompt→列表→transcript→resume→settings 补丁→插件投影→删除）。附件/工件面板补上 W4 的最后一格：上传走 `attachment.store`、列表走 `attachment.list`、下载走 `attachment.fetch`，浏览器不接触存储路径（e2e 同文件新增一例打穿真 Core）。顺带修掉 `CoreClient.replay` 把裸数组当信封读导致 catch-up 永远为空的 bug；`RegistryPolicy.mutators` 过渡桥按 removal condition 删除 |
| W6 屏幕级样式 vendoring | ✅ 完成 | `scripts/vendor_webui.ts` 纳入 31 份 dsh 屏幕级 CSS Module（`ui-layout`/`ui-sidebar`/`ui-conversation`/`ui-chat`/`ui-tool`/`ui-workspace`/`ui-settings-general`/`ui-theme`/`ui-attachment`/`ui-approval`）→ `webui/vendored/screens/`、外壳 chrome sheet（`ui-web/base.css`）→ `webui/vendored/chrome/`、`running-whale@2x.png` 二进制资产（base64 存储 + 字节校验）；`webui/src/shell/*` 按上游同款 DOM/class 重建列框、侧栏、会话头/滚动/composer seat、消息行、工具行、审批卡、设置面板（旧手写 `styles.css` 与四个屏幕组件删除）；顺带修掉直播帧 assistant 文本从未折叠（`sdk/events` `isAgentEventFrame` 只看 `payload.agentEvent`，不看 `text_delta`/`agent_event` 帧标签）；截图核对暗/亮两色与真 Core 对话一致。详见 `docs/notes/w6-dsh-screens-vendoring.md` |
| W7 内置插件层可见 | ✅ 完成 | 补上 §6.4 一直只在文档里的 builtin 发现层：新增 `src/agentruntime/plugin/builtin.ts` 作为唯一 owner（`builtinPlugins(settings, {capabilities})`，enablement 读 Runtime 同一个 `isPlanToolEnabled`/`isImageGenerationEnabled`/`isArtifactEnabled` 与 capability 快照，`builtin:browser` 直接引用 `BROWSER_TOOL_CONTRIBUTION.id`）；`CoreRuntimeHost.plugins()`、`opensac plugin list`（文本分两段 + `--json`）、WebUI 插件面板（Built-in capabilities / Plugin packages 两段，`PluginRow` 补 `enabled`）全部同源；三处 `w7-builtin-plugin-projection.md`；全部默认供应商收敛为一个默认启用的 `builtin:providers` 行（`src/provider/builtin_plugin.ts`），browser/cron 分别归属 `builtin:browser`（`src/browser/plugin.ts`）与默认启用的 `builtin:cron`（`src/cron/plugin.ts`）；plan/image-generation 通过命名贡献插件化，artifact/skills 以 builtin 插件身份投影但生命周期仍归 Runtime；context-files 经 `ContextContribution`、`skill_ref` 经工具贡献门接入，第三方 provider 插件仍关闭 |
| P3 多仓生态 | 🔶 进行中 | npm 分发通道已打通（`opensac plugin install <npm-spec>`：npm 解析 + `--ignore-scripts` + 先校验后落盘再授信）；发布包自带 `sdk/` 并导出 `opensac/sdk/plugin` 子路径（§11 风险 5 闭合；实测发现通配符映射到目录会 `ERR_UNSUPPORTED_DIR_IMPORT`，已改为显式模块根 + 通配深路径），CI 在构建后用发布版 `opensac-installer` 跑插件契约测试；模板与试点已按仓外仓库形状落在 `examples/plugin-template/` 与 `examples/plugins/{agent-todo,clock}/`（各自 manifest + 黑盒 CLI 契约测试 + 零 `src/` import），`npm run test:plugins` 由 `scripts/test_plugin_packages.ts` 用构建出的 `dist/node/bin/opensac.js` 逐个驱动，CI 在发布包契约之后执行；详见 `docs/notes/p3-pilot-packages.md`。剩余：把模板/试点复制为仓外仓库并发布到 npm（运营动作，仓内无阻塞） |

进度细节（含代码级取舍、踩坑与等价性证明手法）记于 `docs/notes/`：`w1.5-opensac-web-entry.md`、`w2a-sdk-events-client-identity.md`、`w2-conversation-screen.md`、`w2b-markdown-chain.md`、`w3-interception-screen.md`、`w5-ws-ticket-and-packaging.md`、`p1-hook-chain.md`、`p1b-agent-manager-hook-chain.md`、`p1c-event-hub.md`、`p1d-contributions-dogfood.md`、`p2a-plugin-loader.md`、`p2b-discovery-wiring.md`、`w0-webui-vendor-spike.md`、`w1-vendored-primitives.md`、`w4-shell-and-management.md`、`decision-deadline-owner.md`（W3/W5 待续：deadline 唯一 owner）、`plugin-hook-guards.md`（§6.5 host 侧不变式）、`plugin-npm-channel.md`（§8 npm 分发）、`p3-pilot-packages.md`（P3 模板/试点包的独立发布契约与 CI）；`w6-dsh-screens-vendoring.md`（屏幕级 CSS Module 整体 vendored + 直播帧折叠修复）；`w7-builtin-plugin-projection.md`（builtin 发现层补齐：一个 owner、三处同源）。

哲学已同步进 `AGENTS.md`：2026-10-14 新增 "Everything is a plugin (discipline, not implementation)" 与 hook chain 条目；2026-12-14 改为 "Everything is a plugin, on Cordis"，`src/plugin/PluginHost` 成为唯一插件生命周期，禁令改为「不自研插件注册/生命周期、不让 loop 可替换、不绕过内核秩、不手抄事件号、vendoring 不追上游」。

## 11. 风险与开放问题

1. **进程内故障半径**：插件抛错/死循环会伤害宿主会话。缓解：超时、返回体积上限、钩子错误隔离（记录后跳过该插件，不终止 Run）；真正的崩溃隔离（subprocess/worker）成本是每钩子一次 IPC，等有不信任生态需求再立提案；
2. **热重载与运行中 Run 的快照一致性**：以"Run 固定启动时插件快照"为原则，代价是禁用插件对进行中 Run 不即时生效——接受，且需在事件/UI 明示；
3. **apiVersion 腐化**：dsh 尚处 developer preview 也在面对此问题。缓解：contributes 白名单从窄开始（tools/commands/观察事件），窄面比宽面活得久；
4. **双扩展机制并存**（MCP vs 插件）：文档必须给出选择判据——纯语言无关工具服务用 MCP，需要进程内钩子/生命周期/信任上下文用插件；禁止同一功能两实现；
5. ~~**单 bundle 发行与插件类型解析**~~（2026-10-15 闭合）：发布包现含 `sdk/` 并以通配符 `exports` 暴露 `./sdk/*`，`scripts/build_node.ts` 拷贝时剔除 `*_test.ts`；`src/agentruntime/plugin/published_contract_test.ts` 用真 bundle 证明装/发现/信任/移除全链，CI 在构建后跑它。


## 12. WebUI 专题：移植样式与结构，接口按 opensac 规则重新对接

### 12.1 结论先行：整体 fork 不可行，分三层移植可行

"把 dsh Web UI 整体搬来、接口适配一下"不可行——它的装配根（Cordis ctx 注入 + Slots 声明式组合 + `window.__DSH_BOOT__` lazy-CJS boot kernel）与传输层（Typert 代码生成式 Remote descriptor/codec + Connection 多路复用）无法脱离其框架存在，opensac 的 JSON-RPC/ACP 与它没有一个 wire 形状相同；整体搬运等于把第二个框架搬进仓内。

但**样式与展示结构可以搬**。经逐层核实（`packages/client/ui-theme`、`packages/client/ui-primitives`、`ui-chat`、`ui-conversation`），移植面分三层：

| 层 | dsh 位置与规模 | 耦合度（核实结论） | 移植方式 |
|---|---|---|---|
| 设计 token | `ui-theme/src/styles/*.css`（base/focus/corner-shape/scrollbar/shiki/gradient-shadow-text 等约 935 行 + `boot-theme.ts`） | 纯 CSS 变量 + 一个 boot 脚本，无框架依赖 | **近乎直搬**：重命名 `--dsh-*`/`--dsw-*` 前缀为 `--osa-*` |
| 展示组件 | `ui-primitives`（46 个组件 + 约 190 个 CSS Module） | 组件声明"no framework imports, all behavior via props"；外部 import 仅 `react`/`clsx`/`react-dom` + markdown 链（micromark/mdast/katex/shiki/diff/anser/simple-icons）；仅 `FileTypeIcon`、`PathLabel`、`code-file-types` 三处碰 dsh 包，改写即可 | **机械剥壳**：原样复制，剥离外围注册壳，props 接口不动 |
| 屏幕结构 | `ui-chat`（ChatView/ChatFlow/MessageItem/ReasoningRow/GenericCommandCard/ApprovalCommand/CompactionItem/ContextBody）、`ui-conversation`（input/queue/draft/context-occupancy/skeleton）、`ui-layout`/`ui-sidebar-*`/`ui-settings-*` | 组件本身仍是 pure props，但数据来自 dsh client model | **参考重写**：照其屏幕组织与交互密度在 opensac 侧重写，逐块绑定 canonical 事件 |

一个值得注意的对应关系：`ui-chat` 的节点集与 opensac canonical 词汇几乎一一映射——`EVENT_REASONING`↔ReasoningRow、`EVENT_TOOL_APPROVAL_*`↔ApprovalCommand、`EVENT_COMPACTION_*`↔CompactionItem、`EVENT_CONTEXT_PRESSURE`↔ContextBody/occupancy、`EVENT_RETRY`↔失败 attempt 卡、`EVENT_PLAN_UPDATE`↔plan 卡片、`EVENT_QUESTION_REQUEST`↔提问对话框。搬的是**布局/样式/交互密度**，数据全部来自 `CoreRuntimeEvent` 投影。

不可移植层（明确列出防止误搬）：Cordis `apply`/`inject`/Slots/renderer 装配、Typert 生成式 RPC、`dsh.client.external` 等对方生态纪律（那是约束不是产物）。

### 12.2 接口对接：用 opensac 规则，不做 dsh 适配层

1. **连接**：WebUI 只连 `opensac core`——Core JSON-RPC（`src/core/runtime_protocol.ts`：session/run CRUD、`run.events.subscribe`/`run.events.replay`）+ HTTP 静态服务 + token/密码认证；遵守 `opensac-core-runtime-design.md` §7.3（不碰 `sessions.db`、MCP、凭据，浏览器状态只存连接/显示/输入草稿）。
2. **Client model 层（真正要学 dsh 的纪律）**：transport → React-free model store → UI adapter → presentation 单向依赖；用 `useSyncExternalStore` + 普通模块达到同样效果即可，不需要框架。dsh 的"活数据只有三个通道"（props/store/observable）在 opensac 侧的平民版：store 唯一 owner 是 model 层，组件只读快照。
3. **事件词汇**：一律经 `src/agentruntime/events.ts` 的 canonical `CoreRuntimeEvent` 投影；跨入口契约测试必须证明 WebUI 渲染的帧与 TUI/ACP 同源。
4. **反向请求**：Approval/Question 走 DecisionService 的 request/resolution 事件；浏览器刷新后由 replay 恢复挂起态（first-response-wins、过期不复活）；超时终态化归 Runtime，UI 只渲染倒计时。
5. **附件/工件**：走 Runtime 拥有的上传/拉取钩子与 `publish_artifact` 投影；协议 content part 解码进 `src/agentruntime` 输入契约，浏览器端不构造 provider content。
6. **管理面**：providers/settings/MCP/skills/plugins 的 CRUD 在 Core 协议上补齐方法族（参照 ACP `opensac/manage/*` 的键名与能力门控语义），浏览器侧不直读 `settings.json`。

### 12.3 分阶段移植

| 阶段 | 内容 | 判据 |
|---|---|---|
| W0 验证 | spike：剥壳 `Button`/`Modal`/`Input`，接 Core 事件流打穿一个 echo 屏幕 | 证明剥壳可机械化、token 体系无隐藏框架依赖 |
| W1 token + primitives | `--osa-*` token 落地；46 个 primitives 机械复制，仅改写三处 dsh 包依赖；vendored 目录附 README（来源/用途/更新程序，对齐 `busybox_assets` 惯例） | 组件预览屏（storyboard）独立于 Core 渲染 |
| W2 对话屏 | ChatView/输入区/消息队列/草稿 + `run.events.subscribe/replay` 映射表逐事件实现 | 历史会话与进行中 Run 的渲染与 TUI 同源一致 |
| W3 拦截屏 | Approval/Question 对话框（含 replay）、retry/compaction 事件卡、plan 视图 | 断连重连后挂起决策可恢复且与 TUI 裁决一致 |
| W4 周边 | 会话列表/侧栏/设置/模型选择 + 管理面 | Core 协议补齐对应方法族；浏览器可只经协议驱动这些面（e2e 用 WebUI 自己的客户端打穿真 Core） |

**W0 已完成（2026-10-14，PASS）**。spike 位于仓外 `/tmp/osac-w0-spike`，结论摘要：

1. **剥壳机械化成立**：17 个文件（5 份 token CSS + Button/Input/Modal/useModalLayer + keyboard-composition/focus/icons 全家桶）纯前缀改名复制（`--dsh-*`→`--osa-*`、`--dsw-*`→`--osaw-*`），vendoring 脚本内置"还原前缀后与源字节相等"断言全数通过；Vite 构建一次成功（48 modules / CSS 29.9 KB / JS 232 KB）。该脚本模式即 W1 移植工具雏形。
2. **Core 线契约足够喂饱界面**：`session.create/prompt`（JSON-RPC `/rpc`）+ `/events` WS（`run.event` notification）+ `run.events.subscribe/replay` 游标语义实测走通——live 帧集与 replay 行集一致，cursor 之后旧 run 零重放、新 run 全量到达，provider 错误以 `run_finished{terminal:true}` 干净呈现。
3. **帧形状确认**：外层 `{sessionId, runId, sequence, eventType∈{run_started, agent_event, run_finished}, payload, terminal}`，内层 `payload.agentEvent.type` 为数字 EventType（`src/agent/events.ts`）。翻译表是一张 switch，未知类型忽略不炸——canonical 词汇无需扩充即可支撑 W2/W3。

**W0 暴露的四项前置问题（已回填本节，作为 W1+/P2 验收的一部分）**：

- **(W2 必修) 事件映射表必须从 canonical 常量生成**，禁止手抄数字/字符串字面量：EventType 是数字且存在别名，spike 首版就写错过编号。修复方向：`sdk/` 导出 EventType 常量供前端 import，架构守卫增加"前端源码禁裸事件号"检查。
- **(W2 设计点 → W5 已解决) 浏览器 WebSocket 无法携带 Authorization 头**，而 Core `/events` 只认 header（密码不进 URL 是正确设计，不动）。生产方案是一次性短时效 ticket 换 WS 会话（query 传 ticket 而非密码），已落地：`core.ticket` 只能给调用连接自己的身份签发，upgrade 消费后即失效，Node 与浏览器客户端共用同一条降级路径（详见 `docs/notes/w5-ws-ticket-and-packaging.md`）。遗留的是浏览器如何取得密码（登录面），不是 ticket 本身。
- **(W2/W4 必修 → 已解决) 双身份陷阱**：`resolveClientIdentity` 按连接派生身份，浏览器的 RPC-channel subscribe 与 WS upgrade 可能被算成两个 client，触发 dispatcher 的 `duplicate Core subscription attribution`。已落地：WebUI `CoreClient` 在每次 RPC 上带 `x-opensac-client-id`，upgrade 以 `opensac-client-id.<id>` 子协议携带同一身份，ticket 也绑该身份；`webui/src/core_client.e2e_test.ts` 用真 Core 断言"显式身份只被归因一次"、匿名连接另得一个身份（即失败形态本身），`management.e2e_test.ts` 再以建会话→prompt→列表→设置补丁的多通道序列证明一个 tab 始终是一个 client。
- **(记录，不在 WebUI 修) 终态可能双 `run_finished`**（业务失败 + "execution is not active" 清理各一条），与"每 run 恰一终态"的 canonical 约定相悖。spike 观测到一例，UI 取首个即可无害；Runtime 侧另立核查项。

**与 §10 的顺序关系**：WebUI 不依赖插件通道（P1/P2），只依赖 `opensac-core-runtime-design.md` 的 Core 协议与事件流就绪，可与 P1 并行；W0/W1 是纯移植，可最先启动。

### 12.4 法务与上游纪律

- dsh 为 MIT：复制须随文件携带其 LICENSE 与 copyright notice，集中放 `LICENSES/deepseek-harness`，vendored 目录 README 声明来源与修改情况（对齐本仓 `THIRD_PARTY_NOTICES.md` 惯例）；`simple-icons`、字体图标等再许可逐项核对。
- **移植一次、拥有永久**：vendor 后不追上游漂移；引入更新必须走显式 diff 评审，不留"适配层长期跟上游"的负债。
- 移植进来的展示层禁止反向 import `src/` 运行时模块，只准依赖事件投影值，防止把 dsh 的耦合形态带进本仓守卫盲区。

### 12.5 前端栈决策

opensac 尚无 WebUI（AGENTS.md 标注 planned-not-present），desktop 既定栈为 React 19 + Vite + shadcn/Tailwind。建议：**展示层保留 CSS Modules + token（即 dsh 原栈，剥壳成本最低）；opensac 自建壳层与桌面 renderer 的 Tailwind 约定只在 `--osa-*` token 层对齐**。两者不冲突：primitives 的 class 全在 module.css 内，Tailwind 只作用于壳。若评审要求全栈统一 Tailwind，W1 时做 class→utility 的机械转换，token 不动。

## 13. 一句话总纲

内置组件原地成为第一批"走同一扇门"的插件，新能力默认写成仓外 Cordis 插件走 `sdk/plugin` 公开面；WebUI 按 §12 移植 dsh 的设计 token 与展示结构、接口全部重新对接 opensac Core 协议。插件**生命周期直接用 Cordis**（Fiber、`inject`、`ctx.effect`、热重载）；OpenSAC 只维护扩展点服务与内核边界，不换它的**骨**（Agent loop、执行/持久化、传输与装配仍归 opensac）。
