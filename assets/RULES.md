# 项目记忆规则

> 本文件由 uni-memory v{{VERSION}} 生成，是本项目记忆的唯一规则来源，路径保持稳定，不要改名或删除。

## 红线

任务结束时（完成功能、修复缺陷、重构、依赖升级、技术决策），必须在输出**最终回复之前**静默完成记忆自检与写入：

- **禁止先回复主任务结果再补跑记忆命令**，也不要在对话中刷出检索/写入过程或复述记忆正文；
- 如果有可复用、非显而易见、项目相关的知识（根因、取舍、约定、第三方行为、验证命令），**一律通过 `uni-memory` CLI 写入**（**严禁绕过 CLI 直接创建或编辑 `docs/memory/*.md`**；SQLite 模式下记忆落在 `docs/memory/memory.db`，手写 `.md` 不会被检索且会被 `uni-memory check` 拦截）；
- 仅在最终回复末尾用 **1–3 行**给出结果（例如 `记忆：新增/更新 <id>（一句话标题）`，SQLite 模式勿写成 `.md`；无新记忆时只写一行 `记忆：本次无可复用记忆（<uni-memory status --check 的原样输出>）`，括号是“确实跑过探针”的证据，不要写成“未初始化 / 未启用 Uni Memory”）；
- 不要把项目知识写进任何 Agent 的私有记忆或全局配置。

## 什么时候写

- 踩坑修好后：写下根因、触发条件、正确做法。
- 做了技术选型或取舍：写下备选方案、为什么选它、代价是什么。
- 摸清第三方行为：写下实测结果和验证方式。
- 约定类：命名、目录、流程、禁止事项。

## 怎么写

1. 先查重：运行 `uni-memory search "<关键词>" --brief`；同一主题直接用 `uni-memory edit <id>` 补充旧记忆，不新建重复条目。
2. 用 CLI 一步写入（Markdown 与 SQLite 后端通用，自动查重、防泄密并维护索引）：

   ```bash
   uni-memory new --title "一句话结论" --type pitfall --tags "a,b" --sources "path/a.js" --body "## 结论\n\n..."
   ```

   也可通过 `--body-file -` 从标准输入写入长正文，或先建骨架再用 `uni-memory edit <id>` 完善。
3. 收尾固定跑：

   ```bash
   uni-memory check
   ```

## 常用命令

| 目的 | 命令 |
| --- | --- |
| 按文件预取 | `uni-memory context <路径...> --git-diff` |
| 检索（默认仅生效） | `uni-memory search "关键词" --brief` |
| 读取完整记忆 | `uni-memory get <id> [--json]` |
| 新建（一步写入+防泄密） | `uni-memory new --title "..." --type pitfall --body "..."` |
| 编辑 / 追加日志 | `uni-memory edit <id> --body "..." / --append-log "..."` |
| 审批草稿 | `uni-memory drafts` / `uni-memory approve <id>` / `uni-memory reject <id>` |
| 置顶铁律 | `uni-memory pin <id>` / `uni-memory unpin <id>` |
| 替代 / 过期 / 复核 | `uni-memory supersede <旧id> --by <新id>` / `uni-memory stale <id>` / `uni-memory touch <id>` |
| 索引维护与校验 | `uni-memory index` / `uni-memory check` |
| 归档清理与健康度 | `uni-memory gc` / `uni-memory stats` |
| 存储后端互转与清理 | `uni-memory migrate --to sqlite\|markdown` / `uni-memory clean [--dry-run]` |
| 项目体检 | `uni-memory doctor` |

## 边界

- 本项目支持 `markdown`（默认，纯文本进 Git）与 `sqlite`（需 Node.js >= 22.5，单文件实时索引，默认 `.gitignore` 忽略 `memory.db*`）两种存储后端，配置在 `docs/memory/config.json` 的 `storage` 字段。
- Markdown 模式下的 `docs/memory/INDEX.md` 与 `HISTORY.md` 只由 `uni-memory` 生成，不要手改；SQLite 模式维护实时 FTS5 索引，无需手动重建索引。
- `draft` 待审草稿不参与默认检索和预取，需经 `uni-memory approve` 审批转正后生效。
- 记忆超过 180 天没更新、`sources` 指向的文件已不存在，或 `verified_commit` 后关联源码大幅变动时，复核后运行 `uni-memory touch` 或标 `stale`，不要直接删。
- 可在 `docs/memory/config.json` 配置 `storage`（`markdown` / `sqlite`）与 `writeMode`（`direct` / `draft` / `by-type`）等项目策略。
- 代码和记忆冲突时以代码为准，用 `uni-memory supersede` 或 `uni-memory stale` 更新记忆。
