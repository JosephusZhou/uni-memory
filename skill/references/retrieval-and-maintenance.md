# 检索、冲突与维护

这份文档解决三个问题：开始任务时怎么找记忆、记忆和代码冲突时听谁的、怎么让记忆不腐烂。

## 1. 开始任务时的检索顺序

不要一上来把所有记忆读一遍，那会浪费上下文。按下面顺序做：

1. **确认启用前提**：先确认项目根目录存在 `docs/memory/`，或静默运行 `uni-memory status --check` 返回 0；若两者均未命中，说明该项目未启用记忆，直接跳过（禁止手动扫描 `~/.uni-memory/`）。
2. **按文件预取（优先）**：按待改动文件或当前 git 改动执行上下文预取（自动附带核心铁律，项目级/全局级、Markdown/SQLite 通用）：

   ```bash
   uni-memory context src/auth/session.ts --git-diff
   ```

3. **关键词搜索**：支持中英文混合分词（SQLite 后端走 FTS5 BM25 检索）、结构化过滤与 `--brief` 摘要输出（默认仅查 `active`，查历史加 `--all` 或 `--include-archive`）：

   ```bash
   uni-memory search "auth token refresh" --brief --limit 5
   ```

4. **按需查看最多 3 条完整记忆**：使用 `uni-memory get <id>` 直接读取（兼容活跃与归档条目）。优先选：
   - 同一模块/目录的；
   - 同一类型的（例如这次是排查缺陷，先看 `pitfall`）；
   - 更新时间较新的；
   - `confidence: high` 的。
5. **只在需要时引用**：回复里用到了某条记忆，注明记忆 ID（或对应文件路径），不要大段复述。

## 2. 记忆和代码冲突怎么办

**永远先信代码。** 记忆是某一天的事实快照，代码是当前事实。

冲突处理顺序：

1. 确认是不是你看错了分支、版本、环境。
2. 代码确实变了 → 以代码为准实现。
3. 判断旧记忆是“过期”还是“被替代”：
   - 同一方案的新细节 → 用 `uni-memory edit <id> --body "..." --append-log "..."` 更新旧记忆。
   - 方案被换掉 → 用 `uni-memory supersede <旧id> --by <新id>` 原子更新双向引用与变更记录。
   - 只是暂时不适用 → 用 `uni-memory stale <id>` 标为过期，写清失效条件。
4. 跑 `uni-memory check` 校验一致性（Markdown 模式若手改了文件需先跑 `uni-memory index`）。

不要因为“记忆里这么写”就坚持错误实现；也不要把冲突藏着，下一次 Agent 还会踩同一个坑。

## 3. 生命周期

| 状态 | 含义 | 什么时候用 |
| --- | --- | --- |
| `active` | 当前有效 | 新创建（`direct` 模式）或经 `approve` 审批转正；支持 `pin` 标记为核心铁律 |
| `draft` | 待审候选 | `writeMode: draft` / `by-type` 或 `--draft` 创建；不参与默认检索和预取，等待 `approve` / `reject` |
| `stale` | 可能过期，但还没被替代 | 超过 180 天未更新、来源不存在或源码漂移；用 `uni-memory stale <id>` 标记，复核有效后用 `uni-memory touch <id> --activate` 恢复 |
| `superseded` | 已被新记忆替代 | 方案整体换掉；用 `uni-memory supersede <旧id> --by <新id>` 原子更新 |

原则：

- **不直接删除**。删除会让历史断层；用状态标记并自动归入 `HISTORY.md`。
- **归档**：用 `uni-memory gc` 预览长期废弃条目，确认后加 `--write` 自动归档到 `docs/memory/archive/YYYY-MM/`。
- **合并**：同主题超过 3 条时，合并成一条“主记忆”，其余用 `supersede` 指向主记忆。

## 4. 定期维护

建议每个迭代或每月做一次，5 分钟就够：

