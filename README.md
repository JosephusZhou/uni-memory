# uni-memory

**跨会话、跨 AI 编程助手的项目级记忆系统（全局 CLI + 全局单技能软链 + Markdown / SQLite 双后端）。**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2018%20(SQLite%20%E2%89%A5%2022.5)-339933?logo=node.js&logoColor=white)](#环境要求)
[![Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen)](#核心设计三层职责分离)
[![Agents](https://img.shields.io/badge/AI%20Agents-14%20Supported-blue)](#支持的-ai-编程工具14-款)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[快速开始](#快速开始) · [日常工作流](#日常工作流ai-怎么用人怎么管) · [Markdown vs SQLite](#存储后端markdown-vs-sqlite) · [配置参考](#项目配置-docsmemoryconfigjson) · [命令速查](#常用命令速查) · [支持的 Agent](#支持的-ai-编程工具14-款) · [常见问题](#常见问题-faq)

---

平时用 AI 写代码，踩过的坑、技术取舍、项目约定、第三方库的怪癖、验证命令，换个会话或换个工具（比如从 Claude Code 切到 Codex 或 Cursor）就全忘了。`uni-memory` 把这些高价值知识统一沉淀到项目根目录的 `docs/memory/`，而工具本体、全局技能与提示词只在本机安装一次——**一次安装全项目复用，绝不往未启用的普通仓库塞任何插件或配置文件。**

---

## 核心设计（三层职责分离）

1. **CLI 本体层（本机装一次）**
   - 纯 Node.js（零第三方 npm 依赖），通过 `install.sh` / `install.ps1` 或 `npm` 安装一次即可；支持 `uni-memory upgrade` 一键拉新并刷新全局技能与提示词。
2. **Agent 接入层（`install` / `uninstall`）**
   - **`uni-memory install -g`（推荐）**：把 Skill 真源写入 `~/.agents/skills/uni-memory/`，仅为需要独立目录的 Agent 建立**单技能软链**（原生扫描 `~/.agents/skills` 的工具不重复建链），绝不覆盖你原有的其他技能；同时向支持的 Agent 全局提示词文件幂等注入带 `docs/memory/` 门控的标记块。
   - **`uni-memory install`（项目级，可选）**：面向团队协作（共享 `AGENTS.md` / `CLAUDE.md`）或 Cursor、TRAE 等没有纯文本全局规则文件的 IDE；检测到全局已有 Skill 时自动跳过项目级技能复制。
3. **项目记忆开关与读写层（`init` + 记忆命令）**
   - 进入想开启记忆的仓库运行一次 `uni-memory init`，生成 `docs/memory/` 即可自动激活全局门控；**未初始化 `docs/memory/` 的普通仓库完全静默跳过**，不会多出任何目录或冗余回复。
   - 统一通过 `uni-memory context` / `search` / `get` / `new --body` / `edit` / `check` 读写记忆，同时支持 **Markdown**（默认，纯文本进 Git）和 **SQLite**（FTS5 中英文检索 + 单文件实时索引）两种存储后端，并可随时无损互转。

---

## 环境要求

| 项目 | 要求 |
| --- | --- |
| **操作系统** | macOS / Linux / Windows（Windows PowerShell 5.1+、PowerShell 7+ 或 WSL） |
| **Node.js（Markdown 模式）** | **Node.js ≥ 18**（仅使用标准库，零外部依赖） |
| **Node.js（SQLite 模式）** | **Node.js ≥ 22.5**（使用原生 `node:sqlite`，同样零外部依赖；低于 22.5 时 `init` 自动隐藏 SQLite 选项） |
| **Git** | 远程一键安装、`uni-memory upgrade`、源码漂移检测与 `pre-commit` hook 需要 `git` |

---

## 快速开始

### 第 1 步：安装 `uni-memory` CLI 到本机

#### macOS / Linux（`install.sh`）

```bash
# 方式 A：远程一键安装（克隆到 ~/.local/share/uni-memory 并软链到 ~/.local/bin/uni-memory）
curl -fsSL https://raw.githubusercontent.com/JosephusZhou/uni-memory/main/install.sh | bash

# 方式 B：本地克隆仓库后安装（默认复制到 ~/.local/share/uni-memory，装完源码目录可删）
git clone https://github.com/JosephusZhou/uni-memory.git
bash uni-memory/install.sh

# 方式 C：本地开发模式（直接软链当前源码目录，修改代码实时生效）
bash install.sh --link
# 或通过 npm（无需发布 npm 包也可直接从 GitHub 或本地目录安装）
npm link
# npm install -g .
# npm install -g git+https://github.com/JosephusZhou/uni-memory.git
```

#### Windows PowerShell 5.1+ / 7+（`install.ps1`）

```powershell
# 方式 A：远程一键安装（克隆到 %USERPROFILE%\.local\share\uni-memory，并在 %USERPROFILE%\.local\bin 生成 uni-memory.cmd 与 uni-memory）
irm https://raw.githubusercontent.com/JosephusZhou/uni-memory/main/install.ps1 | iex

# 方式 B：本地克隆仓库后安装（加 --add-to-path 可自动写入当前用户 PATH）
git clone https://github.com/JosephusZhou/uni-memory.git
powershell -NoProfile -ExecutionPolicy Bypass -File .\uni-memory\install.ps1 --add-to-path

# 方式 C：本地开发模式（直接指向当前源码目录，修改代码实时生效）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --link
```

> 支持环境变量自定义安装源与路径：`UNI_MEMORY_REPO`、`UNI_MEMORY_REF`、`UNI_MEMORY_HOME`、`UNI_MEMORY_BIN_DIR`（Windows 额外支持 `UNI_MEMORY_REMOTE=1` 强制走远程模式）。Windows 安装脚本会在目标 bin 目录生成 `uni-memory.cmd`（PowerShell / cmd.exe）和 `uni-memory`（Git Bash / MSYS2）包装脚本，无需管理员权限或开发者模式。

### 第 2 步：全局接入本机已装 Agent

```bash
# 交互式总览：自动探测本机 Agent 与当前安装状态，空格勾选，回车同步刷新
uni-memory install -g

# 非交互预览 / 自动全量接入本机已检测 Agent / 仅刷新已接入 Agent
uni-memory install -g --dry-run
uni-memory install -g --yes
uni-memory install -g --refresh
```

### 第 3 步：在目标项目启用记忆系统

```bash
cd /path/to/your-project

# 初始化 docs/memory/（Node >= 22.5 交互终端可选择 Markdown 或 SQLite）
# 推荐顺便安装 pre-commit hook，提交前自动拦截密钥泄漏与格式问题
uni-memory init --install-git-hook

# 可选：若需要团队共享项目级 AGENTS.md 或使用 Cursor / TRAE 等无全局规则文件的 IDE
uni-memory install
```

初始化完成后，可以跑一次体检确认状态：

```bash
uni-memory doctor -g   # 检查全局 Skill 软链与提示词
uni-memory doctor      # 检查当前项目记忆目录与健康度
```

---

## 日常工作流（AI 怎么用，人怎么管）

启用 `docs/memory/` 后，接入的 AI 编程助手会按统一流程协作：

```text
[任务开始]
   ├─ 检查项目是否存在 docs/memory/（没有则完全跳过）
   ├─ uni-memory context <待改文件...> --git-diff   # 按文件与 git 变更预取（自动附带置顶铁律）
   ├─ uni-memory search "<关键词>" --brief         # 补充关键词检索（支持中英文混合分词）
   └─ uni-memory get <id>                          # 按需打开最多 3 条完整记忆
         │
         ▼
[开发 / 排查 / 修复]  （若记忆与代码冲突，以代码为准，顺手用 edit / supersede / stale 修正）
         │
         ▼
[任务结束：过“记忆闸门”]
   ├─ 5 个问题全答“是”才写：未来会再踩坑？项目相关且非显而易见？能改变下次做法？有证据？无秘密？
   ├─ 先搜后写：同主题用 uni-memory edit <id> 更新；新主题用 uni-memory new --body "..." 一步落盘
   └─ 收尾校验：uni-memory check（提交前由 Git pre-commit 自动执行 check --staged）
```

### 6 种记忆类型

| 类型 | 适用内容 | 示例 |
| --- | --- | --- |
| `pitfall` | 踩坑根因、隐蔽 Bug、触发条件与避坑写法 | `SQLite FTS5 默认分词无法命中 2 字中文词` |
| `decision` | 技术选型、架构取舍、放弃了什么备选方案 | `采用原生 node:sqlite 保持零依赖` |
| `convention` | 项目约定、命名规范、目录边界、禁止事项 | `所有 API 响应错误码统一走 ErrorCode 枚举` |
| `command` | 构建、测试、部署、排障的实测命令与参数 | `集成测试必须加 --runInBand 避免端口冲突` |
| `integration` | 第三方 SDK、外部服务、CI/CD 的非显而易见行为 | `Webhook 验签必须读取原始 rawBody` |
| `domain` | 业务规则、状态机流转、核心领域术语定义 | `结算单超过 7 天自动锁单且不可逆` |

### 记忆生命周期与状态

- `draft`：待审批草稿（不进入默认 `search` 和 `context` 召回），通过 `uni-memory approve <id>` 转正，或 `reject <id>` 驳回。
- `active`：生效中的正式记忆；核心红线可用 `uni-memory pin <id>` 置顶（建议不超过 5 条），`context` 时优先带出。
- `stale`：已过期但保留参考（如依赖升级或分支切换后不再适用），通过 `uni-memory stale <id>` 标记，复核仍有效时可用 `uni-memory touch <id> --activate` 恢复。
- `superseded`：已被新方案替代，通过 `uni-memory supersede <旧id> --by <新id>` 原子维护双向关联。
- `archive`：长期废弃条目通过 `uni-memory gc --write` 归档（Markdown 移入 `docs/memory/archive/YYYY-MM/`；SQLite 标记归档），日常不干扰检索，需要回溯时加 `search --include-archive`。

---

## 存储后端：Markdown vs SQLite

`uni-memory` 同时提供 **Markdown** 与 **SQLite** 两种存储后端，命令行为与防泄密/校验能力完全一致，可按协作方式自由选择。

### 对比与选型建议

| 维度 | Markdown 模式（默认） | SQLite 模式（需 Node.js ≥ 22.5） |
| --- | --- | --- |
| **适用场景** | 团队协作、记忆需要进 Git 做 PR Code Review | 个人高频开发、记忆体量大、不想在仓库堆 `.md` 文件 |
| **数据形态** | 每条记忆一个 `.md` 文件 + `INDEX.md` + `HISTORY.md` | 单文件 `docs/memory/memory.db`（`DELETE` 日志模式，无 `-wal`/`-shm` 残留） |
| **检索方式** | 内存混合分词匹配 + 路径/标签加权 | SQLite **FTS5 BM25**（预建中文 2-gram 与英文驼峰分词索引） |
| **Git 入库策略** | 默认入库，随代码版本演进 | 初始化默认写入 `docs/memory/.gitignore` 忽略 `memory.db*`（加 `--track-db` 可改为入库） |
| **索引维护** | CLI 读写自动更新；手改 `.md` 后需 `uni-memory index` | 写入即实时更新索引，无需手动重建 |

### 两种模式的 `docs/memory/` 目录结构

```text
# Markdown 模式（默认）
docs/memory/
├── RULES.md                    # 项目记忆规则（CLI 自动生成，请勿改名）
├── INDEX.md                    # 生效记忆索引与核心铁律（超过 40 条自动生成模块导航）
├── HISTORY.md                  # 仅当存在 stale/superseded 记忆时自动拆分生成
├── config.json                 # 可选，项目策略配置
├── 2026-12-05-xxx.md           # 单条记忆（YAML frontmatter + Markdown 正文）
└── archive/2026-12/...         # uni-memory gc --write 归档的历史记忆

# SQLite 模式
docs/memory/
├── RULES.md                    # 项目记忆规则
├── config.json                 # 含 { "storage": "sqlite" }
├── .gitignore                  # 默认忽略 memory.db*（传入 --track-db 时不生成）
└── memory.db                   # SQLite 单文件数据库（含 memories、memories_fts 与归档记录）
```

### 双向无损迁移与残留清理

随时可以在两种后端间切换，活跃条目与归档条目都会完整保留：

```bash
# Markdown → SQLite（默认忽略 memory.db*；加 --track-db 允许入库）
uni-memory migrate --to sqlite

# SQLite → Markdown（重建所有 .md、archive/、INDEX.md 与 HISTORY.md）
uni-memory migrate --to markdown

# 迁移默认保留旧后端文件作为备份；确认无误后可先预览再清理残留备份
uni-memory clean --dry-run
uni-memory clean
```

> 说明：`uni-memory migrate` 支持加 `--clean` 在迁移完成后一步清理旧后端数据；单独运行 `uni-memory clean` 绝不会删除当前正在使用的存储数据，也不会碰 `RULES.md` 和 `config.json`。

---

## 项目配置（`docs/memory/config.json`）

可以在 `docs/memory/config.json` 自定义项目级读写、召回与漂移阈值（文件不存在时全部使用默认值）：

```json
{
  "storage": "markdown",
  "writeMode": "direct",
  "recallMode": "hybrid",
  "nudgeOnEdit": true,
  "maxRecallItems": 5,
  "maxRecallChars": 3000,
  "staleDays": 180,
  "driftCommits": 5,
  "driftLines": 150,
  "indexSplitThreshold": 40
}
```

| 配置项 | 默认值 | 可选值 / 类型 | 说明 |
| --- | --- | --- | --- |
| `storage` | `"markdown"` | `"markdown" \| "sqlite"` | 项目记忆存储后端（切换建议通过 `uni-memory migrate` 完成） |
| `writeMode` | `"direct"` | `"direct" \| "draft" \| "by-type"` | `direct` 直接生效；`draft` 全部进草稿待审；`by-type` 时 `decision`/`convention`/`domain` 进草稿，其余直接生效 |
| `recallMode` | `"hybrid"` | `"hybrid" \| "active" \| "passive"` | 召回策略标记（`hybrid` 混合预取与搜索 / `active` 主动预取 / `passive` 按需检索） |
| `nudgeOnEdit` | `true` | `boolean` | 是否在编辑相关源码时提醒沉淀或复核记忆 |
| `maxRecallItems` | `5` | 正整数 | `context` 单次默认返回的最大记忆条数 |
| `maxRecallChars` | `3000` | 正整数 | `context` 输出默认字符软预算 |
| `staleDays` | `180` | 正整数 | 记忆超过多少天未更新时，`check` 给出陈旧警告及 `gc` 默认归档阈值 |
| `driftCommits` | `5` | 正整数 | 记忆关联的 `sources` 在 `verified_commit` 后新增提交数达到该值时，提示源码漂移 |
| `driftLines` | `150` | 正整数 | 记忆关联的 `sources` 在 `verified_commit` 后累计改动行数达到该值时，提示源码漂移 |
| `indexSplitThreshold` | `40` | 正整数 | Markdown 模式下生效记忆达到该数量时，`INDEX.md` 自动生成分模块导航 |

---

## 常用命令速查

### 安装、升级与诊断

| 命令 | 说明 |
| --- | --- |
| `uni-memory install -g` | 全局接入 Agent（交互总览支持全新安装 / 增删 Agent / 刷新；`--agents auto\|all\|a,b`、`--refresh`、`--dry-run`、`--yes`） |
| `uni-memory uninstall -g` | 全局卸载提示词块、单技能软链与全局 Skill（**默认保留 CLI**；加 `--purge-cli` 清理受管 CLI，npm 安装则打印 `npm uninstall -g` 指引） |
| `uni-memory init [--storage markdown\|sqlite] [--track-db] [--install-git-hook]` | 在当前项目创建并启用 `docs/memory/`（Node ≥ 22.5 首次交互可选 Markdown / SQLite） |
| `uni-memory install` | 项目级规则接入（检测到全局 Skill 时跳过本地技能；`--with-skill` 强制安装本地技能） |
| `uni-memory uninstall` | 项目级卸载规则块、Git hook 与旧版 v1 插件/技能（**默认保留 `docs/memory/` 数据**；`--purge-data` 才删数据） |
| `uni-memory upgrade [--ref <ref>]` | 按安装方式自动分流：Git 克隆自动拉取并刷新全局资产；`--link` / `npm link` 跳过 `git pull` 仅刷新资产；`npm` 全局或本地拷贝打印对应手动命令 |
| `uni-memory update [-g]` | 不联网升级，将当前 CLI 内置模板同步刷新到全局（`-g`）或当前项目 |
| `uni-memory agents [--json]` | 列出所有支持的 Agent、本机检测结果与全局接入状态 |
| `uni-memory doctor [-g]` | 体检全局 CLI 安装方式、PATH 重复入口、软链与提示词健康度（`-g`）或当前项目记忆、旧版冲突与格式校验 |

### 日常记忆读写与维护

| 命令 | 说明 |
| --- | --- |
| `uni-memory context [路径...] [--git-diff]` | 按待改文件或当前 git 变更预取相关生效记忆（支持 `--limit`、`--max-chars`、`--json`） |
| `uni-memory search <关键词...> [--brief]` | 中英文混合分词检索（支持 `--type`、`--scope`、`--tag`、`--file`、`--status`、`--include-stale`、`--include-archive`、`--all`、`--json`） |
| `uni-memory get <id> [--json]` | 读取单条记忆完整元信息与正文（兼容活跃与归档条目） |
| `uni-memory new --title "..." --type pitfall [--body "..."]` | 新建记忆（支持 `--body` / `--body-file -` 一步落盘、内置查重、防泄密拦截、`--redact`、`--draft`/`--active`、`--pinned`、`--strict-dedupe`） |
| `uni-memory edit <id> [--title ...] [--body ...] [--append-log "..."]` | 直接修改已有记忆的元信息、正文或追加变更记录（Markdown 与 SQLite 通用） |
| `uni-memory drafts` / `approve <id>` / `reject <id>` | 候选草稿审批流（`reject` 加 `--delete` 物理删除） |
| `uni-memory pin <id>` / `unpin <id>` | 置顶或取消置顶核心铁律（新建重叠记忆时自动提示核对冲突） |
| `uni-memory supersede <旧id> --by <新id>` | 原子更新替代关系与变更记录 |
| `uni-memory stale <id>` / `touch <id> [--activate]` | 标记过期或复核确认仍有效（同步刷新 `verified_commit`） |
| `uni-memory index` / `check [--staged] [--strict]` | Markdown 模式重建 `INDEX.md` / `HISTORY.md`（SQLite 实时索引）；校验格式、来源、源码漂移与敏感信息 |
| `uni-memory gc [--write]` / `stats [--json]` | 归档长期废弃条目；输出健康度报告（含当前存储后端与体积） |
| `uni-memory migrate --to sqlite\|markdown [--force] [--clean]` | 在 Markdown 与 SQLite 存储后端间无损双向迁移（含归档条目） |
| `uni-memory clean [--dry-run] [--json]` | 清理迁移后残留的非当前存储后端备份文件 |

> 运行 `uni-memory <子命令> --help` 可查看对应命令完整选项。

---

## 支持的 AI 编程工具（14 款）

全局真源固定为 `~/.agents/skills/uni-memory/`：原生读取 `~/.agents/skills` 的工具不建重复软链；其余工具仅在对应目录建立**单个技能软链**，绝不影响用户已有其他技能。

| 工具 ID | 名称 | 全局 Skill 策略 | 全局提示词文件 | 项目级旁挂规则 |
| --- | --- | --- | --- | --- |
| `claude-code` | Claude Code | 单技能软链 `~/.claude/skills/uni-memory` | `~/.claude/CLAUDE.md` | `CLAUDE.md` (`@AGENTS.md`) |
| `codex` | Codex | 原生读 `~/.agents/skills` | `~/.codex/AGENTS.md` | `AGENTS.md` |
| `opencode` | OpenCode | 单技能软链 `~/.config/opencode/skills/uni-memory` | `~/.config/opencode/AGENTS.md` | `AGENTS.md` |
| `pi` | Pi | 原生读 `~/.agents/skills` | `~/.pi/agent/AGENTS.md` | `AGENTS.md` |
| `omp` | Oh My Pi | 原生读 `~/.agents/skills` | `~/.omp/agent/AGENTS.md` | `AGENTS.md` |
| `omo` | OmO | 原生读 `~/.agents/skills` | `~/.omo/agent/AGENTS.md` | `AGENTS.md` |
| `antigravity` | Google Antigravity | 单技能软链 `~/.gemini/config/skills/uni-memory` | `~/.gemini/GEMINI.md` | `.agents/rules/uni-memory.md` |
| `gemini-cli` | Gemini CLI | 单技能软链 `~/.gemini/skills/uni-memory` | `~/.gemini/GEMINI.md` | `AGENTS.md` |
| `qoder-cn` | Qoder CN | 单技能软链 `~/.qoder-cn/skills/uni-memory` | `~/.qoder-cn/AGENTS.md` | `.qoder/rules/uni-memory.md` |
| `qoder` | Qoder | 单技能软链 `~/.qoder/skills/uni-memory` | `~/.qoder/AGENTS.md` | `.qoder/rules/uni-memory.md` |
| `trae-cn` | TRAE CN | 单技能软链 `~/.trae-cn/skills/uni-memory` | 无（按需项目级 `install`） | `.trae/rules/uni-memory.md` |
| `trae` | TRAE | 单技能软链 `~/.trae/skills/uni-memory` | 无（按需项目级 `install`） | `.trae/rules/uni-memory.md` |
| `cursor` | Cursor | 单技能软链 `~/.cursor/skills/uni-memory` | 无（按需项目级 `install`） | `.cursor/rules/uni-memory.mdc` |
| `workbuddy` | WorkBuddy | 单技能软链 `~/.workbuddy/skills/uni-memory` | 无（按需项目级 `install`） | `AGENTS.md` |

---

## 安全与边界保护

- **防密钥泄漏拦截**：`new`、`edit`、`check` 与 `pre-commit` 会扫描常见 API Key、Token、私钥、带密码的连接串等敏感模式；命中时直接阻断写入或提交，也可加 `--redact` 自动脱敏为 `{env:REDACTED}`。
- **不破坏既有 Agent 环境**：
  - 写入全局提示词时只维护 `<!-- uni-memory:begin v2 --> ... <!-- uni-memory:end -->` 标记块，原有用户指令原样保留。
  - 若目标技能目录里已存在非托管的同名文件夹，默认报错跳过，绝不擅自覆盖（需明确加 `--force`）。
- **不污染未启用仓库**：全局提示词自带门控条件，普通仓库没有 `docs/memory/` 时 AI 完全跳过，不建目录、不在回复末尾强行输出多余内容。

---

## 从旧版 v1 迁移与卸载

### 从旧版 v1 平滑迁移（数据零损失）

如果老项目曾用旧版安装过项目级技能或插件（如 `.opencode/plugins/uni-memory.js`、`.claude/hooks/uni-memory.mjs`、`.pi/extensions/uni-memory.ts`），只需三步迁出：

```bash
# 1. 本机装新版 CLI 并全局接入（Windows 请改用 install.ps1）
bash /path/to/uni-memory/install.sh
# Windows PowerShell: powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --add-to-path
uni-memory install -g

# 2. 进入老项目：
#    - 若只想无损清理旧版插件/Hook 并刷新规则，直接运行 uni-memory update 即可；
#    - 若需同时清理项目内旧版 .agents/skills/uni-memory 等全部 v1 产物，运行 uni-memory uninstall --yes（docs/memory/ 完好保留）
cd /path/to/old-project
uni-memory update

# 3. 体检确认无旧版冲突与配置问题
uni-memory doctor
```

### 干净卸载

```bash
# 仅移除当前项目的规则注入与 Git hook（保留 docs/memory/ 记忆数据）
uni-memory uninstall

# 连同当前项目 docs/memory/ 数据一并删除（危险操作，需 --yes 确认）
uni-memory uninstall --purge-data

# 移除本机全局 Skill 与全局提示词块（保留 CLI 命令本身）
uni-memory uninstall -g

# 连同本机受管的 CLI 本体与软链一并删除（npm 安装方式会输出手动卸载命令）
uni-memory uninstall -g --purge-cli
```

---

## 常见问题（FAQ）

<details>
<summary><strong>1. 普通项目没有运行 <code>uni-memory init</code>，全局接入后会被打扰吗？</strong></summary>

不会。全局注入的提示词带有严格门控：仅当项目根目录存在 `docs/memory/` 时才触发检索和沉淀；不存在时 AI 会完全跳过，也不会自动创建任何文件。

</details>

<details>
<summary><strong>2. 我本机是 Node.js 18 / 20，还能使用吗？</strong></summary>

完全可以。默认的 **Markdown 模式**只需 Node.js ≥ 18；只有切换到 **SQLite 模式**时才需要 Node.js ≥ 22.5（使用了 Node 原生内置的 `node:sqlite`）。低于 22.5 时运行 `uni-memory init` 会自动使用 Markdown 模式，不会报错。

</details>

<details>
<summary><strong>3. Cursor / TRAE / WorkBuddy 为什么推荐再跑一次项目级 <code>uni-memory install</code>？</strong></summary>

这几款 IDE 没有统一的纯文本全局提示词文件，全局接入只会软链 Skill；在项目里跑一次 `uni-memory install` 会生成对应的项目旁挂规则文件（如 `.cursor/rules/uni-memory.mdc`），让对话一开启就自动遵守记忆工作流。

</details>

<details>
<summary><strong>4. 为什么我用 <code>uni-memory migrate --to sqlite</code> 后旧的 <code>.md</code> 文件还在？</strong></summary>

为了确保迁移绝对安全，`migrate` 默认保留旧后端文件作为备份；你可以先通过 `uni-memory search` / `get` / `doctor` 验证新后端无误，再运行 `uni-memory clean --dry-run` 预览并用 `uni-memory clean` 安全清除旧备份。

</details>

<details>
<summary><strong>5. Claude Code 结束时报错 <code>Stop hook reported a problem</code>（提示 <code>[uni-memory 兜底检查]</code>）怎么办？</strong></summary>

这是因为项目目录（`.claude/hooks/uni-memory.mjs`、`.claude/settings.json` / `.claude/settings.local.json`）或用户目录（`~/.claude/`）仍残留了旧版 v1 的 Stop Hook。v2 及 SQLite 后端已废弃该 Hook，在目标项目运行 `uni-memory update`（如全局有残留再运行 `uni-memory update -g`）即可自动清理且不破坏你的其他 Claude Hook 配置。

</details>

---

## 本地开发与测试

```bash
# 运行完整测试套件（Node 原生 node:test，无需安装依赖）
npm test
# 或
bash selftest.sh
```

欢迎提交 Issue 或 Pull Request：[`JosephusZhou/uni-memory`](https://github.com/JosephusZhou/uni-memory)。

## License

[MIT](./LICENSE) © 2026 JosephusZhou
