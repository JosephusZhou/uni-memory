---
name: uni-memory
description: 在已初始化 Uni Memory（项目级 docs/memory/ 或全局级 ~/.uni-memory/，通过 uni-memory status --check 验证）的项目中，于开发任务开始前检索项目记忆，并在完成功能开发、修复缺陷、重构、依赖升级或技术决策后，通过记忆闸门判断是否值得沉淀为可复用的项目记忆（根因、取舍、约定、第三方行为、验证命令），使用 uni-memory CLI 自动写入当前作用域存储并更新索引。用于跨会话、跨 Agent、跨工作树保留项目知识。
---

# Uni Memory

把这次踩过的坑、做过的取舍、验证过的命令，变成项目里可检索、可审查、可跨 Agent 复用的记忆。记忆统一由 `uni-memory` CLI 落在项目级 `docs/memory/` 或按项目隔离的本机全局目录 `~/.uni-memory/projects/<uuid>/` 中，不写入任何 Agent 的私有记忆。

## 启用前提

- **唯一判据是探针**：在项目根目录运行 `uni-memory status --check`（当前目录不是项目根就加 `--root <项目根>`），只看输出 token 与退出码：

  | token | 退出码 | 含义 | 动作 |
  | --- | --- | --- | --- |
  | `global:sqlite:<uuid>`、`project:markdown` 等 | 0 | 已启用 | 正常检索与落盘 |
  | `no-project` | 2 | 当前目录不在任何项目内 | 加 `--root <项目根>` 或 `cd` 到项目根**重跑**；重跑前不得判定“未初始化”；确实找不到项目根就**直接静默跳过**，回复里不出现任何记忆字样，也不要解释“未初始化” |
  | `uninitialized` | 1 | 项目内但未启用 | 完全跳过本技能，回复中一个字都不提 |
  | `unavailable:sqlite:node-<版本>` | 3 | 已启用，但当前 Node 读不了 SQLite（CLI 已自动找过本机更高版本，仍失败） | 不得跳过：末尾写 `记忆：未检索（SQLite 需 Node >= 22.5，当前 v<版本>）`，并提醒用户装 Node 22+ 或设 `UNI_MEMORY_NODE` |

- **禁止凭印象断言**：`docs/memory/` 不是必要条件（全局记忆本来就没有它）；也不要把 `command not found`、Node 版本报错、SQLite 报错当成“未初始化”——那是环境故障，要如实说明并给出修复动作。
- 唯一的正向例外：仓库根**确实存在** `docs/memory/` 时可直接视为已启用（项目级优先），不必等探针结果；但探针仍要跑，用来确认后端可用（`unavailable` 按上表处理）。
- **禁止手动检查或扫描 `~/.uni-memory/` 目录结构**，一律交由 `uni-memory` CLI 自动识别当前项目（项目级 `docs/memory/` 优先于全局存储）。
- 未启用时**完全跳过本技能**：不要自动创建 `docs/memory/` 或全局存储，回复里也不要出现任何记忆字样（包括“未初始化 Uni Memory”“本次无可复用记忆”这类拼接表述），除非用户明确要求初始化或记录项目记忆。

## 何时使用

**任务开始时，先检索**

- 用户提到某个模块、功能、历史缺陷、第三方服务，或说“之前不是这样”“按之前的约定”。
- 你要改动一个不熟悉的目录、配置、数据模型、部署流程。
- 准备做技术选型，或准备推翻旧方案。

**任务结束时，再沉淀**

- 完成一个功能、修复一个缺陷、做了一次重构/迁移/依赖升级。
- 排查超过 10 分钟才定位根因，或走了明显的弯路。
- 做出“为什么选 A 不选 B”的决定。
- 发现第三方库、平台、API 的非显而易见行为。
- 用户纠正了你的做法，或补充了项目约定。

**不要触发**