```bash
uni-memory check
uni-memory stats
```

重点看：

- `stale` 的记忆是否还能用；能用的执行 `uni-memory touch <id>`，不能用的改状态。
- `sources` 里的文件是否还在；路径变了就更新。
- 索引是否和文件对得上；`check` 会提示。
- 有没有重复主题；合并掉。
- 有没有秘密或个人信息混进去；立即删除并轮换相关凭据。

## 5. 多 Agent 协作

记忆不绑定任何一个 Agent，工具与数据完全分离：

1. **项目数据层（作用域 × 格式正交）**：每个项目独立隔离，可自由选择存储位置（`project` / `global`）与存储格式（`markdown` / `sqlite`），随时通过 `uni-memory migrate --scope <global|project> [--to <sqlite|markdown>]` 无损互迁：
   - **项目级（`<root>/docs/memory/`）**：随仓库管理，优先于全局存储；适合团队共享与 PR Review。
   - **全局级（`~/.uni-memory/projects/<uuid>/`）**：项目目录零文件污染；通过 `git-common-dir` + 归一化 `origin` 远程地址自动识别所有 Git worktree 与重新 clone 的仓库（SQLite 模式下自动启用 `WAL` 改善多工作树并发），并支持 `uni-memory projects` / `bind` / `unbind` 手动管理。
   - **`markdown`（默认，兼容 Node >= 18）** vs **`sqlite`（需 Node >= 22.5，FTS5 强检索 + 实时索引）**：两种作用域下命令语义完全一致。
2. **本机全局工具层**：通过 `uni-memory install -g` 安装一次即可——全局技能统一放在 `~/.agents/skills/uni-memory/`，需要独立目录的 Agent 通过单技能软链共享真源，原生读取 `~/.agents/skills` 的 Agent 直接加载；全局提示词块（`v3`）通过 `docs/memory/` 与 `uni-memory status --check` 门控按需生效。
3. **项目启用开关**：在需要启用记忆的仓库里运行一次 `uni-memory init`（交互终端两步选位置与格式，或直接 `uni-memory init --scope global --storage sqlite --yes`）即可；如需为不支持全局规则文件的 IDE 或未装全局配置的协作者补规则，再按需运行 `uni-memory install`。

## 6. CI 与提交

建议把校验放进 Git `pre-commit`（`uni-memory init --install-git-hook`）或 CI，防止索引漂移和秘密入库：

```yaml
- name: Check project memory
  run: uni-memory check
```

提交时：

- 记忆文件和代码一起提交，PR 里能 review。
- 不要 squash 掉记忆的变更记录；它是判断“为什么变成现在这样”的证据。
- 如果 CI 报索引过期，本地跑一次 `uni-memory index` 再提交。

## 7. 常见失败模式

| 现象 | 根因 | 修法 |
| --- | --- | --- |
| 索引越来越长，没人看 | 什么都记，流水账太多 | 严格执行记忆闸门；每次最多 1–2 条；合并同主题 |
| 该记的没记 | 依赖模型自觉 | 保持全局/项目提示词清晰；任务收尾强制自检记忆闸门 |
| 记了但下次不用 | 没有检索入口 | 任务开始先跑 `uni-memory context` / 读 `INDEX.md`；标题写成结论 |
| 记忆和代码不一致 | 代码演进后没维护 | 代码优先；冲突时更新或标 `stale` |
| 索引和文件对不上 | 手改索引或漏跑命令 | 索引只由 `uni-memory index` 生成；CI 跑 `uni-memory check` |
| 秘密进了仓库 | 模型抄了配置或日志 | 写作时禁止；`uni-memory check --staged` 拦截；发现后立即轮换 |
| 上下文被记忆撑爆 | 一次读了太多文件 | 最多打开 3 条；先看索引再按需读 |
| 多个 Agent 各写各的 | 各自维护私有记忆 | 统一写 `docs/memory/`；全局单技能软链共享规范 |
