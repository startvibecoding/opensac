# P3 — 模板仓与试点插件的独立发布契约

- 日期：2026-10-18
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §8（多仓工作流）、§10（P3 验收）、§10.1（P3 行）
- 涉及模块：`examples/plugin-template/`、`examples/plugins/agent-todo/`、`examples/plugins/clock/`、`scripts/test_plugin_packages.ts`、`package.json`、`.github/workflows/ci.yml`、`examples/README.md`
- 状态：done（仓内契约与 CI 已落地；真正拆成仓外仓库并发布 npm 仍是运营动作）

## 背景

P3 的验收句是「试点插件不修改本仓代码即可独立发版」。在 npm 通道打通、发布包携带 `sdk/` 之后，剩下的证据不是再写一个 host 能力，而是证明一个**只依赖公开契约的包**能独立存在：自己的 `package.json` manifest、自己的 `contract_test.ts`、零 `src/` import，并且它的契约测试打的是用户实际安装的 bundle。

## 关键决策

### 1. 试点包继续放在 `examples/`，但按仓外仓库的形状组织

`examples/plugin-template` 与 `examples/plugins/{agent-todo,clock}` 各自拥有 `package.json`（含 `opensac` manifest 字段与 `test`/`typecheck` 脚本）、`tsconfig.json`、`src/plugin.ts` 和 `contract_test.ts`。它们不是 workspace 包、没有 lockfile、也不进入任何 host 构建；目录只是让读者在一个检出里看到「仓外插件长什么样」。要独立发版时整目录复制出去即可，不需要改 host。

两个 pilot 都刻意是**纯 tool contributor**（§8：优先挑不碰 loop 与持久化的能力）：`agent-todo` 是进程内任务列表，`clock` 是可注入时钟的读时工具。它们证明的是 package → trust → discover → contribute 这条链，不是持久化或 loop 扩展。

### 2. 契约测试只认 CLI，不认源码树

每个包的 `contract_test.ts` 用 `OPENSAC_BIN`（回退到 PATH 上的 `opensac`）驱动 `plugin install/list/remove`，并断言：安装返回 manifest id、`list` 里出现且 `trusted:true`、移除后消失。没有 `src/` import，也没有 `#testing` 这类本仓专用 specifier，因此它可以原样放进插件仓的 CI。

原来的写法在没有 CLI 时会注册一个**空函数**测试：报告显示 pass，实际什么都没跑。现在改用 `test.skip`，同一情形明确报告 skipped——插件仓的 CI 不会把「没装 host」误读成「契约通过」。

### 3. CI 用发布 bundle 跑这些包，而不是 PATH 上的 CLI

`scripts/test_plugin_packages.ts`（`npm run test:plugins`）在 `npm run build:node` 之后，把 `dist/node/bin/opensac.js` 作为 `OPENSAC_BIN` 逐个跑三个包的契约测试。CI 在既有「Plugin contract against the published package」之后追加这一步。于是「发布版可用」不再只由仓内 fixture 证明，也由两个真实 pilot 包和模板包证明。

同一个驱动还把每个包复制到临时目录，只把 `dist/node` 以 `opensac` 别名放进 `node_modules`，再跑 `tsc -p tsconfig.json`。这是在插件仓真实布局下验证类型解析，而不是借用本仓 root `tsconfig.json` 的 `paths`。

### 3.1 发布包的 `./sdk/*` 通配符曾经解析不了根模块

第一版 pack 测试只断言了 `exports["./sdk/*"] === "./sdk/*"`，因此没发现：ESM 没有目录 index 解析，`opensac/sdk/plugin` 会映射到 `sdk/plugin` **目录**并以 `ERR_UNSUPPORTED_DIR_IMPORT` 失败。修复是在 `scripts/build_node.ts` 里为三个模块根加显式条目（`./sdk/plugin` → `./sdk/plugin/mod.ts` 等），保留通配符给带扩展名的深路径；`build_node_test.ts` 与 `published_contract_test.ts` 改为既断言 manifest 形状，也在包内用 self-reference 真的 `import()` 一次该子路径。

### 4. `opensac/sdk/plugin` 是产品形状的 specifier，发行包名是 `opensac-installer`

两者不一致是 npm 命名限制（裸 `opensac` 被拒）造成的，而不是类型系统有两个入口。插件源继续写 `opensac/sdk/plugin`，README 明确要求把发布包以别名安装：

```sh
npm install --save-dev 'opensac@npm:opensac-installer'
```

这样 `import type ... from "opensac/sdk/plugin"` 在插件仓和本仓（`tsconfig.json` 的 `paths`）都解析到同一份 `sdk/plugin`。

### 5. 独立类型检查的最低要求写进模板

`tsconfig.json` 的 `types` 从 `[]` 改为 `["node"]`（契约测试用到 `node:test`/`node:fs`/`process`），README 列出发行包别名 + `typescript` + `@types/node`。模板不再声称「零依赖」——运行时仍然零依赖（type-only import 被擦除），但类型检查需要这三个 devDependencies。

## 契约如何证明

- `npm run test:plugins`（先 `npm run build:node`）：三个包的契约测试全部通过，打的都是 `dist/node/bin/opensac.js`；随后每个包在临时目录里以 `dist/node` 为唯一 `opensac` 依赖通过 `tsc`。
- `published_contract_test.ts` 新增 self-reference 用例：在 `dist/node` 内 `import("opensac-installer/sdk/plugin")` 必须成功并返回 `PLUGIN_API_VERSION`。
- 无 bundle 时脚本以非零退出并提示先构建；无 CLI 时单个包报 skipped。
- `npm run check` 继续覆盖 `examples/**/*.ts`（root `tsconfig.json` 的 `opensac/sdk/plugin` paths 映射），所以模板与 pilot 的类型不会漂移。
- 既有 `src/agentruntime/plugin/published_contract_test.ts` 继续证明发布包的 `files`/`exports`/`sdk/` 形状；本切片补的是「真实包能走完这条链」。

## 验证

- `npm run check` ✓；`npm run lint` 0 error；`npm run fmt:check` ✓（顺手修掉上一提交遗留的 `tsconfig.json` / `npm_source_test.ts` 格式漂移）。
- `npm run test:plugins` ✓：三个包的契约测试 + 各自在临时目录里的 `tsc` 全部通过。
- `node --test scripts/build_node_test.ts src/agentruntime/plugin/*_test.ts src/cli/plugin_test.ts sdk/plugin/plugin_test.ts`：68/68。
- `npm run test:architecture`：32/32。
- `npm test` 仅剩 `webui/storyboard_test.ts` 的 vendored 字节级还原检查失败：本机 `/home/free/src/deepseek-harness` 检出已与 vendoring 时的版本漂移（例如缺少 `Checkbox.tsx`），属环境/上游差异，与本次改动无关。该用例在没有上游检出时（CI、干净机器）现在会 skipped，而不是把缺失当成通过；其余 vendored 前缀/依赖检查仍照常运行。

## 待续

- 把 `examples/plugin-template` 复制为独立仓库 `opensac-plugin-template`，并发布 1–2 个 pilot 包到 npm（话题标签 `opensac-plugin`）。这是运营/发布动作，仓内已无阻塞项。
- `opensac plugin update` 仍未做：删除 + 重装覆盖当前需求。