- 纯问答、查资料、解释代码，没有产生新事实。
- 只是格式化、重命名、跑一次普通测试。
- 知识是通用的（语言语法、框架官方文档已经写清楚）。
- 结论没有证据，只是猜测。

## 硬性规则

1. **位置由 CLI 统一路由**：所有项目记忆统一通过 `uni-memory` CLI 落在当前生效存储中——项目级 `<root>/docs/memory/` 或全局级 `~/.uni-memory/projects/<uuid>/`（均支持 `markdown` 与 `sqlite` 两种后端，由当前存储的 `config.json` 决定；两者并存时项目级优先）。不手动操作 `~/.uni-memory/`，不写 Agent 私有记忆。
2. **一条记忆一个结论**：两个独立结论拆成两条记忆；不要把一次任务写成流水账。
3. **先查重再写**：先用 `uni-memory search` 搜关键词；同一主题用 `uni-memory edit <id>` 更新旧记忆，不新建重复条目。
4. **必须有证据**：文件路径、符号名、报错原文、版本号、验证命令，至少有一项可复核。
5. **不写秘密**：密钥、密码、Cookie、Token、个人数据一律不写；用 `{env:NAME}` 或占位符。
6. **不贴大段代码**：超过 20 行的代码用“文件路径 + 符号/函数名”指代。
7. **低置信不写**：没验证过的猜测不落盘；确有价值时标 `confidence: low`，并写清验证缺口。
8. **必须走 CLI 读写（严禁手写 `.md`）**：所有读写一律使用 `uni-memory status / context / search / get / new / edit / check`，**严禁使用文件工具直接创建或修改 `docs/memory/*.md` 或 `~/.uni-memory/` 下的文件**（SQLite 模式下手写 `.md` 会绕过数据库、无法被检索且会被 `uni-memory check` 报错拦截），也不要手改 `INDEX.md` / `HISTORY.md`。
9. **每次最多 1–2 条**：宁可少写，不要为了完成任务硬凑。
10. **冲突时以代码为准**：记忆和当前代码不一致，先信代码，再把记忆标为 `stale` 或更新。

## 工作流

> 下面的命令默认在项目根目录执行；如果当前目录不是根目录，加 `--root <项目根>`。以下命令在项目级 / 全局级、Markdown / SQLite 模式下完全通用。

### A. 开始任务：先检索，再动手

1. 先跑探针 `uni-memory status --check`（当前目录不在项目内时带 `--root <项目根>`），按上面的四态表处理：只有拿到 `uninitialized` 才跳过；`no-project` 必须换根重跑（不知道项目根在哪就直接静默跳过，不要解释“未初始化”），`unavailable` 要如实提示环境问题。
2. 优先按即将改动的文件做上下文预取，或用关键词检索（支持中文 2 字词与 `--brief` 摘要），按需通过 `uni-memory get <id>` 打开最多 3 条最相关的记忆：

   ```bash
   uni-memory status --check
   uni-memory context src/auth/session.ts --git-diff
   uni-memory search "<模块/报错/技术名>" --brief --limit 5
   uni-memory get <id>
   ```

3. 如果记忆和当前代码冲突，以代码为准，并在本次任务中用 `edit` / `supersede` / `stale` / `touch` 修正记忆。
4. 回复中用到某条记忆时，注明记忆 ID 或来源位置，方便追溯。

### B. 结束任务：先静默落盘，再发最终回复

> **交互纪律（非常重要）**：所有记忆闸门判断、查重、`new` / `edit`、`check` 都必须在**输出最终回复之前静默完成**。**严禁先输出主任务结论、再在后面继续调用记忆工具**，以免长串工具日志把用户要看的主结果顶出屏幕。

在输出最终回复前，心里逐条过一遍记忆闸门（不要把自检过程写进回复）：

1. 未来的 Agent/同事会不会为这件事再浪费一次时间？
2. 它是项目相关的、非显而易见的吗？
3. 它会不会改变下一次实现/排查的选择？
4. 我能不能给出可复核的证据？
5. 它是否不含秘密、不是流水账？

