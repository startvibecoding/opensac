# WebUI 恢复 dsh 主题与 app chrome

- 日期：2026-10-18
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12.2（WebUI 是 Core 投影，展示层来自 dsh）
- 涉及模块：`webui/src/index.html`、`webui/src/app.css`、`webui/src/index.tsx`、`webui/src/shell/{app_frame,sidebar,conversation,settings,theme}.ts*`、`webui/vendored/{chrome,theme,screens}/`
- 状态：done

## 现象

WebUI 能渲染 DOM，但看起来“样式都没了”：文字和背景接近同色，侧栏/会话区没有 dsh 的层次感。

## 根因

两个独立问题叠在一起：

1. **dsh 的 palette 是按 `body[data-ds-dark-theme]` 切换的**（`ui-theme/src/boot-theme.ts`）。WebUI 从未写这个属性，所以 `--osaw-alias-*` 全部解析成 light palette；而手写 CSS 又把 body 背景回退成深色 `#101014`，于是出现深底深字。
2. 手写 chrome 使用了不存在的 token 名（`--osaw-alias-bg-canvas`、`--osaw-alias-border-subtle`、`--osaw-alias-label-danger` 等）。这些名字只在 fallback 里“看起来能用”，不会跟随 dsh 的浅/深色切换。

## 修复

- `index.html` 增加 dsh 同款 boot 行：
  - head CSS 先按 `prefers-color-scheme` 涂画布，避免首帧闪白/闪黑；
  - body 前的内联脚本设置 `document.body.toggleAttribute("data-ds-dark-theme", dark)`，并写入默认字号变量 `--osa-content-font-size` / `--osa-code-font-size` / `--osa-terminal-font-size`。
- `styles.css` 全部改用 vendored token 的真实名字：
  - `--osaw-alias-bg-base`、`--osaw-alias-bg-layer-1`、`--osaw-alias-border-l2/l3`；
  - `--osaw-specific-sidebar-fill`、`--osaw-specific-sidebar-nav-item-active`、`--osaw-specific-bubble`、`--osaw-specific-input-major`；
  - `--osaw-radius-*`、`--osaw-elevation-soft`、`--osaw-alias-settings-card-fill`；
  - 错误/成功/警告分别用 `state-error-primary` / `state-success-primary` / `static-amber-400`。
- 按 dsh 的 app chrome 重写 shell：侧栏填充与分隔线、会话 header 的 76px 行、transcript 的 `--osa-chat-content-width` 内容轴、composer 的 952px 卡片（radius-panel + elevation-soft）、user message 右侧 bubble。
- 设置/附件屏改成 dsh 的 card 表面（`settings-card-fill` + `border-l3`）。

## 注意：发布包里的 WebUI 是另一份副本

`opensac web` 从已安装的 bundle 启动时，`webDistCandidates` 会优先解析 `dist/node/webui/dist`（`scripts/build_node.ts` 的复制产物），而不是仓库里的 `webui/dist`。只跑 `npm run webui:storyboard` 后重启服务，浏览器拿到的仍是旧 CSS/HTML；必须再跑一次 `npm run install:cli`（或 `make node-build`）让发布目录同步。本次就是先看到“改了没生效”，确认是这份 stale copy。

## 契约如何证明

用 Chrome headless + CDP 读取计算样式（服务 `http://127.0.0.1:4096`）：

```text
LIGHT bodyBg rgb(255,255,255) bodyColor rgb(15,17,21) sidebar rgb(249,250,251)
DARK  bodyBg rgb(21,21,23)   bodyColor rgb(249,250,251) sidebar rgb(27,27,28)
DARK  composer rgb(44,44,46) radius 28px shadow rgba(255,255,255,.2) 0 0 0 .5px, …
```

同一页面切换 `data-ds-dark-theme` 后颜色、边框、composer 表面全部跟随，说明 token 来自 vendored dsh 主题而不是本地 fallback。

## 剩余

- 主题偏好（light/dark/system）已落到 Appearance 行：`shell/theme.ts` 只写 `data-ds-dark-theme` 与 `localStorage`，不进入 Core 的 `settings.json`；`system` 跟随 OS，显式选择不被 OS 变化覆盖。
