# WebUI 新建会话工作目录选择

- 日期：2026-12-16
- 关联：`docs/proposal/everything-is-a-plugin-proposal.md` §12（WebUI 是 Core 投影）
- 涉及模块：`src/platform/directory_picker.ts`、`src/core/runtime_host.ts`、`src/architecture/guard.ts`、`webui/src/{core-client,index,store,session-store,settings-store}.ts*`、`webui/src/shell/{conversation,workspace_picker}.tsx`
- 状态：done

## 决策

- 主要入口改为 Core 宿主打开系统原生目录选择器（`manage.workspace.pick`，`src/platform/directory_picker.ts`）：
  - macOS：`osascript -l JavaScript` + NSOpenPanel（安装 Edit 菜单使路径输入可粘贴）；
  - Linux：`zenity --file-selection --directory`，缺失时回退 `kdialog --getexistingdirectory`；退出码 1 视为用户取消；
  - Windows：`powershell.exe`（或 `pwsh`）以 STA 模式打开 `System.Windows.Forms.FolderBrowserDialog`，并设置 `windowsHide` 隐藏控制台；
  - 返回真实目录绝对路径，取消返回 null；缺少平台工具时明确报错。
- 保留 `manage.workspace.browse { path? }` 作为远程/无桌面环境下的应用内回退浏览器：将 `~` 展开为 home 后解析绝对路径，校验目录存在并返回真实路径、父目录、home 和最多 500 个非隐藏子目录。
- `CommandOptions` 新增 `windowsHide`，由 Node child_process 透传，原生选择器及未来 Windows 子进程可避免闪现控制台窗口。
- `CoreClient` 增加 `browseWorkspace(path?)`；`openSession` 支持可选 `workDir`，resume 时传递当前 workspace。
- 会话 hero 中原本 disabled 的 workspace chip 启用：点击直接调用 Core 原生目录选择器，选中后切换 workspace；原生选择器不可用（如无 zenity/kdialog 的 headless Linux）时，自动打开 `WorkspacePicker` Modal 作为应用内回退（并可显示原生报错），支持路径输入、Up/Home、双击目录或 “Use this directory”。
- 选择目录后 shell 原子切换：
  - `ConversationStore.startNew(newWorkDir)` 清理旧会话并在新目录创建 Core session（`session.create{workDir}`）；
  - `SessionListStore.setWorkDir` 清空旧选中并按新目录重新 `session.listPersisted`；
  - `SettingsStore.setWorkDir` 让后续设置读取使用新目录；
  - `handledSelection` 置空避免 selection effect 再铸一个孤儿 session。
- 不把 workspace 写进 localStorage 或 settings；当前选择是页面内状态，默认来自 `opensac web` 注入的 workdir meta。

## 验证

- `src/core/workspace_browse_test.ts`：目录列表、隐藏目录过滤、父目录、非目录与缺失路径错误。
- `webui/src/session_store_test.ts`：切换 workspace 清除选中并重新按新目录列表。
- `webui/src/conversation_test.ts`：`startNew(newWorkDir)` 把新目录传给 Core `session.create`。
