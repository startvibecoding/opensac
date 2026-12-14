# 新行为归属位置（扩展点映射表）

> 本表是「每个新功能都有唯一文档化的门」的落地物：新增或修改任何行为之前先查表；表中每行的机制就是该行为的**唯一**归属路径，绕过它属于架构违规，由 `src/architecture` 守卫与评审拒绝。本表与 `AGENTS.md` 的反碎片化规则同源，冲突时以 AGENTS.md 为准并回来修表。
>
> 关联提案：`docs/proposal/everything-is-a-plugin-proposal.md`（P0 交付物；P2 起插件成为本表新增行）。

## 映射表

| # | 目标 | 唯一机制 | Owner 模块 | 硬约束 |
|---|---|---|---|---|
| 1 | 添加/修改模型供应商 | `src/provider/vendor_*.ts` 承载 vendor 行为，构造一律走 `src/provider/factory`；默认值进 `src/config/settings.ts`，型号清单进 `docs/provider-model-list.md` | `src/provider/` | 错误包装用 `src/provider/errors.ts`（保留 cause 链）；CLI/ACP/TUI 不得出现 vendor 分支 |
| 2 | 添加内置工具 | `src/tools/` 实现 + `Registry.registerDefaults*`；对外暴露策略经 `src/agentruntime/registry.ts` `buildRegistry`/`RegistryPolicy` | `src/tools/`、`src/agentruntime/` | 工具尽量无状态，`AbortSignal` 贯穿；adapter 不得自行注册工具 |
| 3 | 添加用户（slash）命令 | `src/tui/command_specs.ts` 声明 + `src/tui/commands.ts` 分派；跨入口命令的语义必须落 Core/TUIService，TUI 只做投影 | `src/tui/`、`src/core/` | TUI 不得 import `src/agent`/`src/provider`/`src/session`/`src/dao`（`tuiBoundaryViolations` 守卫） |
| 4 | 修改模型可见的系统提示 | `src/agent/system_prompt.ts`（`buildSystemPromptWithOptions` 及 Skills/ContextFiles/SubAgent 各 section） | `src/agent/` | 模型可见即已记录：提示变化必须体现在 canonical Run；adapter 不得拼接 prompt |
| 5 | 添加可复用技能 | 内置：`src/skills/builtin/<name>/`；用户覆盖：全局/项目 skill 目录（skills manager 拥有发现与校验） | `src/skills/` | 技能是声明式扩展，不进 PluginHost（见提案 §7） |
| 6 | 添加 MCP 服务器 | `settings.json` `mcpServers` 配置；连接/释放生命周期归 `SessionRuntime`（`connectMCP`）；stdio 协议服务复用 `src/mcp/server.ts` | `src/mcp/`、`src/agentruntime/` | adapter 不得持有 MCP client；MCP 输出视为不可信、有界 |
| 7 | 添加专家/专家团队 | bundle 放内置 / 全局 `experts/` / 项目 `.opensac/experts/`，发现校验在 `src/expert/`；绑定与强制多 agent capability 由 `SessionRuntime` 解析，仅持久化 session 绑定 | `src/expert/`、`src/agentruntime/` | 非空会话切换专家必须 fork；adapter 不得静默降级 team |
| 8 | 添加知识库能力 | 编排在 `src/agentruntime/knowledge_*`，SQL 在 `src/dao/knowledge_bases.ts`，查询经 `opensac knowledge-mcp serve` 的标准 MCP 工具 | `src/agentruntime/`、`src/dao/` | 禁止 adapter 直读知识库 SQLite、禁止知识专用 prompt 注入或 Agent loop 分支 |
| 9 | 添加定时/后台任务 | `src/cron` scheduler，执行走 `ExecutionRuntime` canonical Run | `src/cron/`、`src/agentruntime/` | 不得用 adapter 侧定时器（含 Electron timer）替代 |
| 10 | 修改沙箱/进程限制 | `src/sandbox` backend；运行时栅栏 `src/agentruntime/tool_fence.ts`、准入 `execution_admission.ts` 位置固定 | `src/sandbox/`、`src/agentruntime/` | forced `yolo` 只控 agent mode，不绕过沙箱/allow 规则/高危命令保护 |
| 11 | 拦截工具执行/审批/提问 | 现状：`agent.Config` 的 `beforeToolCall`/`beforeToolExecute`/`afterToolCall`；决策语义归 `DecisionService`/`DecisionRecord`（P1 起改为 EventHub 多播，fence 固定链首） | `src/agent/`、`src/agentruntime/` | 拦截只可加严不可放松；不得复活已解决/过期决策；不得重排 fence |
| 12 | 添加事件或投影 | 词汇唯一源 `src/agent/events.ts`；adapter 经 `src/agentruntime/events.ts` 再导出；TUI 走 `TUIService`/`CoreRuntimeEvent`，ACP 走 bridge 投影 | `src/agent/`、`src/agentruntime/` | 只能改 wire 格式与渲染，不得合成第二套成功/失败/artifact 流；canonical ID、Run 归属、顺序、终态语义不变 |
| 13 | 添加输入形态（文本/图片/文件/协议 content） | 归一化进 `src/agentruntime/input.ts` 输入契约（materializer 落盘） | `src/agentruntime/` | adapter 只解码 wire/UI 格式，不得构造 `provider.Message`/`ImageContent`，不得保留 string-only 平行路径 |
| 14 | 添加附件/工件生命周期 | `src/agentruntime/attachment.ts`/`artifact.ts`；工件仅经 `publish_artifact` 或授权 resolver 产生；持久化由 `src/session` 支撑 | `src/agentruntime/`、`src/session/` | 不得从 assistant 文本推断工件、不得扫描输出目录、不得直接发送可变 worktree 文件 |
| 15 | 添加持久化记录/表 | migration 追加进 `src/session/migrations.ts`，SQL/行映射在 `src/dao/`，连接/事务归 `src/db` | `src/db/`→`src/dao/`→业务 | DAO-only：业务代码不得 import SQLite driver、不得拼 SQL；禁止新增 `CREATE TABLE IF NOT EXISTS` 直建 |
| 16 | 添加设置字段 | `src/config/settings.ts` schema + 默认值；稀疏全局写入用 `config.SaveGlobalSettingsPatch()` | `src/config/` | 既有字段语义是兼容面，不得静默改义 |
| 17 | 修改入口形态/执行策略 | `RuntimeSource`/`ExecutionPolicy`，经 `ResolveSource`/`ResolvePolicy` 一次解析（`src/agentruntime/source.ts` 等） | `src/agentruntime/` | 差异表达为 policy/capability/hook，禁止 fork；空 mode fallback 一律 `yolo`，禁止 adapter-local 默认 |
| 18 | 新增仓外能力（第三方插件） | **Cordis**：`src/plugin/PluginHost` 装配根 `Context`，插件用 `ctx.use`/`inject`/`ctx.effect`；公开面在 `sdk/plugin`（见提案 §6）；当前仓外扩展仍有 MCP 与 skills 两条通道 | `src/plugin/`、`sdk/plugin/` | 判据：语言无关的纯工具服务 → MCP；需要进程内钩子/生命周期/信任上下文 → Cordis 插件；禁止自研第二套插件生命周期，禁止同一功能两实现 |
| 19 | 新增前端投影（WebUI 等） | 只连 `opensac core`（JSON-RPC/HTTP，`src/core/runtime_protocol.ts`）或作为 ACP 客户端；见 `opensac-core-runtime-design.md` §7.3 与插件提案 §12 | `src/core/` | 不碰 `sessions.db`/MCP/凭据；浏览器状态只存连接/显示/草稿；事实全部来自 Core |
| 20 | 移动/新增生产构造调用点 | 同步更新 `src/architecture` 守卫与跨入口契约测试，跑 `npm run test:architecture` | `src/architecture/` | allowlist 最小化且逐条注明理由；Core allowlist 不是 Agent/runtime 豁免 |

## 判据速查

- **该进 loop 吗？** 不该。loop 固定扩展位只有：三钩子（#11）、事件词汇（#12）、输入契约（#13）、系统提示 sections（#4）。其它需求先查表找门，找不到门 = 先扩展 `src/agentruntime` 抽象一次，再迁移所有 adapter（AGENTS.md「Policy, not forks」）。
- **MCP、skill、插件怎么选？** 纯工具服务且语言无关 → MCP；提示词/流程知识 → skill；需要进程内钩子、生命周期或信任上下文 → 插件（P2 起）。
- **要新运行时/manager/store？** 停。先证明现有抽象不够，改一次共享抽象，不允许 per-entry 各解一遍。