**5 个都答“是”才写。** 有任何一项否，就在最终回复末尾只写一行 `记忆：本次无可复用记忆（<本次 status --check 的原样输出>）`，不要硬写；括号是“确实跑过探针”的证据，没跑探针就写不出这一行，也不许把状态拼成“未初始化 Uni Memory”。

### C. 写记忆

1. 选类型（`decision` | `pitfall` | `convention` | `command` | `integration` | `domain`）。
2. 查重：`uni-memory search` 已有同主题 → 用 `uni-memory get <id>` 查看后，通过 `uni-memory edit <id> --body "..." --append-log "..."` 更新旧记忆；否则新建。
3. 用 CLI 一步写入完整记忆（自动防泄密、查重并同步索引；正文长时推荐 `--body-file -` 走标准输入）：

   ```bash
   uni-memory new \
     --title "一句话结论" \
     --type pitfall \
     --scope backend \
     --tags "auth,cache" \
     --sources "src/auth/session.ts,src/cache/redis.ts" \
     --confidence high \
     --body "## 结论\n\n...\n\n## 关键事实 / 根因\n\n...\n\n## 做法\n\n...\n\n## 边界与验证\n\n..."
   ```

4. 收尾校验：

   ```bash
   uni-memory check
   ```

5. **极简汇报（仅在主任务回复末尾占 1–3 行）**：
   - 不要输出“下面我来查重/写入/校验记忆”等过程旁白，不要贴 CLI 输出或复述记忆正文。
   - 只列出本次写入或合并的最终结果，且**严格按 CLI 返回的真实后端描述**（SQLite 模式不要写成“写入 xxx.md”）：
     - 有写入/合并时示例：
       - `记忆（sqlite）：新增 2026-12-08-xxx — 一句话标题`
       - `记忆（sqlite）：更新 2026-12-05-yyy — 一句话标题`
     - 检索过、但没有值得落盘的结论时：写一行 `记忆：本次无可复用记忆（<status --check 原样输出>）`，例如 `记忆：本次无可复用记忆（global:sqlite:42425dd7-6959-4d27-8d51-8ddf2afc4aa6）`。括号是证据，必须来自本次真实执行的探针。
     - 探针返回 `unavailable` 时：写 `记忆：未检索（SQLite 需 Node >= 22.5，当前 v<版本>）`，并提醒用户切换 Node，**不要**写成“无可复用记忆”。
     - 探针返回 `uninitialized` 时：什么都不写（本技能已被跳过）。

### D. 审批、置顶、生命周期维护与存储迁移

- 读取 / 编辑：`uni-memory get <id>` / `uni-memory edit <id> [--title ...] [--body ...] [--append-log "..."]`
- 候选审批：`uni-memory drafts` / `uni-memory approve <id>` / `uni-memory reject <id> [--delete]`
- 核心铁律：`uni-memory pin <id>` / `uni-memory unpin <id>`
- 替代 / 过期 / 复核：`uni-memory supersede <旧id> --by <新id>` / `uni-memory stale <id>` / `uni-memory touch <id> [--activate]`
- 归档清理与健康度：`uni-memory gc [--write]` / `uni-memory stats`
- 状态与全局项目管理：`uni-memory status [--check|--json]` / `uni-memory projects [--json]` / `uni-memory bind <uuid前缀>` / `uni-memory unbind` / `uni-memory rename <新项目名> [--uuid <前缀>]`
- 存储位置与后端无损迁移：`uni-memory migrate --scope global|project [--to sqlite|markdown]` / `uni-memory migrate --to sqlite|markdown` / `uni-memory clean [--dry-run]`

## 参考文档

- `references/writing-guide.md`：写作模板、好坏例子、各类型写法。
- `references/retrieval-and-maintenance.md`：检索策略、冲突处理、生命周期、跨 Agent 协作。
