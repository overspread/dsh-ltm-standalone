# dsh-ltm 完整功能恢复项目设计

> 状态：设计基线，分阶段实施中。P0 设计、P1 工具合同、P2 scope/生命周期、P3 混合搜索/提示预算和 P4 CLI/JSON 管理已完成临时验证；P5 仅完成只读分类/备份前置能力；旧 SQLite schema 迁移和完整 DSH Host boot probe 仍未完成。未完成前不得安装到 profile 或打开真实数据库。
> 目标：以现有旧版 `@tr1v3r/dsh-ltm` 0.3.5 的行为合同为基线，恢复被独立重写版遗漏的功能；不把精简版当作兼容升级。

## 1. 背景与纠正

之前的独立重写只保留了 SQLite、CJK 检索、`core/archive`、CAS、历史和有限提示召回，并改用了 `ltm_*` 工具及新的数据库路径。它不是旧版的兼容升级。

本项目改以旧版插件为兼容基线：

- 旧版行为参考：`@tr1v3r/dsh-ltm` 0.3.5；实现、测试、文档和历史均不复制。
- 旧版默认数据库：`$DSH_HOME/memory/ltm.db`；当前真实数据库在升级前保持不变。
- 新的独立仓库只作为恢复工程的代码承载，不得覆盖旧插件或真实数据库。
- 每个阶段必须先在临时数据库、临时 HOME 和临时 Cordis 容器中验证，再考虑发布或安装。

## 2. 兼容目标

### 2.1 工具合同

保留旧版模型可见名称和参数：

| 工具 | 作用 | 兼容要求 |
|---|---|---|
| `memory_write` | 新建记忆、去重检查、标签、置顶 | 保留旧参数和返回字段；重复项默认不写入，`force` 才强制写入 |
| `memory_search` | CJK 感知搜索和混合排序 | 保留查询、limit、scope 可见性和 revision 返回 |
| `memory_forget` | 删除可见记忆 | 保留旧的无 CAS 调用；支持可选 `expectedRevision` |
| `memory_update` | 原 ID 更新 | 保留 tags、pinned、CAS 和结构化错误 |
| `memory_confirm` | 确认记忆仍然有效 | 支持单条和 `*` 批量确认 |
| `memory_list` | 过滤浏览和跨项目管理 | 保留 tags AND、scope、stale、limit |
| `memory_list_page` | 有界游标分页 | 保留稳定 keyset cursor 和 scope 限制 |
| `memory_merge` | 合并重复项 | 保留目标/来源 CAS、标签并集和事务原子性 |

可提供 `ltm_*` 作为显式兼容别名，但不能用别名替换 `memory_*`，也不能要求用户改写已有调用。

### 2.2 配置合同

恢复并验证以下配置：`path`、`defaultScope`、`autoProjectScope`、`escapeSequences`、`promptRecentCount`、`promptMaxChars`、`promptMaxTokens`、`promptTokenizerPath`、`maxTextChars`、`searchLimitDefault`、`searchLimitMax`、`promptOrder`、`dedupeThreshold`、`dedupeCosineThreshold`、`staleAfterDays`。

配置错误必须在插件启动时失败，不延迟到第一次工具调用。

### 2.3 数据与生命周期合同

- 记忆字段至少保留：ID、正文、tags、scope、pinned、created/updated 时间、review 时间、revision、tier/status。
- `autoProjectScope` 根据 agent 会话 cwd 和 Git common directory 计算项目 scope；不把绝对路径写入记忆。
- 搜索和自动提示默认只看当前项目与 global；显式管理面可跨项目。
- 非 forced 写入执行近重复检测；相似项返回候选，不静默覆盖。
- `core` 自动召回；`archive` 按需搜索；stale 只产生诊断/显示信号，不自动删除。
- 更新、确认、删除、合并使用同一事务内的 revision CAS；错误只返回元数据，不泄露正文。

## 3. 功能分阶段实施

### P0：基线和合同冻结

交付：本设计文档、旧版工具/配置/CLI 清单、兼容字段清单和独立编写的兼容测试计划。实际数据库 schema 只在用户明确允许后对副本读取，不依赖真实库。

验收：没有任何 profile 写入；确认旧版文件、公开仓库和真实数据库路径分离。

### P1：兼容存储内核和工具

交付：以旧版 v3 数据模型为目标的 store、`memory_*` 工具、结构化错误、CAS 和分页。

验收：旧版工具调用样例逐项通过；新旧数据库都能在只读测试副本上识别；不使用 `ltm_*` 替换旧合同。

