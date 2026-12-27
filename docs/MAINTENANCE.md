# 维护与恢复

本页适合需要检查数据库、批量整理或恢复备份的人。日常使用请先看 [安装指南](INSTALL.md)。所有示例路径均为占位符，请替换为自己的实际路径；不要直接对唯一副本试验。

## 日常检查与导出

先用以下入口查看版本与用法，无须数据库路径，也不会打开数据库：

```sh
node cli.js --version
node cli.js --help
node cli.js history --help
```

所有数据库命令仍须显式提供 `--db`，不会默认访问用户记忆库。读取、导出和维护预览使用只读连接，缺失数据库不会被隐式创建。

```sh
node cli.js --db /absolute/path/memory.db doctor
node cli.js --db /absolute/path/memory.db schema
node cli.js --db /absolute/path/memory.db list --limit 20
node cli.js --db /absolute/path/memory.db search --query "关键词"
node cli.js --db /absolute/path/memory.db history --id 123
node cli.js --db /absolute/path/memory.db export --file /absolute/path/new-export.json
```

`doctor` 检查数据库识别结果并返回记录计数；`schema` 读取结构摘要，均不自动修复。读取 WAL 数据库时，SQLite 可能建立 WAL/SHM 协调文件；这里的“只读”指不修改已提交内容，不承诺目录完全零落盘。

导出使用 formatVersion 2，保留 ID、正文、时间、来源、全部版本与维护批次，不是摘要。导出目标必须不存在，不会覆盖已有文件。

## 暂停、恢复与诊断

自动模式下，模型可通过 `memory_session_pause` 暂停当前会话或项目，并用 `memory_session_status` 获取实际 `scope` 和会话 ID。这两个工具仅在自动模式提供；逐条确认或关闭会话整理时，由用户或管理员通过 CLI 暂停和诊断。恢复在所有模式下都只能由用户或管理员通过 CLI 操作。

下列占位值须替换为已核对的标识：`scope` 使用诊断结果或已确认属于目标项目的记忆条目中的值，会话 ID 使用 Host 中目标会话的实际 ID。不要把目录路径当作 scope，也不要用其他项目或会话的标识代替；暂时拿不到标识时先不要执行。

```sh
node cli.js --db /absolute/path/memory.db status --scope 'actual-scope' --session-id 'actual-session-id'
node cli.js --db /absolute/path/memory.db receipts --scope 'actual-scope' --session-id 'actual-session-id' --limit 20
node cli.js --db /absolute/path/memory.db unresolved --scope 'actual-scope' --session-id 'actual-session-id'
node cli.js --db /absolute/path/memory.db holds --scope 'actual-scope' --session-id 'actual-session-id'
node cli.js --db /absolute/path/memory.db pause --level session --scope 'actual-scope' --session-id 'actual-session-id'
node cli.js --db /absolute/path/memory.db resume --level session --scope 'actual-scope' --session-id 'actual-session-id'
```

项目级暂停／恢复改用 `--level project --scope 'actual-scope'`。会话与项目暂停独立，解除一层后仍须检查 `pausedBy`。模型不得用 shell 调用 `resume` 自行恢复；暂停期来源恢复后也不能补存。

`status`、`receipts`、`unresolved`、`holds` 均为只读诊断，不创建缺失的状态库，不返回记忆正文、引文、自由文本原因或原始报错。失败回执须由自动流程核对后成功重试，或以 `resolveReceiptIds` 明确处理；诊断命令不会替你确认、解决或删除失败。

项目的写入队列以 `projectBlockedCount` 和 `projectQueueFull` 为准。队列统计 `started`、`failed` 和 `related_not_saved`，跨会话累计，常规上限为 32。待重新审阅的 `needs_review` 不占写入名额，但会阻止覆盖该回执的本会话窗口完成。`unresolved` 列出这两类尚待处理的回执。`needsReviewCount` / `projectNeedsReviewCount` 单独统计待重新审阅项。`pendingCount` / `projectPendingCount` 只统计显式暂缓的 `held`，暂缓不阻塞，也可能随保留周期轮换。

CLI 可在进程重启后发现已经落盘的待审阅回执。若状态库不可写或待审阅回执区已满，尚未落盘的失败只能由活动进程中的 `memory_session_status` 提示，CLI 无法报告这些内存状态。旧 review 过期、被替换、热重载或重启后须重新按可见来源审阅。若回执状态是 `started` 或正文提交状态不明，应先核对记忆记录和版本，避免重复写入。

`lastSavedAt` 取自当前诊断范围内仍保留的最近一次成功写入回执。空值仅表示没有找到此类回执。如果自动工具根本未出现，先查看 Host 启动日志是否加载了插件。数据库完整性、空队列及回执时间都无法证明 Web 会话已启用自动整理。

