# 参与贡献

感谢你愿意把 DSH 长期记忆用得更顺手。发现问题、补充文档、分享失败案例，都是很有价值的贡献。

## 反馈问题

请在 [Issues](https://github.com/overspread/dsh-ltm-standalone/issues) 尽量提供：

- DSH、Node.js 和插件版本，以及操作系统。
- 使用的模式：自动整理、逐条确认，还是显式管理。
- 是否暂停过保存；如有关联，提供脱敏后的回执状态或代码，不必提交正文。
- 最小复现步骤、预期行为和实际结果。
- 脱敏后的工具返回或报错；如果涉及错误记忆，保留必要的条件和前后变化。

请勿上传真实数据库、完整会话、密钥、令牌或私人信息。用临时库和虚构内容复现通常就够了。若不确定某段日志能否公开，先只描述现象。

插件版本可在源码或安装目录运行 `node cli.js --version` 查看；`node cli.js --help` 查看命令用法，两者均不访问数据库。

## 本地开发

以下开发、评估和发布命令用于源码仓库。打包安装不包含 `scripts/`、测试和评估语料；参与开发请先克隆仓库。

需要 Node.js 24+。在仓库目录安装依赖后运行：

```sh
npm ci
npm run check
npm test
npm run eval:semantic -- --validate
```

测试应只使用临时目录，不访问默认用户数据库。涉及插件挂载时使用隔离 Host；不要通过改真实 profile、运行时软链或活动源码来代替正式插件管理。

`eval:semantic -- --validate` 只校验合成语料，不调用模型，也不产生模型质量成绩。要评估真实模型，需要显式配置适配器：

```sh
npm run eval:semantic -- --adapter /absolute/path/adapter.mjs --repeats 3 --out /absolute/path/new-report.json
```

适配器需导出 `async next({ messages, tools, signal })`，实现示例合同见 [评估脚本](scripts/evaluate-memory.mjs)。模型调用可能收费；报告需注明模型、重复次数及代码指纹，把服务错误与语义失败分开。合成案例和自动规则不代替人工审阅；开启 `--trace` 会保留完整评估上下文，仅对可公开的合成内容使用。

性能基准使用 1000／10000 条合成记忆，分别测试单项目（`single`）与混合项目（`mixed`），临时数据库结束后删除：

```sh
node scripts/benchmark-memory.mjs --sizes 1000,10000 --layouts single,mixed --out /absolute/path/new-benchmark.json
node scripts/benchmark-memory.mjs --sizes 1000,10000 --layouts single,mixed --compare /absolute/path/reference-benchmark.json --out /absolute/path/new-comparison.json
```

`--out` 必须是新文件；`--compare` 读取已有报告，要求规模、布局、采样与预热参数一致，并核对语料和结果摘要，再比较耗时。报告包含中位数、P95、内存与源码指纹；本机表现受硬件和负载影响，不作通用性能保证。

发布前可运行独立的冷安装与打包检查，过程需要网络，只在临时目录安装依赖，不连接用户 profile：

```sh
npm run verify:release
npm run verify:release -- --sdk 0.2.3-alpha.3
npm run verify:release -- --sdk 0.4.0-alpha.2
```

默认使用锁文件中的 0.2.3-alpha.2 做兼容性回归。使用 `--sdk 0.4.0-alpha.2` 可验证当前宿主的会话创建和记忆状态读取接口。

这些检查覆盖依赖安装、回归、语料结构、包边界、打包后的调用方导入和浏览器入口注册；不会证明真实 Host 的安装状态、页面交互、模型表现或崩溃恢复。

## 分享当前安装包

在源码仓库运行以下命令，指定一个不存在的输出目录：

```sh
npm run verify:release -- --out-dir /absolute/path/new-current
```

全部检查及打包后的 CLI 验证通过后，才输出 `dsh-ltm-current.tgz` 和 `SHA256SUMS`。输出目录已存在时拒绝覆盖；省略 `--out-dir` 只验收，不留安装包。命令不执行发布，也不读取用户记忆库。

分享这两个文件即可。收件人在同一目录核对校验值，再解压安装包：

```sh
# Linux
sha256sum -c SHA256SUMS
# macOS
shasum -a 256 -c SHA256SUMS
# 校验通过后解压，将 package 目录添加到 DSH
tar -xzf dsh-ltm-current.tgz
```

Windows PowerShell 可用 `Get-FileHash .\dsh-ltm-current.tgz -Algorithm SHA256`，与 `SHA256SUMS` 中的值核对后再解压。打包内容不含测试、评测语料、依赖目录或用户数据库；安装步骤见[安装指南](docs/INSTALL.md)。

CI 配置为 Linux、macOS、Windows 与两种受支持 SDK 的矩阵，成功任务上传安装包和校验值，保留 1 天。本机运行只证明当前平台的结果，其他平台是否通过应以各自 CI 任务为准。

## 提交改进

- 优先提交范围清楚的小改动，说明解决的问题与验证方式。
- 改变数据、工具参数或配置合同时，同步补充测试与文档。
- 保留范围、来源、条件和历史；不要为缩短正文而丢掉限制。
- 不用相似度、较新时间或模型自述代替覆盖依据。
- 新增写入口时覆盖暂停保护和暂停期来源排除；不能让模型通过另一个工具自行恢复。
- 区分事实适用期、记录时间与核验时间；端点省略与 `null` 清除都要测试。
- 涉及数据库格式时，明确支持的数据库布局与恢复路径。

如果想引入向量检索、图谱、后台模型或云同步，建议先开 Issue，说明当前方案解决不了的实际案例、收益以及新增依赖。
