## Uni Memory

仅当当前项目根目录存在 `docs/memory/` 目录（由 `uni-memory init` 初始化）时启用以下规则：

- **任务开始前**：优先运行 `uni-memory context <目标文件>` 或 `uni-memory search "<关键词>" --brief`，按需通过 `uni-memory get <id>` 查看最多 3 条相关记忆。
- **任务结束前**（完成功能、修复缺陷、重构、依赖升级或技术决策）：先做记忆闸门自检——有可复用、非显而易见、项目相关的结论时，加载 `uni-memory` 技能并通过 `uni-memory new --body` / `edit` 与 `uni-memory check` 写入 `docs/memory/`；没有则回复“本次无可复用记忆”，严禁写入任何 Agent 私有记忆。

若当前项目根目录不存在 `docs/memory/`，完全跳过 Uni Memory——不要自动创建 `docs/memory/`，也不要在回复中提及。