若旧会话已无法继续，由用户或管理员先省略 `--session-id` 查阅项目的回执，并核对相应记忆实际结果，再明确处理指定 ID：

```sh
node cli.js --db /absolute/path/memory.db holds --scope 'actual-scope' --limit 32
node cli.js --db /absolute/path/memory.db unresolved --scope 'actual-scope' --limit 32
node cli.js --db /absolute/path/memory.db resolve-receipts --scope 'actual-scope' --receipt-ids 'reviewed-receipt-id-1,reviewed-receipt-id-2' --resolution handled_externally
```

`--resolution` 只接受 `handled_externally`（已在外部核对处理）或 `deliberate_skip`（明确放弃处理）。每批须显式给出同 scope 的 1–32 个不同未解决回执 ID；任一 ID 不存在、跨 scope 或已解决都会整批拒绝。该命令只追加不含正文、引文和自由文本原因的 `admin_resolve` / `admin_resolved` 审计回执，并将指定旧回执链接到它；不修改记忆、不推进会话游标、不解除暂停，也不证明事实已经保存。回执仍遵守既有保留上限。模型不得自行通过 shell 调用此管理员入口；自动流程的 `resolveReceiptIds` 仍只能处理本会话、本项目的回执，不得借此清除其他会话。

**管理员 CLI 的 `edit`、`import`、`maintenance --apply` 等命令直接操作数据库，不受模型暂停拦截。** 暂停是插件模型工具的保护，不是文件权限或管理员权限控制。执行管理写入前，仍须明确操作范围并核对当前版本。

## 批量整理

维护计划支持 `update`、`retire` 和 `split`。每项必须包含当前 `revision` 和原正文 SHA-256，先预览，核对后才应用：

```sh
node cli.js --db /absolute/path/memory.db maintenance --plan /absolute/path/reviewed-plan.json
node cli.js --db /absolute/path/memory.db maintenance --plan /absolute/path/reviewed-plan.json --apply
```

下面仅为结构示例。ID、版本、哈希和正文必须从目标库实读并审阅，不能照抄：

```json
{
  "batchId": "reviewed-batch-unique-id",
  "items": [
    {
      "id": 123,
      "expectedRevision": 2,
      "expectedContentHash": "sha256-of-original-content",
      "action": "update",
      "text": "保留范围、条件和必要原因的完整事实。",
      "tier": "archive",
      "kind": "constraint",
      "sources": [
        {"type": "legacy_memory_revision", "ref": "memory:123@2"}
      ]
    }
  ]
}
```

- `update`：生成新版本；修改事实正文会清除旧核验。
- `retire`：退出普通检索和提示，保留历史。
- `split`：拆出至少两条独立事实，原条目标记 `superseded`，新事实继承范围并引用原版本。

预览和应用共享校验。冲突或任一项失败会回滚整批；同一 `batchId` 和相同计划重复应用返回已有结果，换计划复用批次 ID 会被拒绝。普通计划不隐式迁移 scope。

其他命令包括 `show`、`edit`、`tag`、`pin`、`merge`、`confirm`、`forget` 和 `import`。编辑、停用和合并要求当前版本；核验只支持逐条提供新证据，不支持批量“确认全部”。

## 恢复与回滚

完整 JSON 可用 `import --file` 导入已初始化、没有冲突 ID 的 v3 库。精确导入校验完整版本链与维护批次，冲突时拒绝整批，不重新摘要、查重或改写时间。事实有效期随版本来源保留；当前 CLI 没有单独设置有效期或指定适用时点的参数。请在隔离目标上先验证恢复，保留原备份。

记忆导出不包含旁边的 `<数据库路径>.automatic.sqlite` 状态库。它保存暂停边界、回执与未解决状态，不能因为恢复了记忆正文就假定它们也已恢复。若需完整备份或迁移，应先冻结所有写入、关闭连接，再分别保留两个库的一致备份；不要用删除状态库的方式“修复”暂停或失败。两个库的写入不构成跨库原子事务，中断后的 `started` 回执需要结合实际记忆核对。

恢复前先确认备份布局受当前版本支持，冻结全部写入并关闭连接，再恢复一致性备份。不得在打开的连接上直接覆盖数据库。

解除冻结后若有新写入，不可直接用旧快照覆盖。应基于当前版本生成受 CAS 保护的补偿修改，保留后续独立变化。本项目不提供自动跨越后续修改的智能逆向合并。

恢复后应核对 SQLite 完整性和外键、历史链、来源、检索以及关键约束。只有备份文件存在，不能表示恢复已经验证。数据库导出也不包含 DSH 自身保留的会话、投影缓存或可选 Markdown 镜像；这些文件有各自的保留周期。