### P2：scope 与生命周期

交付：自动项目 scope、global 可见性、tags、pinned、review/stale、confirm、merge、近重复检测。

验收：跨项目隔离、global 记忆、重复拒绝、force、确认清 stale、合并原子性和 CAS 冲突均有测试。

### P3：搜索与提示预算（核心实现已通过临时测试）

交付：FTS5 CJK 基础检索、BM25 + 字符 n-gram/CJK token 混合重排、可配置字符预算、可选本地 tokenizer token 预算、escape sequences、pinned 优先和 recent 召回。

验收：已覆盖排序、字符/token 硬约束、本地 tokenizer、转义、pinned 优先及最终渲染的选择/截断/遗漏统计；另以安装版 Cordis Context、实际 `defineTool` 和临时 service fixtures 完成 apply/注册/卸载烟测。仍需完整 DSH Host boot 验证实际 tools、systemPrompt 与 workingDirectory provider 装配。

### P4：CLI 与数据管理（核心实现已通过临时测试）

交付：`list/search/show/edit/tag/pin/merge/confirm/forget`，以及 `doctor`、`export/import`。所有命令要求显式 `--db`，输出 JSON；修改操作支持/要求 revision guard，导出保留 revision history。

验收：已覆盖 JSON 输出、未知参数拒绝、只读 doctor、不隐式创建数据库、导入冲突 ID 不覆盖且事务回滚、导出不覆盖已有文件和历史恢复。`export/import` 当前是独立 JSON 格式，不等价于旧 SQLite schema 迁移。

### P5：显式迁移与回滚（安全前置部分完成）

已实现只读 schema 诊断和一致备份基元：当前仅能将本项目开发 schema v2 识别为 `development-current`；版本号落在 v1/v2/v3 但缺乏已验证结构签名的数据库只标记为 `versioned-unverified`，绝不按猜测迁移。SQLite backup API 在临时 WAL 库中验证包含已提交数据，并输出 SHA-256、拒绝覆盖备份目标。

未实现：旧版 v1/v2/v3 的独立 schema 签名和字段映射、显式 upgrade-schema、迁移锁内复核、失败回滚、旧 `dsh-memory` 转换。完成这些项需要可信的旧 schema 合同；不得通过真实数据库试探。

最终验收仍要求空库、未知库、伪造库、未来 schema、WAL 中已提交数据、并发升级和备份恢复均在合成库验证；默认打开绝不隐式迁移。

### P6：可选自动会话记忆（新需求，不冒充旧版能力）

这是独立于旧版兼容恢复的新增功能：会话结束/检查点生成候选摘要，先向用户确认，再写入 `memory_write`。默认关闭，不自动把整段会话写入数据库。

## 4. 数据库和发布策略

- 默认兼容路径保持 `$DSH_HOME/memory/ltm.db`；不得把旧数据改写到 `dsh-ltm-standalone.sqlite` 后就宣称完成迁移。
- 迁移前必须停止写入并生成 SQLite 一致备份；备份路径、校验值和恢复步骤写入报告。
- 新版本先作为未启用 bundle 发布；通过临时 profile 验证后，才询问是否安装当前 profile。
- 公开仓库每一版必须附带新增、调整、移除和修复清单；未恢复的功能必须明确列为未完成。当前恢复分支仍是开发态，旧 schema 迁移和真实 Cordis boot probe 尚未完成，不安装到 profile。

## 5. 测试策略

- 单元测试：store、schema、scope、dedupe、CAS、prompt renderer、token budget、CLI parser。
- 合成数据库测试：迁移、备份、WAL、回滚、导入导出和并发复核。
- 宿主探针：工具注册、scope 解析、提示段、卸载清理。
- 兼容回归：旧版调用样例和旧数据库副本不能丢正文、tags、scope、pinned、时间戳和 revision。
- 发布前检查：typecheck、全量测试、构建、实际打包文件、临时 profile；真实 profile 和真实库只在用户明确确认后执行。

## 6. 当前明确不做的事

- 不删除旧插件源码、旧数据库或旧备份。
- 不把当前精简独立版直接安装到 profile。
- 不把“测试通过”写成“旧功能已全部恢复”。
- 不默认启用自动会话总结和自动保存；它必须经过单独设计、确认和隐私审查。

## 7. 完成定义

只有在 P1–P5 的兼容测试全部通过，并且旧版工具、配置、CLI、迁移和数据完整性逐项有证据后，才称为“兼容优化版”。P6 自动会话记忆另行标记为新增功能，不得混入旧版完成声明。
