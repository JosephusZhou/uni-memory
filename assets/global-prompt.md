## Uni Memory

仅当当前项目已启用 Uni Memory（项目根目录存在 `docs/memory/`，或静默运行 `uni-memory status --check` 返回成功，表明已初始化全局记忆 `~/.uni-memory/`）时启用以下规则；**禁止手动翻查 `~/.uni-memory/` 目录或自行推算存储路径**，一律交给 `uni-memory` CLI 自动路由：

- **任务开始前**：静默运行 `uni-memory context <目标文件>` 或 `uni-memory search "<关键词>" --brief`，按需通过 `uni-memory get <id>` 查看最多 3 条相关记忆。
- **任务结束前（先静默落盘，再发最终回复）**：完成功能、修复缺陷、重构、依赖升级或技术决策后，在输出最终回复**之前**先静默完成记忆闸门自检与写入——**禁止先回复主任务结果再在后面继续调用记忆工具**。有可复用、非显而易见、项目相关的结论时，加载 `uni-memory` 技能并通过 `uni-memory new --body` / `edit` 与 `uni-memory check` 写入（**严禁绕过 CLI 直接创建/编辑记忆文件**，CLI 会自动按当前作用域与格式写入 `memory.db` 或 `.md`）；严禁写入任何 Agent 私有记忆。
- **极简回报（1–3 行）**：不要播报记忆检索/写入过程或复述记忆正文；仅在主任务回复**末尾**用 1–3 行告知最终结果（如 `记忆：新增/更新 <id>（一句话标题）`，SQLite 模式勿写成 `.md`；无可复用结论时只写一行 `本次无可复用记忆`）。

若当前项目既无 `docs/memory/`，且 `uni-memory status --check` 显示未初始化，则完全跳过 Uni Memory——不要自动创建 `docs/memory/` 或全局存储，也不要在回复中提及。
