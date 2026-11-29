# 安装与数据安全状态

> 当前恢复分支尚未完成旧库迁移和真实宿主验证，**此版本禁止安装或启用**。

## 兼容目标

目标配置路径为 `$DSH_HOME/memory/ltm.db`，延续旧版默认位置。当前开发 schema 与旧库尚未完成迁移适配；未知或已有对象的数据库应 fail-closed，不执行隐式改写。不要在真实 profile 启动此分支，也不要在真实库上尝试 migration。

## 当前验证范围

- `npm run check`：检查独立 JavaScript 入口。
- `npm test`：只在 OS 临时目录创建数据库，验证现阶段工具、数据字段和 CAS。
- DSH `defineTool` 探针：在临时进程编译参数 schema；尚未跑真实 Cordis boot probe。

这些检查不等于旧 schema 兼容、迁移完整或可安装。

## 后续允许部署的必要条件

1. 实现对历史 schema 的只读分类和显式、备份优先迁移。
2. 已实现的自动项目 scope 通过真实 Cordis boot probe，并完成提示预算和管理 CLI 合同。
3. 合成库测试覆盖 SQLite 一致备份、WAL、失败回滚及恢复。
4. 完成真实 Cordis boot probe 和实际打包文件检查。
5. 完成上述验收后，再由用户单独确认是否安装到 profile；本项目不会自行安装或修改真实数据库。

更详细的阶段和验收标准见 [PROJECT-DESIGN.zh-CN.md](PROJECT-DESIGN.zh-CN.md)。
