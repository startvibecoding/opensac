# W5 — 认证事件 socket 的 ticket 与安装包分发

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2（连接/反向请求）、§12.3（分阶段移植、发现二）、§10.1 状态表 W1.5/W3
- 涉及模块：新增 `src/core/ticket.ts`（+测试）；`src/core/auth.ts`（ticket 查询参数与 upgrade 认证）、`src/core/protocol.ts`（`core.ticket`）、`src/core/server.ts`（签发/消费/身份绑定）、`src/core/client.ts`（Node 客户端用 ticket 拨号）、`webui/src/core-client.ts`（浏览器同一机制）；`scripts/build_node.ts`（`webui/dist` 进包）、`src/cli/web.ts`（双布局解析）；`src/architecture/guard.ts`（Core allowlist 新条目）
- 状态：done（决策 deadline 策略、markdown/diff/高亮族 vendored 仍待续）

## 目标与边界

W0 记下的**发现二**一直是"待办"：`/events` 的 WebSocket upgrade 与 `/rpc` 一样只认 Authorization 头，而浏览器（以及 Node 的全局 `WebSocket`）**无法**在 upgrade 上带头。本切片把它做掉，并顺带解决 W1.5 遗留的打包问题。不动 Runtime 语义、不动 run/decision 生命周期、不引入第二个服务器。

## 关键决策

### 1. ticket 是 transport 状态，不是凭据策略放宽

`src/core/ticket.ts` 只有一个 `CoreTicketAuthority`，三条性质写死在实现里而不是靠约定：

- **一次性**：`consume` 成功即删除。URL 会进日志、历史、Referer，能被重放就等于把密码放进了 URL。
- **短时效**：默认 60s（`DEFAULT_CORE_TICKET_TTL_MS`），可注入时钟。它只用来跨越"RPC 往返 → 拨号"这段间隙，不是会话凭据。
- **绑客户身份**：ticket 为某个 client id 签发，upgrade 因此归到同一个 client 上——这同时把发现三（双身份）在浏览器路径上真正关掉：RPC 通道与事件 socket 是一个 client，dispatcher 的重复订阅归属守卫不会再被触发。

密码本身**永不进 URL**：`extractCoreTicket` 只读 `ticket` 查询参数，`CoreAuth.authenticate`（头路径）一位不动。

### 2. 只能给自己签发

`core.ticket` 要求 `params.clientId` **等于调用连接自己的身份**（来自 `x-opensac-client-id` 头），否则 -32602。否则任一已认证客户端都能给别人签发 socket 身份——那不是便利，是把身份当公共资源。通知（无 id）不允许签发：单向凭据就是泄露的凭据。

### 3. 没有认证就没有 ticket

`core.ticket` 在 `config.auth === false` 的 Core 上直接返回 -32601：没有凭据要交换的 Core 不该往外发令牌（那等于把无意义的秘密塞进 URL）。客户端因此把"被拒"当成"照旧裸拨"，两条路径天然合一。

### 4. 失败是降级到旧行为，不是新失败模式

客户端侧（Node `CoreClient` 与 WebUI `CoreClient`）都是 best-effort：`core.ticket` 调用失败（旧版本 Core、无密码、瞬时错误）→ 退回原来的裸 URL。只有真正开了认证的 Core 会拒绝裸 upgrade，而那是**改动之前就存在**的行为。因此本次不会让任何一个原本能跑的客户端跑不起来。

### 5. 重连必须重新签发

`CoreClient.reconnect()` 走同一条 `#eventSocketUrl`：旧 ticket 已经花掉，重连要么换新 ticket，要么 dial 一个死凭据。这条由 `dialReplacement()` 收敛，初始拨号与重连共用。

### 6. 顺带修掉订阅建立前的竞态

WebUI 的 `subscribeRunEvents` 从同步变异步（要先拿 ticket），`store.ts` 因此补了一次 replay 追平：run 可能在 `session.prompt` 返回之后、socket 首帧之前就到终态，不追平则 phase 永远停在 `running`、发送队列永不排空。`foldFrame` 按 sequence 去重，所以追平与直播同源且幂等。

### 7. 安装包必须自带 bundle

`scripts/build_node.ts` 把 `webui/dist` 加进 `ASSETS`（不带 `src/` 前缀，因此落在 `<package>/webui/dist`）与 `files`。`src/cli/web.ts` 改为**双布局候选**：源码树是 `<repo>/src/cli/web.ts`（`../..` → `<repo>/webui/dist`），发布包里模块被内联进 `<package>/bin/opensac.js`（`..` → `<package>/webui/dist`）。`webDistCandidates(moduleUrl)` 是纯函数，两种布局都能被测试钉死；`buildWebBundle` 在没有构建脚本的安装包里直接返回 false，而不是 exec 一个不存在的路径。

## 契约如何证明

