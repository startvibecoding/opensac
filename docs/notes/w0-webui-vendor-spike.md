# W0 — dsh UI 剥壳 spike 与 Core 线契约实测

- 日期：2026-10-14
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12（WebUI 专题）、§12.3 分阶段移植、§10.1 状态表 W0
- 涉及：仓外 `/tmp/osac-w0-spike`（用完即弃，主仓零污染）；对照 `src/core/{server,dispatcher,event_stream,runtime_protocol,runtime}.ts`、`src/agentruntime/session_executor.ts`、`src/agent/events.ts`
- 状态：done（PASS；四项发现回填提案 §12.3）

## 目的

用最小成本证伪两个风险，而不是产出可发布前端：① dsh 的 token/primitives 能否**纯机械**剥壳；② opensac Core 现有 wire 契约能否直接喂饱一个对话界面。结论均为"能"。

## 做法与结果

### 1. 剥壳机械化 = 前缀改名 + 字节级断言

`scripts/vendor.mjs` 从 dsh 复制 17 个文件（5 份 token CSS + Button/Input/Modal/useModalLayer + keyboard-composition/focus/icons 全家桶），唯一变换是 `--dsh-*→--osa-*`、`--dsw-*→--osaw-*`。脚本对每个文件断言"把前缀还原后与源字节完全相等"——全部通过，即这批文件确实零框架耦合、零逻辑改动。Vite 构建一次成功：48 modules / CSS 29.9KB / JS 232KB。

踩坑记录：初版只列了 12 个文件，构建暴露出 `useModalLayer` 依赖 `keyboard-composition.ts`+`focus.ts`、`Modal` 依赖 `icons/index.tsx` 全家桶（含 `shared-artwork.tsx`、`props.ts`）。这些是**传递本地依赖**，不是外部框架——补进白名单即可，仍属机械范围。审计时说的"仅 3 处碰 dsh 包"指 FileTypeIcon/PathLabel/code-file-types，本 spike 未触及它们，故无需任何改写。

### 2. vendoring 脚本模式即 W1 工具雏形

"白名单 + 单一文本变换 + 还原后字节相等断言"是一个可推广的安全移植器骨架：任何偏离声明变换的改动都会被断言拦下。W1 直接沿用此模式扩展到 46 个 primitives，并补法务归属（上游 copyright notice + vendored README，后统一到根目录 `LICENSE.md`，对齐 `busybox_assets` 惯例）。

### 3. Core 线契约实测：live == replay，游标语义正确

起真 Core（源码直跑，隔离 `OPENSAC_DIR`，`OPENSAC_TEST_FIXED_PORT=7777`）+ Vite proxy(`/rpc`,`/health`,`/events` ws)，用 Node 模拟浏览器完整走通：

- `session.create{workDir}` → 返回 sessionId；
- WS 连 `/events`，收 `{jsonrpc,method:"run.event",params:CoreRuntimeEvent}` notification；
- `session.prompt{sessionId,text}` → 返回 `{runId,...}`；
- `run.events.subscribe{sessionId,runId,cursor}` + `run.events.replay{...,cursor}`。

实测：**live 帧集与 replay 行集一致（各 5）**；`cursor=N` 之后旧 run 零重放、新 run 全量到达；provider 401 以 `run_finished{terminal:true}` 干净呈现，UI 不崩。证明现有协议足以支撑 W2/W3，无需为 WebUI 新增 Runtime 语义。

### 4. 帧形状（W2 event-map 的依据）

外层 `CoreRuntimeEvent = {sessionId, runId, sequence, eventType, payload, terminal}`，`eventType ∈ {"run_started","agent_event","run_finished"}`（见 `src/core/runtime.ts`）。内层 Agent 事件藏在 `payload.agentEvent`，由 `src/agentruntime/session_executor.ts::serializeAgentEvent` 序列化，其 `type` 是 **数字** EventType（`src/agent/events.ts`：TEXT_DELTA=7、TOOL_CALL=10、…、RUN_FINISHED=29）。一张 switch 即可映射到显示节点，未知类型忽略不炸。

## 四项发现（已写入提案 §12.3，作为后续验收项）

1. **[W2 必修] 事件映射表必须从 canonical 常量生成**。EventType 是数字且有别名，spike 首版凭直觉抄字符串/编号就写错过 message_end 的位置。修复方向：`sdk/` 导出 EventType 常量供前端 import，架构守卫加"前端禁出现裸事件号"检查。绝不手抄字面量。
2. **[W2 设计点] 浏览器 WebSocket 带不了 Authorization 头**，而 Core `/events` 只认 header（密码不进 URL 是正确设计，不动）。spike 用无密码本地 Core 绕过；生产定为**一次性短时效 ticket 换 WS 会话**（query 传 ticket 而非密码），列入 WebUI 实施提案评审；dev-only 可用同源代理注头。
3. **[P2 前必验] 双身份陷阱**。`resolveClientIdentity` 按连接派生 client id；浏览器的 RPC-channel subscribe 与 WS upgrade 可能被算成两个 client，触发 dispatcher `attributeSubscription` 的 `duplicate Core subscription attribution` 抛错。spike 侥幸避开（同进程 IP:port 组合一致 + 时序）。正式 WebUI 必须在所有调用带**显式 client id header**。这也是"协议面先稳再开插件装载"的又一理由。
4. **[记录，不在 WebUI 修] 终态可能双 `run_finished`**（业务失败一条 + "execution is not active" 清理一条），与 canonical"每 run 恰一终态"相悖。观测到一例，UI 取首个无害；Runtime 侧另立核查项。

## 复用清单

- `scripts/vendor.mjs`：W1 移植器骨架。
- `src/core-client.ts`（~70 行）：证明 wire 契约可用普通 fetch/WebSocket 复刻，无需任何 opensac 运行时依赖——WebUI 是纯 projection 的物理证据。
- `src/event-map.ts`：canonical 帧→显示行的唯一翻译点，W2 扩成节点渲染表（届时改为消费 sdk 导出的 EventType 常量）。

## 环境备忘

Core 源码直跑：`OPENSAC_TEST_FIXED_PORT=<port> OPENSAC_DIR=<tmp> node src/core/main.ts`。临时目录与端口用完即清；spike 目录保留在 /tmp 仅作本次参考，不进主仓、不追上游。
