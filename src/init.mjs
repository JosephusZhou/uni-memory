import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {
  checkMemory,
  configPath,
  ensureSqliteGitignore,
  loadConfig,
  memoryDir,
  rebuildIndex,
  STORAGE_MODES,
  updateProjectConfig,
} from "./memory.mjs"
import { detectLegacyHooks, formatProjectLegacyHookWarnings } from "./legacy-hooks.mjs"
import { ASSETS_DIR, readPackageVersion, resolveEnv } from "./paths.mjs"
import { assertSqliteSupported, initSqliteDb, sqliteDbPath, supportsSqlite } from "./storage-sqlite.mjs"
import { runSingleSelect } from "./tui.mjs"

const GIT_HOOK_BEGIN = "# uni-memory:hook:begin"
const GIT_HOOK_END = "# uni-memory:hook:end"
const LEGACY_GIT_HOOK_MARK = "# uni-memory:hook"

/**
 * 解析项目真实的 pre-commit hook 路径：兼容普通仓库、git worktree/submodule（.git 为文件）以及自定义 core.hooksPath。
 * 对未执行 git init 但手动存在 .git/ 目录的测试目录也能安全回退。
 */
export function resolveGitPreCommitHookPath(root) {
  const gitEntry = path.join(root, ".git")
  let st
  try {
    st = fs.lstatSync(gitEntry)
  } catch {
    return null
  }

  try {
    const raw = execFileSync("git", ["rev-parse", "--git-path", "hooks/pre-commit"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
    if (raw) return path.resolve(root, raw)
  } catch {
    // 非完整 git 仓库（如测试模拟 .git 目录）或未装 git 时走静态回退
  }

  if (st.isDirectory()) {
    return path.join(gitEntry, "hooks", "pre-commit")
  }
  if (st.isFile()) {
    const content = fs.readFileSync(gitEntry, "utf8")
    const match = content.match(/^gitdir:\s*(.+)$/m)
    if (match) {
      const gitDir = path.resolve(root, match[1].trim())
      return path.join(gitDir, "hooks", "pre-commit")
    }
  }
  return null
}

function renderRulesDoc() {
  const tpl = fs.readFileSync(path.join(ASSETS_DIR, "RULES.md"), "utf8")
  return tpl.replaceAll("{{VERSION}}", readPackageVersion())
}

function renderGitHookSnippet() {
  return [
    GIT_HOOK_BEGIN,
    "if command -v uni-memory >/dev/null 2>&1; then",
    "  uni-memory check --staged || exit 1",
    "fi",
    GIT_HOOK_END,
  ].join("\n")
}

function upsertGitPreCommitHook(existing) {
  const snippet = renderGitHookSnippet()
  if (!existing || !existing.trim()) {
    return { changed: true, content: `#!/usr/bin/env bash\n\n${snippet}\n` }
  }
  const norm = existing.replace(/\r\n/g, "\n")

  // 原地替换新版起止块（用函数返回值避免 snippet 中的 $ 触发正则替换符展开）
  const spanRe = new RegExp(`^${GIT_HOOK_BEGIN}\\n[\\s\\S]*?^${GIT_HOOK_END}`, "m")
  if (spanRe.test(norm)) {
    const next = norm.replace(spanRe, () => snippet)
    return { changed: next !== norm, content: next }
  }

  // 兼容替换旧版 v1 单行标记块
  if (norm.includes(LEGACY_GIT_HOOK_MARK)) {
    const lines = norm.split("\n")
    const out = []
    let skipping = false
    let inserted = false
    for (const line of lines) {
      if (line.trim() === LEGACY_GIT_HOOK_MARK) {
        skipping = true
        if (!inserted) {
          out.push(snippet)
          inserted = true
        }
        continue
      }
      if (skipping && line.trim() === "") {
        skipping = false
        out.push("")
        continue
      }
      if (!skipping) out.push(line)
    }
    const next = `${out.join("\n").replace(/\n+$/, "")}\n`
    return { changed: next !== norm, content: next }
  }

  const next = `${norm.replace(/\n+$/, "")}\n\n${snippet}\n`
  return { changed: next !== norm, content: next }
}

export function initProject({
  projectRoot,
  env,
  storage,
  trackDb = false,
  installGitHook = false,
  dryRun = false,
  nodeVersion = process.versions.node,
  warnLegacyHooks = true,
} = {}) {
  const root = path.resolve(projectRoot || process.cwd())
  const resolvedEnv = env || resolveEnv()
  const memDir = memoryDir(root)
  const rulesPath = path.join(memDir, "RULES.md")
  const desiredRules = renderRulesDoc()

  const ops = []
  const warnings = []
  const notes = []

  const dirExists = fs.existsSync(memDir)
  let effectiveStorage
  if (dirExists) {
    const existingCfg = loadConfig(root)
    effectiveStorage = existingCfg.config.storage
    if (storage && storage !== effectiveStorage) {
      warnings.push(
        `项目已存在 docs/memory/（当前为 ${effectiveStorage} 模式），已保留既有存储模式；如需切换请运行 uni-memory migrate --to ${storage}`,
      )
    }
  } else {
    effectiveStorage = storage || "markdown"
    if (!STORAGE_MODES.has(effectiveStorage)) {
      throw new Error(`--storage 必须是：${[...STORAGE_MODES].join(" | ")}`)
    }
  }

  if (effectiveStorage === "sqlite") {
    assertSqliteSupported(nodeVersion)
  }

  ops.push({
    op: dirExists ? "=" : "+",
    target: memDir,
    label: dirExists ? "记忆目录已存在" : "创建项目记忆目录 docs/memory/",
    apply: () => {
      if (!dirExists) fs.mkdirSync(memDir, { recursive: true })
    },
  })

  const existingRules = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, "utf8") : null
  if (existingRules === null) {
    ops.push({
      op: "+",
      target: rulesPath,
      label: "生成 docs/memory/RULES.md",
      apply: () => {
        fs.mkdirSync(memDir, { recursive: true })
        fs.writeFileSync(rulesPath, desiredRules, "utf8")
      },
    })
  } else if (existingRules.includes("本文件由 uni-memory")) {
    const changed = existingRules.replace(/\r\n/g, "\n") !== desiredRules.replace(/\r\n/g, "\n")
    ops.push({
      op: changed ? "~" : "=",
      target: rulesPath,
      label: changed ? "更新 docs/memory/RULES.md" : "docs/memory/RULES.md 已是最新",
      apply: () => {
        if (changed) fs.writeFileSync(rulesPath, desiredRules, "utf8")
      },
    })
  } else {
    warnings.push(`保留 ${rulesPath}：未检测到 uni-memory 生成标记，视为用户自定义规则文档`)
    ops.push({ op: "!", target: rulesPath, label: "跳过自定义 RULES.md", apply: () => {} })
  }

  if (effectiveStorage === "sqlite") {
    const cfgFile = configPath(root)
    const cfgState = loadConfig(root)
    const needsConfigWrite = !cfgState.exists || cfgState.config.storage !== "sqlite"
    ops.push({
      op: needsConfigWrite ? (cfgState.exists ? "~" : "+") : "=",
      target: cfgFile,
      label: needsConfigWrite ? "写入 docs/memory/config.json（storage: sqlite）" : "docs/memory/config.json 已启用 sqlite",
      apply: () => {
        if (needsConfigWrite) updateProjectConfig(root, { storage: "sqlite" })
      },
    })

    const dbFile = sqliteDbPath(root)
    const dbExists = fs.existsSync(dbFile)
    ops.push({
      op: dbExists ? "=" : "+",
      target: dbFile,
      label: dbExists ? "SQLite 数据库已存在" : "初始化 SQLite 数据库 docs/memory/memory.db",
      apply: () => {
        if (!dbExists) initSqliteDb(root, { nodeVersion })
      },
    })

    if (!trackDb) {
      const giFile = path.join(memDir, ".gitignore")
      const giExisting = fs.existsSync(giFile) ? fs.readFileSync(giFile, "utf8").replace(/\r\n/g, "\n") : ""
      const giLines = giExisting.split("\n").map((l) => l.trim())
      const giHasRule = giLines.includes("memory.db*") || giLines.includes("memory.db")
      ops.push({
        op: giHasRule ? "=" : fs.existsSync(giFile) ? "~" : "+",
        target: giFile,
        label: giHasRule ? "docs/memory/.gitignore 已忽略 memory.db*" : "写入 docs/memory/.gitignore（忽略 memory.db*）",
        apply: () => {
          if (!giHasRule) ensureSqliteGitignore(root)
        },
      })
    }
  }

  if (installGitHook) {
    const hookPath = resolveGitPreCommitHookPath(root)
    if (!hookPath) {
      warnings.push("未检测到有效的 Git 仓库，已跳过 --install-git-hook")
    } else {
      const existingHook = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, "utf8") : ""
      const nextHook = upsertGitPreCommitHook(existingHook)
      ops.push({
        op: nextHook.changed ? (existingHook ? "~" : "+") : "=",
        target: hookPath,
        label: nextHook.changed ? "写入 Git pre-commit 校验片段" : "Git pre-commit 校验片段已是最新",
        apply: () => {
          if (nextHook.changed) {
            fs.mkdirSync(path.dirname(hookPath), { recursive: true })
            fs.writeFileSync(hookPath, nextHook.content, { encoding: "utf8", mode: 0o755 })
            fs.chmodSync(hookPath, 0o755)
          }
        },
      })
    }
  }

  let applied = 0
  let checkResult = null
  if (!dryRun) {
    for (const item of ops) {
      if (item.op === "+" || item.op === "~") {
        item.apply()
        applied += 1
      }
    }
    rebuildIndex(root, true)
    checkResult = checkMemory(root)
  }

  const globalSkillInstalled = fs.existsSync(path.join(resolvedEnv.canonicalGlobalSkillDir, "SKILL.md"))
  if (!globalSkillInstalled) {
    notes.push("未检测到全局安装（~/.agents/skills/uni-memory），建议先运行 `uni-memory install -g`（或在当前项目运行 `uni-memory install`）")
  }

  if (warnLegacyHooks) {
    warnings.push(...formatProjectLegacyHookWarnings(detectLegacyHooks(root, { scope: "project" }), root))
  }

  const changedCount = ops.filter((o) => o.op === "+" || o.op === "~").length
  return {
    root,
    storage: effectiveStorage,
    ops,
    warnings,
    notes,
    changedCount,
    applied,
    dryRun,
    globalSkillInstalled,
    checkResult,
  }
}

function parseInitFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "-h" || token === "--help") flags.help = true
    else if (token === "--dry-run") flags.dryRun = true
    else if (token === "--yes" || token === "-y") flags.yes = true
    else if (token === "--track-db") flags.trackDb = true
    else if (token === "--install-git-hook") flags.installGitHook = true
    else if (token === "--storage") {
      const next = argv[i + 1]
      if (!next || next.startsWith("-")) {
        throw new Error("选项 --storage 缺少模式参数（markdown | sqlite）")
      }
      flags.storage = next.toLowerCase()
      i += 1
    } else if (token.startsWith("--storage=")) {
      const val = token.slice("--storage=".length).toLowerCase()
      if (!val) throw new Error("选项 --storage 缺少模式参数（markdown | sqlite）")
      flags.storage = val
    } else if (token === "--target" || token === "--root") {
      const next = argv[i + 1]
      if (!next || next.startsWith("-")) {
        throw new Error(`选项 ${token} 缺少目录参数`)
      }
      flags.target = next
      i += 1
    } else if (token.startsWith("--target=")) {
      const val = token.slice("--target=".length)
      if (!val) throw new Error("选项 --target 缺少目录参数")
      flags.target = val
    } else if (token.startsWith("--root=")) {
      const val = token.slice("--root=".length)
      if (!val) throw new Error("选项 --root 缺少目录参数")
      flags.target = val
    } else {
      throw new Error(`未知选项：${token}。运行 uni-memory init --help 查看可用选项`)
    }
  }
  return flags
}

