# sessions.db 被写入探针截断

- 日期：2026-10-18
- 关联：WebUI `session.listPersisted` 报 `database disk image is malformed`
- 涉及模块：`src/session/manager.ts`（`resolveEntryWriteTarget`）、`src/session/manager_test.ts`
- 状态：fixed

## 现象

WebUI 侧栏请求 `session.listPersisted` 返回：

```text
core rpc session.listPersisted: database disk image is malformed
```

磁盘上的 `sessions.db` 是 **0 字节**，旁边留着 `-wal` / `-shm`；Core 进程仍能读到内存里的旧页，所以错误在重启前后表现不一致。

## 根因

`Manager.resolveEntryWriteTarget()` 在每次 `writeEntry` 前做“数据库是否可写”的探针：

```ts
nodeRuntime.openSync(dbPath, { write: true })
```

`src/platform/runtime_core.ts` 的 `optsToFlags` 把 `{ write: true }` 映射为 Node 的 `"w"`，即 `O_WRONLY|O_CREAT|O_TRUNC`。于是**每一次会话条目写入都会先把 `sessions.db` 截断为 0 字节**。

在 WAL 模式下，运行中的连接仍持有内存页，所以 `listPersisted` 一段时间内还能工作；一旦主文件被截断、WAL 在重启时被 SQLite 丢弃，数据就不可恢复，后续查询报 `malformed`。

## 修复

探针改为不截断的写打开：

```ts
nodeRuntime.openSync(dbPath, { write: true, truncate: false }) // -> "r+"
```

文件不存在时仍然抛错并落回“DB 层负责创建”的路径，语义不变。

## 回归测试

`src/session/manager_test.ts` 新增：

- `session manager: entry writes never truncate the database`
  - `init()` + `appendMessage()` 后断言 `sessions.db` 大小 > 0；
  - 同时用 `listForDir` 确认会话仍可投影。

这个断言在旧实现下立即失败（主文件为 0），在 `truncate: false` 下通过。手工跨进程验证同样通过：创建会话 → 停止 Core → 重启 Core → `session.listPersisted` 仍返回该会话。

## 注意

- 已经发生的 0 字节数据库无法从空的 `-wal` 恢复；修复只能阻止再次发生。发现损坏时先停止 Core，再移走 `sessions.db`、`sessions.db-wal`、`sessions.db-shm` 让下一次启动重建。
- 诊断时**不要**在 Core 运行期间用外部 `sqlite3` 打开同一个 WAL 数据库；它会参与锁与恢复，可能让问题更难判断。