- `src/core/ticket_test.ts`（8 例，注入时钟）：一次性（重放被拒）、过期拒、寿命边界（差 1ms 生死）、每 ticket 各带各的身份、未知/畸形 token 拒、过期被清扫、寿命必须为正、token 48 hex 且 200 个不重复。
- `src/core/server_test.ts`（+4 例，真 HTTP + 真 WebSocket）：认证 Core 上裸 upgrade 被拒、坏 ticket 被拒、真 ticket 拨通且**归属到 ticket 的身份**、同一 URL 二次拨号被拒；注入时钟的过期 ticket 被拒；`core.ticket` 无凭证 401、身份不符 -32602、通知不签发；未认证 Core 的裸 upgrade 与子协议身份照旧且 `core.ticket` 返回 -32601。
- `src/core/client_test.ts`（+2 例）：`CoreClient` 在认证 Core 上 `connectEvents()` 成功且 RPC/socket 只出现一个 client 身份；未认证 Core 不需要 ticket。
- `webui/src/core_client.e2e_test.ts`（+3 例，真 Core + 真 WS）：浏览器客户端带 `?ticket=` 拨号、URL 里没有密码、归属到本 tab、同一 URL 重放被拒；无密码时 URL 无 query；**完整登录故事**——无密码 `core.info` 401、错密码 401、对密码后 `core.info` 通且事件 socket 用 ticket 拨通。
- `webui/src/conversation_test.ts`（+3 例）：401 → `needsPassword` 且不写错误行；`signIn` 把密码交给 transport 并开成会话、错密码留在提示态；prompt 被拒时也是提示而不是 run 失败。
- `scripts/build_node_test.ts`（4 例）：`files` 含 `webui/` 且不含 `src/`；`assetCopies` 把 `webui/dist` 映射到 `<package>/webui/dist` 且仓库里真有该 bundle；`src/` 资产落到包根；`copyAssets` 复现发布布局（目录递归 + 缺资源跳过）。
- `src/cli/web_test.ts`（+1 例）：两种布局的候选路径互不串台。
- **真包冒烟**：`npm run build:node` 后直接跑 `dist/node/bin/opensac.js web --no-build`——日志打印 `bundle: dist/node/webui/dist`，`curl /`、`/index.js`、`/health` 全 200（即安装版不再只有"包缺失"错误路径）。同一进程把 `core.auth=true` 打开后，Node `CoreClient` 与 WebUI 自己的 `CoreClient` 都能 `connectEvents`/`subscribeRunEvents` 成功，`core.clients.list` 里只有一个身份。

## 验证

- `npm run check` ✓；`eslint` 0 errors、本批新增/修改文件 0 告警（`src/core/client.ts` 的 `fromFileUrl`、`server_test.ts` 的 `runtime` 两条告警在 HEAD 即存在）；`prettier --check .` ✓；`npm run test:architecture` 32/32。
- 焦点套件：`src/core/*` 237/237；`src/cli/*` + `scripts/build_node_test` + webui（conversation 25 + core_client 10 + storyboard 5）163/163。
- 回归面：`npm test` 2651 项。连跑四次中三次全绿；一次 `src/core` 的**既有 flaky** 子进程用例失败（两次分别是 `integration_test` 的注册清除时序与 `client_test` 的 launcher 时序，均不触碰 `connectEvents`/ticket 路径，单独跑 6/6 通过），与 `docs/notes/p2b-discovery-wiring.md` 记录的现象同类。
- bundle：148.6kb JS / 76.9kb CSS；storyboard 图仍无 `src/` 输入；`npm run vendor:webui:check` 与上游一致。

### 8. 浏览器登录面：401 是提示，不是失败

ticket 解决"浏览器带了密码却送不到 socket 上"，不解决"浏览器怎么拿到密码"。补上这后半段之后，认证 Core 对浏览器才真正可用：

- `CoreClientAuthError` 带 HTTP 状态；只有 401/403 是"要密码"，其余仍是错误行。
- store 的 `open()`/`#startRun` 遇到 401/403 → `needsPassword: true`（不写错误行、phase 回 idle）；`signIn(password)` 把密码交给 transport 后重开会话，**密码不进 store 状态**。
- 屏幕在 `needsPassword` 时把 composer 换成密码表单（vendored `Input type="password"` + Button）。密码只在内存里：不落 `localStorage`/cookie/desktop-store——浏览器持久状态不是凭据库（§12.2）。
- 错密码还是 401，提示留在原处；不存在"半开的会话"。

## 待续

- **决策 deadline 策略**（2026-10-15 已闭合）：见 `decision-deadline-owner.md`。一个纯函数 owner（requested → settings → 5 分钟默认，负值显式关闭）+ `RuntimeRun` 在注册时铸 instant 并落库 + Core/TUI/WebUI 只投影；`settings.decision.timeoutMs` 可关。Core/ACP 的远端前端现在有倒计时也有超时终态，前台 TUI 的"永远等待"语义不变。
- markdown 链、DiffBlock/CodeCard、代码高亮、全彩图标族 vendored（含三处上游包触碰点改写），随后把助手文本换成真 markdown。
- W4 周边（会话列表/侧栏/设置/模型选择 + 管理面方法族）。
- `<meta name="opensac-core-password">` 仍是 dev 期的便捷入口（`opensac web` 不写它）；生产路径是登录表单。要不要在 `opensac web` 启动时把本地生成的密码注入页面 meta，是一次产品决策（会削弱"密码只经人头进浏览器"的性质），本切片不做。
