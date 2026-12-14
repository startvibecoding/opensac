# plugin-npm-channel — 插件 npm 分发通道

- 日期：2026-10-15
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §8（多仓第三方插件工作流：分发）、§6.5（安装即授权声明）、§10.1（P3 行）
- 涉及模块：新增 `src/agentruntime/plugin/npm_source.ts`（+测试）；`src/cli/plugin.ts`、`src/cli/command.ts`
- 状态：done（模板仓、试点插件、CI 契约测试仍是 P3 剩余项）

## 背景

P2 的 `opensac plugin install` 只接受本地目录，并对 npm spec 直接报 "not supported yet"。方案 §8 写明的分发通道是 npm（话题标签 `opensac-plugin`），没有它，"多仓第三方插件"就只能靠用户手工 `git clone` 到全局目录——那不是分发，是让用户替 host 做装载。

## 关键决策

### 1. npm 做解析，host 不做

host 不实现 registry 协议、版本区间、tarball 解包，只跑机器上已有的 npm：`npm install --prefix <stage> --no-save --ignore-scripts --no-audit --no-fund <spec>`。装完的包在 `<stage>/node_modules/<name>`，交给**同一个** `readPackage` 做 manifest 校验——本地安装与 npm 安装自此共用一条 manifest 门。

### 2. `--ignore-scripts` 是安全边界，不是优化

"安装即授权声明"（§6.5）与"安装不自动执行 postinstall 之外的逻辑"（§8）在这一个 flag 上成立：装插件是写盘 + 授信，不是运行它的代码。同理 staging 用私有临时目录，`--no-save` 不往用户目录写 package.json。

### 3. 先校验、后落盘、再授信

顺序不可换：staged 包读 manifest → 通过才 `copyDirectory` 进 `<configDir>/plugins/<id>/` → 才 `trustPlugin`。staging 目录在离开作用域时一律删除（成功或失败），所以坏包/非插件包不会在全局插件目录留下残骸，也不会顺带获得信任。

### 4. 一个命令两种来源，判据是"路径是否存在"

`looksLikeNpmSpec(spec, exists)`：磁盘上存在的按本地包处理，其余交给 npm。这样 `opensac plugin install ./my-plugin` 与 `opensac plugin install @acme/opensac-search` 是同一个子命令，不需要用户先声明"我用哪种通道"。

### 5. Windows 上不 spawn `npm`

Windows 的 `npm` 是 `.cmd` shim，无 shell 的 spawn 会被拒（CVE-2024-27980 之后的 Node 一律如此）。`npmProgram()` 在 Windows 上改用 `process.execPath` + `npm-cli.js`（在 node 可执行文件旁两个已知布局里找），POSIX 仍是裸 `npm`。这是本模块唯一与平台相关的分支，且有单测钉住形状。

## 契约如何证明

- `src/agentruntime/plugin/npm_source_test.ts`（4 例）：spec → 包名（scoped/带范围/裸名/空白）、"存在的路径不是 spec"、本平台 npm 程序可运行（Windows 断言走 npm-cli.js）。
- `src/cli/plugin_test.ts`（+1 例）：注入 `stagePackage` 复现"staged 包 → 校验 → 落盘 → 授信"全链，断言 `list` 里出现 `source:"global"` 且 `trusted:true`——npm 装进来的插件与本地装的**不是第二等公民**；另一例断言 staging 抛错时退出码 1 且不落盘。
- `PluginCommandOptions.stagePackage` 是测试缝：不碰网络、不跑用户机器上的 npm，其余全是真路径。

## 6. 发布包必须自带 SDK，否则"一个公开契约"只对仓内成立

§11 风险 5 要求"发布包内 `sdk/` 需以可 import 类型子路径导出，与 esbuild 外置依赖机制一致性需在 P2 前验证一次"——验证的结果是**它当时并不成立**：`dist/node` 只发 `bin/ stats/ context/ platform/ webui/`，一个仓外插件无处依赖 `opensac/sdk/plugin`。本次补上：

- `scripts/build_node.ts` 的 `ASSETS` 增加 `sdk`，`files` 增加 `sdk/`，并在生成的 `package.json` 里加**加法式** `exports`（`.` → CLI、`./sdk/*`、`./webui/*`、`./package.json`）。用通配符而不是罗列模块，是为了不给未来的 SDK 模块预设一扇窄门。
- 拷贝时跳过 `*_test.ts`：发布的是契约，不是本仓的测试套件；装包的人不该收到另一个项目的测试。
- `scripts/build_node_test.ts` 新增两例钉住 `files`/`exports`/真实落盘形状。

## 7. 契约测试打发布包，不打源码树

`src/agentruntime/plugin/published_contract_test.ts` 跑**真 bundle**（`dist/node/bin/opensac.js`，`OPENSAC_DIR` 指向临时目录）：装一个只用公开契约的 out-of-tree fixture 包 → `plugin list --json` 看到 `source:"global"` 且 `trusted:true` → 包真的落在 `<configDir>/plugins/<id>/` → remove 后列表为空。CI 在 "Build the Node package" 之后加了一步专门跑它（`.github/workflows/ci.yml`），这正是 §10 P3 验收"用发布版 `opensac-installer` 进 CI"的那一条。`src/testing/mod.ts` 因此新增 `test.skipIf`：没有 bundle 的源码检出里这两例报 skipped 而不是静默空跑。

## 待续

- 模板包与两个试点插件已按仓外仓库形状落在 `examples/plugin-template/` 与 `examples/plugins/{agent-todo,clock}/`，并由 `npm run test:plugins` 用构建出的 bundle 驱动它们的黑盒契约测试（详见 `p3-pilot-packages.md`）。真正复制为仓外仓库并发布 npm 仍是运营动作，仓内无阻塞项。
- `opensac plugin update`（升级到新版）未做：删除 + 重装已覆盖当前需求，等有插件真的需要 in-place 升级再开。
