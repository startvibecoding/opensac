# W7 — 内置插件层可见可见：builtin 的投影 owner

- 日期：2026-10-18
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §6.4（发现源四层叠加）、§7（内置组件"插件化"边界）
- 涉及模块：新增 `src/agentruntime/plugin/builtin.ts`（+ `builtin_test.ts`）；`src/core/runtime_host.ts`（`plugins()`）；`src/cli/plugin.ts`（`list`）；`webui/src/{settings-store.ts,shell/settings.tsx}`、`webui/src/manage*.e2e_test.ts`、`src/core/runtime_host_test.ts`、`src/cli/plugin_test.ts`
- 状态：done

## 现象

WebUI（以及 `opensac plugin list`）的插件面板永远只显示磁盘上的第三方包，内置能力一个都不出现。项目里最常运行的 read/ls/grep/bash 等工具集、plan 工具、browser、图像生成、artifact、skills 这些**编译进 bundle 的能力**完全不可见。

## 根因

提案 §6.4 把发现源写成四层叠加 `builtin → global → project → declared`，但代码只实现了后三层：

- `discoverPlugins` 只扫 `<configDir>/plugins`、`<workDir>/.opensac/plugins`、`settings.json` `plugins` 声明，**没有 builtin 输入**；
- `sdk/plugin/types.ts` 的 `PluginSource` 里有 `"builtin"` 这个字面量，`plugin_host.ts` 的 trust 检查也为它开了口（`source === "builtin"` 视为可信），但**从来没有任何代码产出 source 为 builtin 的行**；
- 于是 `CoreRuntimeHost.plugins()`、`opensac plugin list`、WebUI 面板三处都只看到磁盘内容。文档描述的 builtin 层只存在于文档里。

## 修法：一个 owner，三个消费者

新增 `src/agentruntime/plugin/builtin.ts`：

```ts
builtinPlugins(settings, { capabilities }) => BuiltinPluginDescriptor[]
```

两条不变式：

1. **不发明状态。** 每行的 `enabled` 都来自 Runtime 自己用的那个 reader —— `isPlanToolEnabled`、`isImageGenerationEnabled`、`isArtifactEnabled`，或居民会话的 `capabilityView()` 快照（browser/artifact 以快照为准，无居民会话时 artifact 回退 `settings.json`；browser 默认关）。构建里没有安装的能力就不在表里。
2. **同扇门。** 每行写名字自己贡献的 seam；`builtin:browser` 直接引用 `BROWSER_TOOL_CONTRIBUTION.id` 常量，所以清单与 registry 不可能漂移：一个内置能力不再走贡献门，它也会从这份投影里消失。

三处消费者全部改为读同一个函数：

- `CoreRuntimeHost.plugins()`：builtin 行排在最前（`source: "builtin"`, `trusted: true`, `path: ""`, `apiVersion: PLUGIN_API_VERSION`），再跟 discovery 结果。每行 `reason` 写明是哪条 settings/capability 决定的 `enabled`，UI 直接展示这一句。可加载的 builtin `loaded` 即 `enabled`（编译进来就有），第三方包仍是"居民会话真的载入了才算 loaded"。
- `opensac plugin list`：文本输出变成两段（`Plugin packages` / `Built-in capabilities`），`--json` 保留两层。
- WebUI 插件面板：同样分两段 —— **Built-in capabilities**（enabled/disabled 徽标 + 决定它的一句 reason）与 **Plugin packages**（trusted/loaded）。此前 `PluginRow` 投影丢掉了 `enabled` 字段，这次补上。

## 为什么不做成 PluginHost 装载项

内置能力不是"包"：没有目录、没有 manifest、没有 trust 记录可撤。把它塞进 PluginHost 的 `load()` 会迫使 host 去 `import()` 一个编译期已经存在的模块，还要给编译期存在的东西发一份信任记录 —— 那正是提案 §9 明确不学的 dsh 形态。所以 builtin 是**投影层**，不是装载层；它描述的 enablement 才是 Runtime 真实开关状态。

## 契约如何证明

- `src/agentruntime/plugin/builtin_test.ts`（5 例）：常驻能力常开；`builtin:browser` 的 id 必须等于 `BROWSER_TOOL_CONTRIBUTION.id` 且默认关、给 `capabilities.browser` 后开；`enablePlanTool`/`enableArtifact`/`imageGeneration.enabled` 各自由 settings 驱动（开/关都断言）；每行必须有 reason 与合法 apiVersion。
- `src/core/runtime_host_test.ts`：投影里 builtin 行存在、全部 trusted、至少一个 enabled、`builtin:browser` 无居民会话时为 disabled；`manage.plugins.list` 转发同一份（含 builtin）；第三方包断言按 id 过滤，不再假设列表只有包。
- `src/cli/plugin_test.ts`：`list` 文本含 `Built-in capabilities`，JSON 两层都在；npm 安装路径改为按 id 取行。
- `webui/src/management.e2e_test.ts`：空配置目录下投影不再是 `[]` 而是 builtin 行；已安装插件测试改为按 id 断言，并断言 builtin 仍在同一投影里。
- 截图核对（真 Core + Chrome CDP）：Plugins 面板渲染出 6 条内置能力（core-tools/plan-tool enabled，browser/image-generation/artifact disabled 并各自带原因，skills enabled），下方 Plugin packages 段为空态文案。

## 验证

`npm run check` ✓、`lint` 无新增告警、`fmt:check` ✓；`npm test` 2746/2746。

## 剩余

- builtin 行的 `loaded` 目前等于 `enabled`（编译进来即存在）。若将来要把"某个内置能力本 run 真的注册进了 registry"也区分出来，可让 resident session 暴露 registry tool 名集合，再加 `loaded` 的第二来源；当前没有消费者需要这个精度。
- `enablePlanTool`/`enableArtifact` 的 reason 文案直接写字段名，UI 目前原样展示；本地化留到 TUI/WebUI 共享文案层统一处理。
