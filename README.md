# @overspread/dsh-ltm

> 开发状态：兼容恢复尚未完成。当前分支仅用于隔离测试，**不要安装到 profile，也不要对真实 `$DSH_HOME/memory/ltm.db` 启动插件**。

本项目以旧版 `@tr1v3r/dsh-ltm` 的公开行为合同为目标重新独立实现；未复制旧实现、测试、文档或 Git 历史。恢复阶段、验收条件与未完成项见 [项目设计](docs/PROJECT-DESIGN.zh-CN.md)。

## 当前已实现（开发中）

- 保留原 `ltm_search/read/save/delete/history` 开发接口，并增加八项 `memory_*` 工具名。
- 临时 SQLite schema 支持整数 ID、tags、scope、pinned、复核时间、revision 快照、软删除、过滤和 keyset 分页。
- `memory_write` 支持同 scope 的 Jaccard 与字符 n-gram cosine 候选检测及显式 `force`。
- 通过真实 DSH `defineTool` 编译工具 schema；独立 Node 测试覆盖写入、搜索、更新、确认、分页、合并、CAS、删除和历史。

以上只说明当前代码和临时测试，不代表已通过旧版数据库兼容性验收。

## 尚未完成 / 禁止部署

- 已按 DSH Agent Session 的 workingDirectory 解析不含绝对路径的 Git common-directory scope，并验证 global/current-project 隔离；安装版 Cordis 容器中的插件 apply/工具定义/提示 section 卸载烟测通过（service 使用临时 fixtures），完整 DSH Host provider boot probe 仍待完成。
- 已有只读 schema 诊断和 SQLite 一致备份基元；仅能确认本项目开发 schema v2，旧版 v1/v2/v3 布局仍标记为未验证。显式旧库迁移、迁移锁/回滚和 `dsh-memory` 导入尚未实现；插件空目标路径可能创建当前开发 schema。
- BM25 + CJK token/n-gram 混合重排、字符/token 双预算、本地 tokenizer、escape sequences，以及 CLI/JSON 管理已通过临时测试；旧 schema 迁移和真实 Cordis boot probe 尚未完成。
- 未对安装插件或真实数据库做任何改动。

bundle 配置路径目标为 `$DSH_HOME/memory/ltm.db`。在迁移完成并经用户确认前，不要对该路径执行安装或启动。

## CLI（仅操作显式指定的数据库）

```sh
node cli.js --db /path/to/test.db list --limit 20
node cli.js --db /path/to/test.db search --query "关键词"
node cli.js --db /path/to/test.db doctor
node cli.js --db /path/to/test.db export --file /path/to/new-backup.json
```

可用命令：`list`、`search`、`show`、`edit`、`tag`、`pin`、`merge`、`confirm`、`forget`、`doctor`、`export`、`import`。所有输出均为 JSON；编辑、标签、置顶和合并通过 revision guard 防止覆盖并发更新。`doctor` 以只读方式检查，不会创建数据库；导出拒绝覆盖现有文件，导入保留 revision 历史并拒绝冲突 ID。CLI 强制传入 `--db`，避免默认访问真实库。JSON 导入导出不替代旧 SQLite schema 迁移。

## 本地验证

需要 Node.js 24 或更高版本：

```sh
npm run check
npm test
```

测试仅使用操作系统临时目录，不应访问默认用户数据库。

## 数据与隐私

记忆正文以明文保存在 SQLite。自动提示召回和显式工具结果可能随正常模型请求发送给配置的模型服务。当前代码没有网络客户端或遥测。

## License

MIT. See [LICENSE](LICENSE).