export async function runInitCommand(rawArgs = [], options = {}) {
  const flags = parseInitFlags(rawArgs)
  if (flags.help) {
    console.log(`uni-memory init — 在当前项目初始化并启用 docs/memory/

用法：
  uni-memory init [选项]

选项：
  --target <目录>             目标项目根目录（默认当前工作目录）
  --storage <markdown|sqlite> 指定记忆存储模式（sqlite 需 Node.js >= 22.5）
  --track-db                  SQLite 模式下不自动在 docs/memory/.gitignore 忽略 memory.db*
  --install-git-hook          幂等追加 uni-memory check --staged 到 .git/hooks/pre-commit
  --dry-run                   仅预览待改动项，不落盘
  -y, --yes                   跳过交互选择，按默认模式（markdown）初始化
  -h, --help                  显示帮助`)
    return
  }

  const projectRoot = path.resolve(flags.target || process.cwd())
  const nodeVersion = options.nodeVersion || process.versions.node
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const selectStorage = options.selectStorage || runSingleSelect
  const dirExists = fs.existsSync(memoryDir(projectRoot))

  let chosenStorage = flags.storage
  if (!chosenStorage && !dirExists && !flags.dryRun && !flags.yes && isTTY && supportsSqlite(nodeVersion)) {
    const picked = await selectStorage({
      title: "选择项目记忆存储模式（uni-memory init）",
      summaryLines: ["可随时通过 `uni-memory migrate --to <sqlite|markdown>` 无损互转"],
      items: [
        {
          id: "markdown",
          label: "Markdown 文件",
          detail: "默认，纯文本进 Git，适合团队协作与 PR 审查",
        },
        {
          id: "sqlite",
          label: "SQLite 数据库",
          detail: "单文件 + FTS5 强检索 + 免维护索引，默认不进 Git",
        },
      ],
    })
    if (picked === null) {
      console.log("已取消初始化。")
      return
    }
    chosenStorage = picked
  }

  const res = initProject({
    projectRoot,
    env: options.env || resolveEnv(),
    storage: chosenStorage,
    trackDb: Boolean(flags.trackDb),
    installGitHook: Boolean(flags.installGitHook),
    dryRun: Boolean(flags.dryRun),
    nodeVersion,
  })

  for (const item of res.ops) {
    console.log(`  ${item.op} ${item.target}  — ${item.label}`)
  }
  for (const w of res.warnings) console.warn(`⚠ ${w}`)
  for (const n of res.notes) console.log(`ℹ ${n}`)

  if (res.dryRun) {
    console.log(`\n干跑：${res.changedCount} 处待改动（存储模式：${res.storage}）`)
    return
  }

  if (res.checkResult && res.checkResult.errors.length > 0) {
    for (const err of res.checkResult.errors) console.error(`✖ ${err}`)
    process.exitCode = 1
    return
  }
  console.log(`\n✔ 项目记忆已初始化（${res.storage}）：${path.join(res.root, "docs", "memory")}`)
}
