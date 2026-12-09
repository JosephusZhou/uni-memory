#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { detectLegacyHooks, formatProjectLegacyHookWarnings } from "./legacy-hooks.mjs"
import {
  assertSqliteSupported,
  initSqliteDb,
  SQLITE_DB_NAME,
  sqliteArchiveEntries,
  sqliteDbPath,
  sqliteDbSizeBytes,
  sqliteDeleteEntry,
  sqliteGetEntry,
  sqliteListActiveEntries,
  sqliteListEntries,
  sqliteSearchEntries,
  sqliteUpsertEntry,
  sqliteUpsertMany,
  supportsSqlite,
} from "./storage-sqlite.mjs"

export const MEMORY_DIR = ["docs", "memory"]
export const INDEX_NAME = "INDEX.md"
export const HISTORY_NAME = "HISTORY.md"
export const CONFIG_NAME = "config.json"
export const ARCHIVE_DIR = "archive"
export const RESERVED = new Set([
  INDEX_NAME,
  HISTORY_NAME,
  "README.md",
  "TEMPLATE.md",
  "RULES.md",
  CONFIG_NAME,
])
export const TYPES = new Set(["decision", "pitfall", "convention", "command", "integration", "domain"])
export const STATUSES = new Set(["active", "draft", "stale", "superseded"])
export const CONFIDENCES = new Set(["high", "medium", "low"])
export const WRITE_MODES = new Set(["direct", "draft", "by-type"])
export const RECALL_MODES = new Set(["hybrid", "active", "passive"])
export const STORAGE_MODES = new Set(["markdown", "sqlite"])
export const BY_TYPE_DRAFT_TYPES = new Set(["decision", "convention", "domain"])
export const MAX_RECOMMENDED_PINNED = 5

export const DEFAULT_CONFIG = Object.freeze({
  storage: "markdown",
  writeMode: "direct",
  recallMode: "hybrid",
  nudgeOnEdit: true,
  maxRecallItems: 5,
  maxRecallChars: 3000,
  staleDays: 180,
  driftCommits: 5,
  driftLines: 150,
  indexSplitThreshold: 40,
})

const GENERIC_PATH_SEGMENTS = new Set([
  "src", "lib", "app", "apps", "pkg", "pkgs", "packages", "internal", "common", "shared",
  "utils", "util", "helpers", "helper", "index", "main", "mod", "tests", "test", "__tests__",
  "spec", "specs", "dist", "build", "scripts", "docs", "doc",
])

function die(message, code = 1) {
  console.error(`✖ ${message}`)
  process.exit(code)
}

function ok(message) {
  console.log(`✔ ${message}`)
}

function warn(message) {
  console.warn(`⚠ ${message}`)
}

function usage() {
  console.log(`uni-memory 记忆操作命令

用法：
  uni-memory new --title <标题> --type <类型> [选项]
  uni-memory get <id> [--json]
  uni-memory edit <id> [选项]
  uni-memory index
  uni-memory check [--strict] [--no-git] [--staged]
  uni-memory search <关键词...> [选项]
  uni-memory context [路径...] [--git-diff] [--limit 5] [--max-chars 3000] [--json]
  uni-memory drafts [--json]
  uni-memory approve <id> [--note <说明>]
  uni-memory reject <id> [--reason <原因>] [--delete]
  uni-memory pin <id> | unpin <id>
  uni-memory supersede <旧id> --by <新id> [--reason <原因>]
  uni-memory stale <id> [--reason <原因>]
  uni-memory touch <id> [--note <说明>] [--activate]
  uni-memory gc [--write] [--superseded-days 90] [--stale-days 180] [--json]
  uni-memory stats [--no-git] [--json]
  uni-memory migrate --to <sqlite|markdown> [--force] [--clean] [--track-db]
  uni-memory clean [--dry-run] [--force] [--json]

new 选项：
  --title <文本>        必填，一句话结论
  --type <类型>         decision | pitfall | convention | command | integration | domain
  --scope <范围>        默认 general
  --tags <a,b>          逗号分隔
  --sources <a,b>       逗号分隔的文件/链接
  --confidence <级别>   high | medium | low，默认 medium
  --body <文本>         一步写入正文内容（与 --body-file 互斥）
  --body-file <路径|->  从文件或标准输入(-)读取正文
  --draft / --active    显式指定初始状态（覆盖 config.json 的 writeMode）
  --pinned              标记为最高优先级项目铁律（仅 active 有效）
  --redact              命中敏感凭据时自动脱敏为 {env:REDACTED}
  --strict-dedupe       发现高度相似或同源记忆时中止创建
  --root <目录>         项目根目录，默认自动向上查找

edit 选项：
  --title <文本>        更新标题
  --body <文本>         替换正文内容（与 --body-file 互斥）
  --body-file <路径|->  从文件或标准输入(-)读取替换正文
  --scope <范围>        更新范围
  --tags <a,b>          覆盖标签列表
  --sources <a,b>       覆盖来源列表
  --confidence <级别>   high | medium | low
  --append-log <说明>   向变更记录追加一条日志
  --redact              命中敏感凭据时自动脱敏为 {env:REDACTED}

search 选项：
  --type <类型>         按类型过滤
  --scope <范围>        按范围过滤
  --tag <标签>          按标签过滤
  --file <路径>         按来源文件路径过滤
  --status <状态>       指定状态过滤（默认仅 active）
  --include-stale       同时包含 stale 记忆
  --include-archive     同时搜索 archive/ 归档记忆
  --all                 包含所有状态（active/draft/stale/superseded）
  --limit <数量>        默认 10
  --brief               只输出标题、元数据、结论与来源
  --max-chars <字符数>  输出字符软预算
  --json                输出 JSON

说明：
  记忆固定放在 <root>/docs/memory/，索引由本脚本生成，不要手改。
  可选配置文件：<root>/docs/memory/config.json。`)
}

export function findRoot(start = process.cwd()) {
  let current = path.resolve(start)
  while (true) {
    const markers = [
      path.join(current, ...MEMORY_DIR),
      path.join(current, ".git"),
      path.join(current, "opencode.json"),
      path.join(current, "opencode.jsonc"),
      path.join(current, ".opencode"),
    ]
    if (markers.some((item) => fs.existsSync(item))) return current
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(start)
    current = parent
  }
}

export function memoryDir(root) {
  return path.join(root, ...MEMORY_DIR)
}

export function indexPath(root) {
  return path.join(memoryDir(root), INDEX_NAME)
}

export function historyPath(root) {
  return path.join(memoryDir(root), HISTORY_NAME)
}

export function configPath(root) {
  return path.join(memoryDir(root), CONFIG_NAME)
}

export function rel(root, file) {
  return path.relative(root, file).split(path.sep).join("/")
}

export function loadConfig(root) {
  const file = configPath(root)
  const config = { ...DEFAULT_CONFIG }
  if (!fs.existsSync(file)) {
    return { config, exists: false, errors: [] }
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return {
      config,
      exists: true,
      errors: [`config.json 解析失败：${error.message}`],
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      config,
      exists: true,
      errors: ["config.json 根节点必须是 JSON 对象"],
    }
  }

  const errors = []
  if (parsed.storage !== undefined) {
    if (STORAGE_MODES.has(parsed.storage)) config.storage = parsed.storage
    else errors.push(`config.json：storage 必须是 ${[...STORAGE_MODES].join(" | ")}`)
  }
  if (parsed.writeMode !== undefined) {
    if (WRITE_MODES.has(parsed.writeMode)) config.writeMode = parsed.writeMode
    else errors.push(`config.json：writeMode 必须是 ${[...WRITE_MODES].join(" | ")}`)
  }
  if (parsed.recallMode !== undefined) {
    if (RECALL_MODES.has(parsed.recallMode)) config.recallMode = parsed.recallMode
    else errors.push(`config.json：recallMode 必须是 ${[...RECALL_MODES].join(" | ")}`)
  }
  if (parsed.nudgeOnEdit !== undefined) {
    if (typeof parsed.nudgeOnEdit === "boolean") config.nudgeOnEdit = parsed.nudgeOnEdit
    else errors.push("config.json：nudgeOnEdit 必须是布尔值")
  }
  const intFields = [
    "maxRecallItems",
    "maxRecallChars",
    "staleDays",
    "driftCommits",
    "driftLines",
    "indexSplitThreshold",
  ]
  for (const key of intFields) {
    if (parsed[key] === undefined) continue
    if (typeof parsed[key] === "number" && Number.isInteger(parsed[key]) && parsed[key] > 0) {
      config[key] = parsed[key]
    } else {
      errors.push(`config.json：${key} 必须是正整数`)
    }
  }

  return { config, exists: true, errors }
}

export function parseArgs(argv) {
  const result = { _: [] }
  const booleanFlags = new Set([
    "strict", "all", "include-stale", "include-archive", "brief", "json",
    "git-diff", "redact", "strict-dedupe", "activate", "pinned", "draft",
    "active", "no-git", "write", "dry-run", "staged", "delete", "force",
    "clean", "track-db",
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith("--")) {
      result._.push(arg)
      continue
    }
    const eq = arg.indexOf("=")
    if (eq !== -1) {
      result[arg.slice(2, eq)] = arg.slice(eq + 1)
      continue
    }
    const key = arg.slice(2)
    if (booleanFlags.has(key)) {
      result[key] = true
      continue
    }
    if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
      result[key] = argv[i + 1]
      i += 1
    } else {
      result[key] = true
    }
  }
  return result
}

export function today() {
  const date = new Date()
  const pad = (value) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function slugify(input) {
  return String(input)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
}

export function yamlString(value) {
  return JSON.stringify(String(value))
}

export function yamlArray(values) {
  return `[${values.map(yamlString).join(", ")}]`
}

export function splitList(value) {
  if (value === undefined || value === null || value === true) return []
  return String(value)
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function dedupe(values) {
  return [...new Set(values)]
}

function splitInlineList(inner) {
  const result = []
  let current = ""
  let quote = null
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i]
    if (quote) {
      current += char
      if (char === "\\" && quote === '"') {
        current += inner[i + 1] ?? ""
        i += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ",") {
      if (current.trim()) result.push(current.trim())
      current = ""
      continue
    }
    current += char
  }
  if (current.trim()) result.push(current.trim())
  return result
}

export function parseScalar(raw) {
  const value = String(raw).trim()
  if (value === "") return ""
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim()
    if (!inner) return []
    return splitInlineList(inner).map((item) => parseScalar(item))
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value === "true") return true
  if (value === "false") return false
  if (value === "null" || value === "~") return null
  return value
}

export function parseYaml(raw) {
  const data = {}
  let pending = null
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue
    const listMatch = /^\s*-\s+(.*)$/.exec(line)
    if (listMatch && pending) {
      if (!Array.isArray(data[pending])) data[pending] = []
      data[pending].push(parseScalar(listMatch[1]))
      continue
    }
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) {
      pending = null
      continue
    }
    const key = match[1]
    const rest = match[2].trim()
    if (rest === "") {
      data[key] = []
      pending = key
    } else {
      data[key] = parseScalar(rest)
      pending = null
    }
  }
  return data
}

export function parseFrontmatter(text) {
  if (!text.startsWith("---")) return { data: {}, body: text }
  const firstLineEnd = text.indexOf("\n")
  if (firstLineEnd === -1 || text.slice(0, firstLineEnd).trim() !== "---") {
    return { data: {}, body: text }
  }
  const close = /\n---\s*(?:\n|$)/.exec(text.slice(firstLineEnd + 1))
  if (!close) return { data: {}, body: text }
  const raw = text.slice(firstLineEnd + 1, firstLineEnd + 1 + close.index)
  const bodyStart = firstLineEnd + 1 + close.index + close[0].length
  return { data: parseYaml(raw), body: text.slice(bodyStart) }
}

function formatYamlValue(key, value) {
  if (Array.isArray(value)) return yamlArray(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") return String(value)
  if (key === "type" || key === "status" || key === "confidence" || key === "created" || key === "updated") {
    return String(value)
  }
  return yamlString(value)
}

export function updateFrontmatter(text, patch) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  if (!text.startsWith("---")) return text
  const firstLineEnd = text.indexOf("\n")
  if (firstLineEnd === -1 || text.slice(0, firstLineEnd).trim() !== "---") return text
  const rest = text.slice(firstLineEnd + 1)
  const close = /\r?\n---\s*(?:\r?\n|$)/.exec(rest)
  if (!close) return text

  const raw = rest.slice(0, close.index)
  const after = rest.slice(close.index)
  const lines = raw.split(/\r?\n/)
  const out = []
  const seen = new Set()
  let skippingListFor = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (skippingListFor !== null) {
      if (/^\s*-\s+/.test(line)) continue
      skippingListFor = null
    }
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) {
      out.push(line)
      continue
    }
    const key = match[1]
    if (!(key in patch) || patch[key] === undefined) {
      out.push(line)
      continue
    }
    seen.add(key)
    const nextVal = patch[key]
    if (match[2].trim() === "") skippingListFor = key
    if (nextVal === null) continue
    out.push(`${key}: ${formatYamlValue(key, nextVal)}`)
  }

  for (const [key, value] of Object.entries(patch)) {
    if (seen.has(key) || value === undefined || value === null) continue
    out.push(`${key}: ${formatYamlValue(key, value)}`)
  }

  return `---${eol}${out.join(eol)}${after}`
}

export function appendChangeLog(text, entryLine) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const lines = text.split(/\r?\n/)
  const headingIdx = lines.findIndex((line) => /^##\s+变更记录\s*$/.test(line.trim()))
  const bullet = `- ${entryLine}`

  if (headingIdx === -1) {
    const trimmed = text.replace(/\s+$/, "")
    return `${trimmed}${eol}${eol}## 变更记录${eol}${eol}${bullet}${eol}`
  }

  let nextSection = lines.length
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      nextSection = i
      break
    }
  }

  let insertAt = nextSection
  while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === "") {
    insertAt -= 1
  }
  if (insertAt === headingIdx + 1) {
    lines.splice(insertAt, 0, "", bullet)
  } else {
    lines.splice(insertAt, 0, bullet)
  }
  const joined = lines.join(eol)
  return joined.endsWith(eol) ? joined : `${joined}${eol}`
}

function toArray(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined && String(item).trim() !== "")
      .map((item) => String(item).trim())
  }
  if (value === undefined || value === null || value === "") return []
  return [String(value).trim()]
}

function firstHeading(body) {
  const match = /^#\s+(.+)$/m.exec(body)
  return match ? match[1].trim() : ""
}

export function extractSectionSummary(body, headingKeywords, maxChars = 240) {
  const stripped = String(body || "").replace(/<!--[\s\S]*?-->/g, "")
  const lines = stripped.split(/\r?\n/)
  let active = false
  const collected = []
  for (const raw of lines) {
    const headingMatch = /^##\s+(.+)$/.exec(raw.trim())
    if (headingMatch) {
      if (active) break
      const title = headingMatch[1].trim()
      if (headingKeywords.some((kw) => title.includes(kw))) {
        active = true
      }
      continue
    }
    if (!active) continue
    const trimmed = raw.trim()
    if (!trimmed) {
      if (collected.length) break
      continue
    }
    collected.push(trimmed)
  }
  const text = collected.join(" ").replace(/\s+/g, " ").trim()
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function daysSince(value) {
  const date = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return null
  return Math.floor((Date.now() - date.getTime()) / 86400000)
}

function parseEntryFile(file, name, archived = false) {
  const text = fs.readFileSync(file, "utf8")
  const { data, body } = parseFrontmatter(text)
  const base = name.replace(/\.md$/, "")
  return {
    file,
    name,
    base,
    archived,
    text,
    data,
    body,
    id: String(data.id ?? base),
    title: String(data.title ?? firstHeading(body) ?? base),
    type: String(data.type ?? "unknown"),
    status: String(data.status ?? "unknown"),
    scope: String(data.scope ?? "general"),
    tags: toArray(data.tags),
    sources: toArray(data.sources),
    created: String(data.created ?? ""),
    updated: String(data.updated ?? data.created ?? ""),
    confidence: String(data.confidence ?? "unknown"),
    superseded_by: data.superseded_by ? String(data.superseded_by).trim() : "",
    pinned: data.pinned === true,
    verified_commit: data.verified_commit ? String(data.verified_commit).trim() : "",
    conclusion: extractSectionSummary(body, ["结论"]),
    boundary: extractSectionSummary(body, ["边界与验证", "边界"]),
  }
}

export function isSqliteStorage(root) {
  return loadConfig(root).config.storage === "sqlite"
}

export function readMarkdownEntries(root) {
  const dir = memoryDir(root)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name.endsWith(".md") && !RESERVED.has(name) && !name.startsWith("_"))
    .sort()
    .map((name) => parseEntryFile(path.join(dir, name), name, false))
}

export function readMarkdownArchivedEntries(root) {
  const archiveRoot = path.join(memoryDir(root), ARCHIVE_DIR)
  if (!fs.existsSync(archiveRoot)) return []
  const result = []
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name)
      if (item.isDirectory()) {
        walk(full)
      } else if (item.isFile() && item.name.endsWith(".md") && !RESERVED.has(item.name)) {
        const entry = parseEntryFile(full, item.name, true)
        const relSub = path.relative(archiveRoot, dir).split(path.sep).join("/")
        entry.archive_month = relSub && relSub !== "." ? relSub : ""
        result.push(entry)
      }
    }
  }
  walk(archiveRoot)
  return result.sort((a, b) => a.file.localeCompare(b.file))
}

export function readEntries(root) {
  if (isSqliteStorage(root)) return sqliteListEntries(root, { archived: false })
  return readMarkdownEntries(root)
}

export function readArchivedEntries(root) {
  if (isSqliteStorage(root)) return sqliteListEntries(root, { archived: true })
  return readMarkdownArchivedEntries(root)
}

function findEntryById(entries, rawId) {
  const normalized = String(rawId || "").trim().replace(/\.md$/, "")
  if (!normalized) return null
  return entries.find((entry) => entry.id === normalized || entry.base === normalized) || null
}

// ---------- Git 只读能力 ----------

export function getGitHeadShort(root) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return ""
  }
}

function gitCommitExists(root, commit) {
  if (!commit) return false
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
      cwd: root,
      stdio: ["ignore", "ignore", "ignore"],
    })
    return true
  } catch {
    return false
  }
}

export function checkSourceDrift(root, entry, config) {
  if (entry.status !== "active" || !entry.verified_commit) {
    return { drifted: false, commits: 0, lines: 0 }
  }
  const localSources = entry.sources
    .map(normalizeSource)
    .filter((s) => s && !/^(?:https?:\/\/|mailto:|#)/i.test(s) && !/[*?[\]{}]/.test(s))
    .filter((s) => fs.existsSync(path.isAbsolute(s) ? s : path.resolve(root, s)))
  if (!localSources.length) {
    return { drifted: false, commits: 0, lines: 0 }
  }
  if (!gitCommitExists(root, entry.verified_commit)) {
    return { drifted: false, commits: 0, lines: 0, skipped: "commit_not_found" }
  }
  try {
    const out = execFileSync(
      "git",
      ["log", "--format=tformat:__COMMIT__", "--numstat", `${entry.verified_commit}..HEAD`, "--", ...localSources],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    )
    let commits = 0
    let lines = 0
    for (const line of out.split(/\r?\n/)) {
      if (line === "__COMMIT__") {
        commits += 1
        continue
      }
      const stat = /^(\d+)\t(\d+)\t/.exec(line)
      if (stat) {
        lines += Number(stat[1]) + Number(stat[2])
      }
    }
    const drifted = commits >= config.driftCommits || lines >= config.driftLines
    return { drifted, commits, lines }
  } catch {
    return { drifted: false, commits: 0, lines: 0, skipped: "git_error" }
  }
}

function getGitChangedFiles(root) {
  try {
    const out = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const files = []
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue
      let target = line.slice(3).trim()
      if (target.includes(" -> ")) target = target.split(" -> ").pop().trim()
      target = target.replace(/^"(.*)"$/, "$1")
      if (target && !target.startsWith("docs/memory/")) files.push(target)
    }
    return dedupe(files)
  } catch {
    return []
  }
}

// ---------- 模板与索引（INDEX.md + HISTORY.md） ----------

function cell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim()
}

function buildBodySkeleton({ title, status, date }) {
  return `# ${title}

## 结论

<!-- 一句话：以后遇到同类问题，应该怎么做/怎么判断。 -->

## 背景

<!-- 什么场景会触发；为什么值得记。 -->

## 关键事实 / 根因

<!-- 报错原文、版本号、文件路径、符号名；至少一项可复核证据。 -->

## 做法

<!-- 具体步骤、命令、代码位置；不要贴大段代码。 -->

## 边界与验证

<!-- 适用/不适用场景；怎么验证有效；失效条件。 -->

## 相关位置

<!-- 相关文件、PR、Issue、文档链接。 -->

## 变更记录

- ${date}: 创建${status === "draft" ? "（待审草稿）" : ""}
`
}

function renderMarkdownEntry({
  id,
  title,
  type,
  status,
  scope,
  tags = [],
  sources = [],
  created,
  updated,
  confidence,
  superseded_by = "",
  pinned = false,
  verified_commit = "",
  body = "",
}) {
  const fmLines = [
    `id: ${yamlString(id)}`,
    `title: ${yamlString(title)}`,
    `type: ${type}`,
    `status: ${status}`,
    `scope: ${yamlString(scope)}`,
    `tags: ${yamlArray(tags)}`,
    `created: ${created}`,
    `updated: ${updated || created}`,
    `confidence: ${confidence}`,
    `sources: ${yamlArray(sources)}`,
  ]
  if (superseded_by) fmLines.push(`superseded_by: ${yamlString(superseded_by)}`)
  if (pinned) fmLines.push("pinned: true")
  if (verified_commit) fmLines.push(`verified_commit: ${yamlString(verified_commit)}`)
  const cleanBody = String(body || "").replace(/^\r?\n+/, "").replace(/\r?\n*$/, "")
  return `---\n${fmLines.join("\n")}\n---\n\n${cleanBody}\n`
}

function buildTemplate({ id, title, type, status, scope, tags, sources, confidence, pinned, verifiedCommit, date, body }) {
  const finalBody = body !== undefined && body !== null ? body : buildBodySkeleton({ title, status, date })
  return renderMarkdownEntry({
    id,
    title,
    type,
    status,
    scope,
    tags,
    sources,
    created: date,
    updated: date,
    confidence,
    pinned,
    verified_commit: verifiedCommit,
    body: finalBody,
  })
}

function prepareSqliteEntry(entry) {
  const body = String(entry.body || "").replace(/\r\n/g, "\n")
  return {
    ...entry,
    body,
    conclusion: extractSectionSummary(body, ["结论"]),
    boundary: extractSectionSummary(body, ["边界与验证", "边界"]),
  }
}

function sortEntriesDesc(entries) {
  return [...entries].sort((a, b) => {
    const left = a.updated || a.created || ""
    const right = b.updated || b.created || ""
    return right.localeCompare(left) || a.name.localeCompare(b.name)
  })
}

function formatTableRow(entry) {
  const tags = entry.tags.length ? entry.tags.map((tag) => `#${cell(tag)}`).join(" ") : "—"
  return `| ${cell(entry.updated || entry.created || "—")} | \`${cell(entry.type)}\` | [${cell(entry.title)}](./${entry.name}) | ${cell(entry.scope)} | ${tags} | ${cell(entry.confidence)} |`
}

function formatHistoryRow(entry) {
  const tags = entry.tags.length ? entry.tags.map((tag) => `#${cell(tag)}`).join(" ") : "—"
  const ref = entry.superseded_by ? ` → \`${cell(entry.superseded_by)}\`` : ""
  return `| ${cell(entry.updated || entry.created || "—")} | \`${cell(entry.type)}\` | [${cell(entry.title)}](./${entry.name}) | ${cell(entry.scope)} | ${tags} | ${cell(entry.status)}${ref} |`
}

export function buildIndex(entries, root, config = DEFAULT_CONFIG) {
  const latest = entries.reduce(
    (max, entry) => (entry.updated && entry.updated > max ? entry.updated : max),
    "",
  )
  const date = latest || today()
  const byType = new Map()
  const byStatus = new Map()
  for (const entry of entries) {
    byType.set(entry.type, (byType.get(entry.type) ?? 0) + 1)
    byStatus.set(entry.status, (byStatus.get(entry.status) ?? 0) + 1)
  }
  const typeSummary = [...byType.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([type, count]) => `${type} ${count}`)
    .join(" · ")
  const statusSummary = [...byStatus.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([status, count]) => `${status} ${count}`)
    .join(" · ")

  const sorted = sortEntriesDesc(entries)
  const activeEntries = sorted.filter((entry) => entry.status === "active")
  const pinnedEntries = activeEntries.filter((entry) => entry.pinned)
  const draftEntries = sorted.filter((entry) => entry.status === "draft")
  const historyEntries = sorted.filter((entry) => entry.status === "stale" || entry.status === "superseded")
  const scriptRel = rel(root, fileURLToPath(import.meta.url))

  const incomplete = sorted.filter(
    (entry) =>
      !TYPES.has(entry.type) ||
      !STATUSES.has(entry.status) ||
      !entry.created ||
      !entry.updated ||
      !entry.confidence,
  )

  const lines = [
    "# 项目记忆索引",
    "",
    "> 本文件由 uni-memory 脚本生成，请勿手改。",
    `> 重建：\`node ${scriptRel} index\``,
    `> 最后更新：${date}`,
    "",
    "## 概览",
    "",
    `- 记忆总数：${entries.length}（生效 ${activeEntries.length}）`,
    `- 状态：${statusSummary || "—"}`,
    `- 类型：${typeSummary || "—"}`,
  ]

  if (draftEntries.length) {
    lines.push(
      `- 待审草稿：${draftEntries.length} 条（不参与日常召回，运行 \`node ${scriptRel} drafts\` 查看并审批）`,
    )
  }

  if (pinnedEntries.length) {
    lines.push(
      "",
      "## 核心铁律（Pinned）",
      "",
      "| 更新日期 | 类型 | 标题 | 范围 | 标签 | 置信度 |",
      "| --- | --- | --- | --- | --- | --- |",
      ...pinnedEntries.map(formatTableRow),
    )
  }

  if (activeEntries.length >= (config.indexSplitThreshold ?? DEFAULT_CONFIG.indexSplitThreshold)) {
    const byScope = new Map()
    for (const entry of activeEntries) {
      let bucket = byScope.get(entry.scope)
      if (!bucket) {
        bucket = { count: 0, latest: "", tagCounts: new Map() }
        byScope.set(entry.scope, bucket)
      }
      bucket.count += 1
      const d = entry.updated || entry.created || ""
      if (d > bucket.latest) bucket.latest = d
      for (const tag of entry.tags) {
        bucket.tagCounts.set(tag, (bucket.tagCounts.get(tag) ?? 0) + 1)
      }
    }
    const scopeRows = [...byScope.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .map(([scope, info]) => {
        const topTags = [...info.tagCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 4)
          .map(([t]) => `#${cell(t)}`)
          .join(" ")
        return `| \`${cell(scope)}\` | ${info.count} | ${topTags || "—"} | ${cell(info.latest || "—")} |`
      })

    lines.push(
      "",
      "## 模块导航",
      "",
      `> 生效记忆较多，可先按模块定位后运行 \`node ${scriptRel} search "<关键词>" --scope <范围>\`。`,
      "",
      "| 范围 | 生效条数 | 常用标签 | 最近更新 |",
      "| --- | --- | --- | --- |",
      ...scopeRows,
    )
  }

  lines.push(
    "",
    "## 生效记忆列表",
    "",
    "| 更新日期 | 类型 | 标题 | 范围 | 标签 | 置信度 |",
    "| --- | --- | --- | --- | --- | --- |",
  )

  if (activeEntries.length) lines.push(...activeEntries.map(formatTableRow))
  else lines.push("| — | — | （暂无生效记忆） | — | — | — |")

  if (historyEntries.length) {
    const staleCount = historyEntries.filter((e) => e.status === "stale").length
    const supersededCount = historyEntries.filter((e) => e.status === "superseded").length
    lines.push(
      "",
      "## 历史记忆",
      "",
      `- 已过期或已替代的记忆共 ${historyEntries.length} 条（stale ${staleCount} · superseded ${supersededCount}），详见 [HISTORY.md](./HISTORY.md)。`,
    )
  }

  if (incomplete.length) {
    lines.push("", "## 待补元数据", "")
    for (const entry of incomplete) {
      lines.push(`- [${entry.name}](./${entry.name})：缺少或非法的 type/status/created/updated/confidence`)
    }
  }

  lines.push("")
  return lines.join("\n")
}

export function buildHistory(entries, root) {
  const historyEntries = sortEntriesDesc(
    entries.filter((entry) => entry.status === "stale" || entry.status === "superseded"),
  )
  const latest = historyEntries.reduce(
    (max, entry) => (entry.updated && entry.updated > max ? entry.updated : max),
    "",
  )
  const date = latest || today()
  const scriptRel = rel(root, fileURLToPath(import.meta.url))

  const lines = [
    "# 历史记忆清单",
    "",
    "> 本文件由 uni-memory 脚本生成，请勿手改；仅收录 `stale` 与 `superseded` 记忆，不参与默认检索。",
    `> 重建：\`node ${scriptRel} index\``,
    `> 最后更新：${date}`,
    "",
    "| 更新日期 | 类型 | 标题 | 范围 | 标签 | 状态 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...historyEntries.map(formatHistoryRow),
    "",
  ]
  return lines.join("\n")
}

function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, content, "utf8")
  fs.renameSync(tmp, file)
}

export function rebuildIndex(root, quiet = false) {
  const { config } = loadConfig(root)
  if (config.storage === "sqlite") {
    assertSqliteSupported()
    if (!quiet) {
      ok("SQLite 模式维护实时索引，无需生成 INDEX.md / HISTORY.md")
    }
    return false
  }
  const dir = memoryDir(root)
  fs.mkdirSync(dir, { recursive: true })
  const entries = readEntries(root)
  const content = buildIndex(entries, root, config)
  const file = indexPath(root)
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  let changed = false

  if (current !== content) {
    writeAtomic(file, content)
    changed = true
  }

  const historyEntries = entries.filter((e) => e.status === "stale" || e.status === "superseded")
  const hFile = historyPath(root)
  if (historyEntries.length > 0) {
    const hContent = buildHistory(entries, root)
    const hCurrent = fs.existsSync(hFile) ? fs.readFileSync(hFile, "utf8") : ""
    if (hCurrent !== hContent) {
      writeAtomic(hFile, hContent)
      changed = true
    }
  } else if (fs.existsSync(hFile)) {
    fs.unlinkSync(hFile)
    changed = true
  }

  if (!quiet) {
    if (changed) ok(`索引已更新：${rel(root, file)}（${entries.length} 条）`)
    else ok(`索引已是最新：${rel(root, file)}（${entries.length} 条）`)
  }
  return entries
}

// ---------- 防泄密 ----------

function isPlaceholder(value) {
  return /(?:x{4,}|your|example|placeholder|changeme|dummy|sample|redacted|\{env:|process\.env|<|>)/i.test(value)
}

const SECRET_PATTERNS = [
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, "私钥内容"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AWS Access Key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, "GitHub Token"],
  [/\bsk-[A-Za-z0-9]{20,}\b/g, "OpenAI 风格密钥"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "Slack Token"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "Google API Key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "JWT"],
]

const GENERIC_SECRET_PATTERN =
  /\b(?:password|passwd|api[_-]?key|secret|token)\b(\s*[:=]\s*["']?)([^\s"'`]{8,})/gi

export function scanSecrets(text) {
  const hits = new Set()
  const source = String(text || "")
  for (const [pattern, label] of SECRET_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      if (!isPlaceholder(match[0])) hits.add(label)
    }
  }
  for (const match of source.matchAll(GENERIC_SECRET_PATTERN)) {
    const value = match[2]
    if (isPlaceholder(value)) continue
    if (/^[A-Z][A-Z0-9_]+$/.test(value)) continue
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) continue
    if (value.length < 12) continue
    hits.add("疑似明文凭据")
    break
  }
  return [...hits]
}

export function redactSecrets(text) {
  let out = String(text || "")
  for (const [pattern] of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => (isPlaceholder(match) ? match : "{env:REDACTED}"))
  }
  out = out.replace(GENERIC_SECRET_PATTERN, (full, sep, value) => {
    if (isPlaceholder(value)) return full
    if (/^[A-Z][A-Z0-9_]+$/.test(value)) return full
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return full
    if (value.length < 12) return full
    const prefix = full.slice(0, full.length - value.length)
    return `${prefix}{env:REDACTED}`
  })
  return out
}

// ---------- 路径归一化与中英文分词打分 ----------

export function normalizeSource(source) {
  return String(source || "")
    .replace(/^`|`$/g, "")
    .replace(/#L\d+(?:-L\d+)?$/, "")
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .trim()
}

function normalizeInputPath(root, target) {
  const cleaned = normalizeSource(target)
  if (!cleaned) return ""
  if (/^(?:https?:\/\/|mailto:|#)/i.test(cleaned)) return cleaned
  if (path.isAbsolute(cleaned)) {
    return path.relative(root, cleaned).split(path.sep).join("/").replace(/\/+$/, "")
  }
  return cleaned
}

function splitCamel(word) {
  return word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s_./:-]+/)
    .filter((part) => part.length >= 2)
}

export function tokenizeQuery(query) {
  const raw = String(query || "").normalize("NFKC").trim()
  const units = []
  const phrases = []
  const seenUnit = new Set()

  const addUnit = (text, kind) => {
    if (!text || seenUnit.has(text)) return
    seenUnit.add(text)
    units.push({ text, kind })
  }

  for (const segment of raw.split(/\s+/).filter(Boolean)) {
    for (const match of segment.matchAll(/[A-Za-z0-9][A-Za-z0-9_./:-]*/g)) {
      const token = match[0]
      const lower = token.toLowerCase()
      addUnit(lower, "word")
      for (const sub of splitCamel(token)) {
        if (sub !== lower) addUnit(sub, "subword")
      }
    }
    for (const match of segment.matchAll(/\p{Script=Han}+/gu)) {
      const han = match[0]
      if (han.length <= 2) {
        addUnit(han, "han")
      } else {
        phrases.push(han)
        for (let i = 0; i <= han.length - 2; i += 1) {
          addUnit(han.slice(i, i + 2), "bigram")
        }
      }
    }
  }

  return { raw, units, phrases: dedupe(phrases) }
}

function countOccurrences(haystack, needle, cap = 3) {
  if (!haystack || !needle) return 0
  let count = 0
  let idx = 0
  while (count < cap) {
    const found = haystack.indexOf(needle, idx)
    if (found === -1) break
    count += 1
    idx = found + needle.length
  }
  return count
}

const CONFIDENCE_WEIGHT = { high: 1.25, medium: 1.0, low: 0.75 }
const STATUS_WEIGHT = { active: 1.0, stale: 0.6, draft: 0.5, superseded: 0.35 }

export function scoreEntry(entry, queryInfo) {
  const title = entry.title.normalize("NFKC").toLowerCase()
  const tags = entry.tags.join(" ").normalize("NFKC").toLowerCase()
  const name = entry.name.normalize("NFKC").toLowerCase()
  const sources = entry.sources.join(" ").normalize("NFKC").toLowerCase()
  const typeScope = `${entry.type} ${entry.scope}`.normalize("NFKC").toLowerCase()
  const conclusion = (entry.conclusion || "").normalize("NFKC").toLowerCase()
  const body = entry.body.normalize("NFKC").toLowerCase()

  let rawScore = 0
  let matchedUnits = 0

  for (const unit of queryInfo.units) {
    const t = unit.text
    const factor = unit.kind === "subword" ? 0.6 : 1.0
    let unitScore = 0
    unitScore += countOccurrences(title, t, 2) * 6
    unitScore += countOccurrences(tags, t, 2) * 5
    unitScore += countOccurrences(name, t, 2) * 4
    unitScore += countOccurrences(sources, t, 2) * 3
    unitScore += countOccurrences(typeScope, t, 1) * 2
    unitScore += countOccurrences(conclusion, t, 2) * 2
    unitScore += countOccurrences(body, t, 3) * 1
    if (unitScore > 0) {
      matchedUnits += 1
      rawScore += unitScore * factor
    }
  }

  for (const phrase of queryInfo.phrases) {
    if (title.includes(phrase)) rawScore += 6
    if (tags.includes(phrase)) rawScore += 5
    if (conclusion.includes(phrase)) rawScore += 3
    else if (body.includes(phrase)) rawScore += 2
  }

  if (rawScore === 0) return 0

  const totalPrimary = queryInfo.units.filter((u) => u.kind !== "subword").length || queryInfo.units.length || 1
  const matchedPrimary = queryInfo.units.filter(
    (u) =>
      u.kind !== "subword" &&
      (title.includes(u.text) ||
        tags.includes(u.text) ||
        name.includes(u.text) ||
        sources.includes(u.text) ||
        typeScope.includes(u.text) ||
        body.includes(u.text)),
  ).length
  const coverage = Math.min(1, (matchedPrimary || matchedUnits) / totalPrimary)

  let finalScore = rawScore * (0.55 + 0.45 * coverage)
  finalScore *= CONFIDENCE_WEIGHT[entry.confidence] ?? 0.9
  finalScore *= STATUS_WEIGHT[entry.status] ?? 0.5
  if (entry.pinned && entry.status === "active") finalScore += 4

  return Number(finalScore.toFixed(3))
}

function findBestSnippet(entry, queryInfo) {
  const needles = [...queryInfo.phrases, ...queryInfo.units.map((u) => u.text)]
  for (const raw of entry.body.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("<!--") || trimmed.startsWith("#")) continue
    const lower = trimmed.normalize("NFKC").toLowerCase()
    if (needles.some((needle) => lower.includes(needle))) {
      return trimmed.slice(0, 160)
    }
  }
  return entry.conclusion || ""
}

export function searchEntries(root, query, options = {}) {
  const {
    limit = 10,
    type = "",
    scope = "",
    tag = "",
    file = "",
    status = "",
    includeStale = false,
    all = false,
    includeArchive = false,
  } = options

  const queryInfo = tokenizeQuery(query)
  if (!queryInfo.units.length && !queryInfo.phrases.length) {
    return { total: 0, items: [] }
  }

  const normalizedFile = file ? normalizeInputPath(root, file).toLowerCase() : ""
  const { config } = loadConfig(root)
  if (config.storage === "sqlite") {
    return sqliteSearchEntries(root, queryInfo, {
      limit,
      type: type ? String(type) : "",
      scope: scope ? String(scope) : "",
      tag: tag ? String(tag) : "",
      file: normalizedFile,
      status: status ? String(status) : "",
      includeStale,
      all,
      includeArchive,
    })
  }

  let entries = readEntries(root)
  if (includeArchive) entries = entries.concat(readArchivedEntries(root))

  const normalizedTag = tag ? String(tag).toLowerCase() : ""
  const normalizedType = type ? String(type).toLowerCase() : ""
  const normalizedScope = scope ? String(scope).toLowerCase() : ""
  const normalizedStatus = status ? String(status).toLowerCase() : ""

  const scored = []
  for (const entry of entries) {
    if (!all) {
      if (normalizedStatus) {
        if (entry.status.toLowerCase() !== normalizedStatus) continue
      } else if (includeStale) {
        if (entry.status !== "active" && entry.status !== "stale") continue
      } else {
        if (entry.status !== "active") continue
      }
    }

    if (normalizedType && entry.type.toLowerCase() !== normalizedType) continue
    if (normalizedScope && entry.scope.toLowerCase() !== normalizedScope) continue
    if (normalizedTag && !entry.tags.some((item) => item.toLowerCase() === normalizedTag)) continue
    if (normalizedFile) {
      const hitFile = entry.sources.some((src) => {
        const s = normalizeSource(src).toLowerCase()
        return s === normalizedFile || s.startsWith(`${normalizedFile}/`) || normalizedFile.startsWith(`${s}/`) || s.includes(normalizedFile)
      })
      if (!hitFile) continue
    }

    const score = scoreEntry(entry, queryInfo)
    if (score <= 0) continue

    scored.push({
      entry,
      score,
      line: findBestSnippet(entry, queryInfo),
    })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const left = a.entry.updated || a.entry.created || ""
    const right = b.entry.updated || b.entry.created || ""
    return right.localeCompare(left) || a.entry.name.localeCompare(b.entry.name)
  })

  const cap = Number.isFinite(limit) && limit > 0 ? limit : 10
  return {
    total: scored.length,
    items: scored.slice(0, cap),
  }
}

// ---------- 按文件/目录预取（context） ----------

function commonSegmentDepth(a, b) {
  const segA = a.split("/").filter(Boolean)
  const segB = b.split("/").filter(Boolean)
  let i = 0
  while (i < segA.length && i < segB.length && segA[i] === segB[i]) i += 1
  return i
}

export function contextEntries(root, inputPaths = [], options = {}) {
  const { config } = loadConfig(root)
  const {
    gitDiff = false,
    limit = config.maxRecallItems,
    maxChars = config.maxRecallChars,
    seenIds = [],
  } = options

  const seenSet = new Set(seenIds)
  let targets = inputPaths.map((item) => normalizeInputPath(root, item)).filter(Boolean)
  if (gitDiff) {
    targets = dedupe([...targets, ...getGitChangedFiles(root)])
  }

  const entries =
    config.storage === "sqlite"
      ? sqliteListActiveEntries(root, { seenIds })
      : readEntries(root).filter((entry) => entry.status === "active" && !seenSet.has(entry.id))
  const matched = []

  for (const entry of entries) {
    let score = 0
    const reasons = new Set()
    const normalizedSources = entry.sources
      .map(normalizeSource)
      .filter((s) => s && !/^(?:https?:\/\/|mailto:|#)/i.test(s))

    for (const target of targets) {
      const targetDir = path.posix.dirname(target)
      const targetSegments = target
        .toLowerCase()
        .split(/[/.\\_-]+/)
        .filter((s) => s.length >= 2 && !GENERIC_PATH_SEGMENTS.has(s))

      for (const src of normalizedSources) {
        if (src === target) {
          score = Math.max(score, 10)
          reasons.add(`精确来源 ${src}`)
          continue
        }
        if (src.startsWith(`${target}/`) || target.startsWith(`${src}/`)) {
          score = Math.max(score, 7)
          reasons.add(`目录匹配 ${src}`)
          continue
        }
        const srcDir = path.posix.dirname(src)
        if (targetDir !== "." && srcDir === targetDir) {
          score = Math.max(score, 7)
          reasons.add(`同目录 ${srcDir}`)
          continue
        }
        if (commonSegmentDepth(targetDir === "." ? target : targetDir, srcDir === "." ? src : srcDir) >= 2) {
          score = Math.max(score, 4)
          reasons.add(`同模块 ${srcDir}`)
        }
      }

      const scopeLower = entry.scope.toLowerCase()
      if (scopeLower !== "general" && targetSegments.includes(scopeLower)) {
        score = Math.max(score, 3)
        reasons.add(`scope:${entry.scope}`)
      }
      for (const tag of entry.tags) {
        if (targetSegments.includes(tag.toLowerCase())) {
          score = Math.max(score, 3)
          reasons.add(`tag:#${tag}`)
        }
      }
    }

    if (score > 0) {
      const weighted = Number((score * (CONFIDENCE_WEIGHT[entry.confidence] ?? 1.0) + (entry.pinned ? 3 : 0)).toFixed(3))
      matched.push({ entry, score: weighted, reasons: [...reasons].slice(0, 2) })
    }
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const left = a.entry.updated || a.entry.created || ""
    const right = b.entry.updated || b.entry.created || ""
    return right.localeCompare(left) || a.entry.name.localeCompare(b.entry.name)
  })

  const matchedIds = new Set(matched.map((item) => item.entry.id))
  const pinnedExtras = entries
    .filter((entry) => entry.pinned && !matchedIds.has(entry.id))
    .slice(0, 3)
    .map((entry) => ({ entry, score: 99, reasons: ["pinned 铁律"] }))

  const combined = [...pinnedExtras, ...matched]
  const cap = Number.isFinite(limit) && limit > 0 ? limit : config.maxRecallItems
  const selected = []
  let usedChars = 0
  let truncated = false

  for (const item of combined) {
    if (selected.length >= cap) {
      truncated = combined.length > selected.length
      break
    }
    const blockText = formatContextItemText(root, item)
    if (maxChars > 0 && selected.length > 0 && usedChars + blockText.length > maxChars) {
      truncated = true
      break
    }
    usedChars += blockText.length
    selected.push(item)
  }

  return {
    targets,
    totalMatched: combined.length,
    truncated,
    items: selected,
  }
}

function formatContextItemText(root, item) {
  const { entry, reasons } = item
  const pinMark = entry.pinned ? "[pinned] " : ""
  const lines = [
    `- ${pinMark}[${entry.type}/${entry.confidence}] ${entry.title} (${rel(root, entry.file)})`,
  ]
  if (reasons.length) lines.push(`  命中：${reasons.join("；")}`)
  if (entry.conclusion) lines.push(`  结论：${entry.conclusion}`)
  if (entry.boundary) lines.push(`  边界：${entry.boundary}`)
  return lines.join("\n")
}

// ---------- 相似查重与 Pinned 铁律冲突对齐 ----------

export function findSimilarEntries(entries, { title, tags = [], sources = [] }) {
  const activeEntries = entries.filter((entry) => entry.status === "active")
  const normSources = new Set(sources.map(normalizeSource).filter(Boolean))
  const normTags = new Set(tags.map((t) => t.toLowerCase()))
  const queryInfo = tokenizeQuery(`${title} ${tags.join(" ")}`)
  const hits = []

  for (const entry of activeEntries) {
    const reasons = []
    const sharedSources = entry.sources.map(normalizeSource).filter((s) => s && normSources.has(s))
    if (sharedSources.length) {
      reasons.push(`共享来源 ${sharedSources.slice(0, 2).join(", ")}`)
    }
    const sharedTags = entry.tags.filter((t) => normTags.has(t.toLowerCase()))
    if (sharedTags.length >= 2) {
      reasons.push(`重合标签 ${sharedTags.map((t) => `#${t}`).join(" ")}`)
    }
    const simScore = queryInfo.units.length ? scoreEntry(entry, queryInfo) : 0
    if (simScore >= 12) {
      reasons.push("标题/主题高度相似")
    }
    if (reasons.length) {
      hits.push({ entry, score: simScore + sharedSources.length * 10 + sharedTags.length * 4, reasons })
    }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, 3)
}

export function findPinnedConflicts(entries, candidate) {
  const pinnedList = entries.filter(
    (entry) => entry.pinned && entry.status === "active" && entry.id !== candidate.id,
  )
  if (!pinnedList.length) return []

  const candSources = new Set(
    (candidate.sources || [])
      .map(normalizeSource)
      .filter((s) => s && !/^(?:https?:\/\/|mailto:|#)/i.test(s)),
  )
  const candTags = new Set((candidate.tags || []).map((t) => t.toLowerCase()))
  const candScope = String(candidate.scope || "general").toLowerCase()
  const conflicts = []

  for (const pin of pinnedList) {
    const reasons = []
    const sharedSources = pin.sources.map(normalizeSource).filter((s) => s && candSources.has(s))
    if (sharedSources.length) reasons.push(`共享来源 ${sharedSources.slice(0, 2).join(", ")}`)
    const sharedTags = pin.tags.filter((t) => candTags.has(t.toLowerCase()))
    if (candScope !== "general" && pin.scope.toLowerCase() === candScope && sharedTags.length >= 2) {
      reasons.push(`同范围(${pin.scope})且重合标签 ${sharedTags.map((t) => `#${t}`).join(" ")}`)
    }
    if (reasons.length) conflicts.push({ pin, reasons })
  }

  return conflicts
}

function resolveInitialStatus(args, config, type) {
  if (args.draft && args.active) die("--draft 与 --active 不能同时指定")
  if (args.draft) return "draft"
  if (args.active) return "active"
  if (config.writeMode === "draft") return "draft"
  if (config.writeMode === "by-type") {
    return BY_TYPE_DRAFT_TYPES.has(type) ? "draft" : "active"
  }
  return "active"
}

// ---------- 命令实现 ----------

function readBodyInput(args) {
  const hasBody = args.body !== undefined
  const hasBodyFile = args["body-file"] !== undefined
  if (hasBody && hasBodyFile) {
    die("不能同时指定 --body 和 --body-file")
  }
  if (hasBody) {
    if (args.body === true) die("--body 缺少正文文本")
    return String(args.body).replace(/\r\n/g, "\n")
  }
  if (hasBodyFile) {
    if (args["body-file"] === true) die("--body-file 缺少文件路径或 -（标准输入）")
    const target = String(args["body-file"]).trim()
    if (!target) die("--body-file 不能为空")
    if (target === "-") {
      return fs.readFileSync(0, "utf8").replace(/\r\n/g, "\n")
    }
    const resolved = path.resolve(target)
    if (!fs.existsSync(resolved)) die(`找不到 --body-file 指定的文件：${target}`)
    return fs.readFileSync(resolved, "utf8").replace(/\r\n/g, "\n")
  }
  return null
}

function normalizeBodyWithHeading(bodyText, title) {
  const clean = String(bodyText || "").replace(/\r\n/g, "\n").trim()
  if (!clean) return ""
  if (firstHeading(clean)) return `${clean}\n`
  return `# ${title}\n\n${clean}\n`
}

export function getEntryById(root, rawId) {
  if (isSqliteStorage(root)) {
    return sqliteGetEntry(root, rawId, { includeArchived: true })
  }
  const active = findEntryById(readMarkdownEntries(root), rawId)
  if (active) return active
  return findEntryById(readMarkdownArchivedEntries(root), rawId)
}

function cmdNew(root, args) {
  const { config } = loadConfig(root)
  const rawTitle = args.title
  if (!rawTitle || rawTitle === true) die("缺少 --title，例如：--title \"Redis 缓存必须主动失效\"")
  let title = String(rawTitle).replace(/\s+/g, " ").trim()
  if (!title) die("--title 不能为空")
  if (title.length > 120) warn("标题超过 120 字，建议压缩成一句话结论")

  const type = String(args.type ?? "")
  if (!TYPES.has(type)) die(`--type 必须是以下之一：${[...TYPES].join(" | ")}`)

  const scope = String(args.scope ?? "general")
  const confidence = String(args.confidence ?? "medium")
  if (!CONFIDENCES.has(confidence)) die(`--confidence 必须是：${[...CONFIDENCES].join(" | ")}`)

  const status = resolveInitialStatus(args, config, type)
  const pinned = Boolean(args.pinned)
  if (pinned && status !== "active") {
    die("只有 active 记忆才能标记 --pinned；请先转正后再运行 pin")
  }

  let tags = dedupe(splitList(args.tags))
  if (tags.length > 8) warn("标签超过 8 个，建议只保留 2–6 个检索词")
  let sources = dedupe(splitList(args.sources))

  let rawBody = readBodyInput(args)
  if (rawBody !== null && !rawBody.trim()) {
    die("--body / --body-file 内容不能为空")
  }

  const inputPayload = [title, scope, ...tags, ...sources, ...(rawBody !== null ? [rawBody] : [])].join("\n")
  const secretHits = scanSecrets(inputPayload)
  if (secretHits.length) {
    if (args.redact) {
      title = redactSecrets(title)
      tags = tags.map(redactSecrets)
      sources = sources.map(redactSecrets)
      if (rawBody !== null) rawBody = redactSecrets(rawBody)
      warn(`输入中包含疑似敏感信息（${secretHits.join("、")}），已自动脱敏为 {env:REDACTED}`)
    } else {
      die(`输入疑似包含敏感信息（${secretHits.join("、")}），已拒绝落盘；请移除密钥或传 --redact 自动脱敏`)
    }
  }

  const existing = readEntries(root)
  const similar = findSimilarEntries(existing, { title, tags, sources })
  if (similar.length) {
    warn("发现可能重复或相关的已有记忆（建议优先更新旧文件或使用 supersede）：")
    for (const hit of similar) {
      console.warn(`  - ${hit.entry.id} | ${hit.entry.title}（${hit.reasons.join("；")}）`)
    }
    if (args["strict-dedupe"]) {
      die("已启用 --strict-dedupe：存在疑似重复记忆，中止新建")
    }
  }

  const pinConflicts = findPinnedConflicts(existing, { id: "", scope, tags, sources })
  if (pinConflicts.length) {
    warn("注意：新记忆与以下核心铁律（Pinned）存在范围/来源重叠，请核对是否冲突：")
    for (const c of pinConflicts) {
      console.warn(`  - [pinned] ${c.pin.id} | ${c.pin.title}（${c.reasons.join("；")}）`)
    }
  }

  const date = today()
  const slug = slugify(title) || "memory"
  const dir = memoryDir(root)
  fs.mkdirSync(dir, { recursive: true })

  const verifiedCommit = status === "active" ? getGitHeadShort(root) : ""
  const isSqlite = config.storage === "sqlite"
  const finalBody =
    rawBody !== null ? normalizeBodyWithHeading(rawBody, title) : buildBodySkeleton({ title: String(title), status, date })
  let id = `${date}-${slug}`
  let suffix = 2

  if (isSqlite) {
    while (sqliteGetEntry(root, id, { includeArchived: true })) {
      id = `${date}-${slug}-${suffix}`
      suffix += 1
    }
    sqliteUpsertEntry(
      root,
      prepareSqliteEntry({
        id,
        title: String(title),
        type,
        status,
        scope,
        tags,
        sources,
        created: date,
        updated: date,
        confidence,
        pinned,
        verified_commit: verifiedCommit,
        body: finalBody,
        archived: false,
        archive_month: "",
      }),
    )
    ok(`已创建（${status}，sqlite -> ${rel(root, sqliteDbPath(root))}）：${id}`)
  } else {
    let name = `${id}.md`
    while (fs.existsSync(path.join(dir, name))) {
      name = `${date}-${slug}-${suffix}.md`
      suffix += 1
    }
    id = name.replace(/\.md$/, "")
    const content = buildTemplate({
      id,
      title: String(title),
      type,
      status,
      scope,
      tags,
      sources,
      confidence,
      pinned,
      verifiedCommit,
      date,
      body: finalBody,
    })
    const file = path.join(dir, name)
    fs.writeFileSync(file, content, { encoding: "utf8", flag: "wx" })
    ok(`已创建（${status}）：${rel(root, file)}`)
    rebuildIndex(root)
  }
  if (status === "draft") {
    console.log(`下一步：${rawBody !== null ? "" : "填写正文后"}运行 approve ${id} 审批转正（草稿不会参与默认检索）。`)
  } else if (rawBody !== null) {
    console.log(`下一步：运行 check 验证记忆格式。`)
  } else {
    console.log(
      isSqlite
        ? `下一步：运行 edit ${id} --body "..." 完善正文，然后运行 check。`
        : `下一步：按 references/writing-guide.md 填写正文，然后运行 check。`,
    )
  }
}

function cmdGet(root, args) {
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：get <id> [--json]")
  const entry = getEntryById(root, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          id: entry.id,
          title: entry.title,
          type: entry.type,
          status: entry.status,
          scope: entry.scope,
          tags: entry.tags,
          sources: entry.sources,
          created: entry.created,
          updated: entry.updated,
          confidence: entry.confidence,
          pinned: entry.pinned,
          superseded_by: entry.superseded_by || "",
          verified_commit: entry.verified_commit || "",
          archived: Boolean(entry.archived),
          archive_month: entry.archive_month || "",
          file: rel(root, entry.file),
          conclusion: entry.conclusion,
          boundary: entry.boundary,
          body: entry.body,
        },
        null,
        2,
      ),
    )
    return
  }

  const metaLines = [
    `id: ${entry.id}`,
    `title: ${entry.title}`,
    `type: ${entry.type} · status: ${entry.status}${entry.archived ? ` (archived:${entry.archive_month || "yes"})` : ""}${entry.pinned ? " · [pinned]" : ""}`,
    `scope: ${entry.scope} · confidence: ${entry.confidence} · updated: ${entry.updated || "—"}`,
  ]
  if (entry.tags.length) metaLines.push(`tags: ${entry.tags.join(", ")}`)
  if (entry.sources.length) metaLines.push(`sources: ${entry.sources.join(", ")}`)
  if (entry.superseded_by) metaLines.push(`superseded_by: ${entry.superseded_by}`)
  if (entry.verified_commit) metaLines.push(`verified_commit: ${entry.verified_commit}`)
  metaLines.push(`storage: ${rel(root, entry.file)}`)

  console.log(`${metaLines.join("\n")}\n\n${entry.body.trimEnd()}`)
}

function cmdEdit(root, args) {
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：edit <id> --body \"...\" 或 --append-log \"补充说明\"")

  const entries = readEntries(root)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  const hasTitle = args.title !== undefined
  const hasScope = args.scope !== undefined
  const hasTags = args.tags !== undefined
  const hasSources = args.sources !== undefined
  const hasConfidence = args.confidence !== undefined
  const hasLog = args["append-log"] !== undefined
  const rawBody = readBodyInput(args)
  const hasBody = rawBody !== null

  if (!hasTitle && !hasScope && !hasTags && !hasSources && !hasConfidence && !hasBody && !hasLog) {
    die("请至少指定一项修改字段：--title / --body / --body-file / --scope / --tags / --sources / --confidence / --append-log")
  }

  let nextTitle = entry.title
  if (hasTitle) {
    if (args.title === true) die("--title 不能为空")
    nextTitle = String(args.title).replace(/\s+/g, " ").trim()
    if (!nextTitle) die("--title 不能为空")
  }

  let nextScope = entry.scope
  if (hasScope) {
    if (args.scope === true) die("--scope 不能为空")
    nextScope = String(args.scope).trim() || "general"
  }

  let nextTags = [...entry.tags]
  if (hasTags) {
    if (args.tags === true) die("--tags 需要提供逗号分隔的标签")
    nextTags = dedupe(splitList(args.tags))
    if (!nextTags.length) die("--tags 至少需要 1 个标签")
    if (nextTags.length > 8) warn("标签超过 8 个，建议只保留 2–6 个检索词")
  }

  let nextSources = [...entry.sources]
  if (hasSources) {
    nextSources = args.sources === true ? [] : dedupe(splitList(args.sources))
  }

  let nextConfidence = entry.confidence
  if (hasConfidence) {
    nextConfidence = String(args.confidence)
    if (!CONFIDENCES.has(nextConfidence)) die(`--confidence 必须是：${[...CONFIDENCES].join(" | ")}`)
  }

  let nextBody = entry.body
  if (hasBody) {
    if (!rawBody.trim()) die("--body / --body-file 内容不能为空")
    nextBody = normalizeBodyWithHeading(rawBody, nextTitle)
  } else if (hasTitle && firstHeading(nextBody) === entry.title) {
    nextBody = nextBody.replace(/^#\s+.+$/m, `# ${nextTitle}`)
  }

  let logText = ""
  if (hasLog) {
    if (args["append-log"] === true || !String(args["append-log"]).trim()) {
      die("--append-log 不能为空")
    }
    logText = String(args["append-log"]).trim()
  }

  const payloadToScan = [nextTitle, nextScope, ...nextTags, ...nextSources, nextBody, logText].join("\n")
  const secretHits = scanSecrets(payloadToScan)
  if (secretHits.length) {
    if (args.redact) {
      nextTitle = redactSecrets(nextTitle)
      nextScope = redactSecrets(nextScope)
      nextTags = nextTags.map(redactSecrets)
      nextSources = nextSources.map(redactSecrets)
      nextBody = redactSecrets(nextBody)
      if (logText) logText = redactSecrets(logText)
      warn(`输入中包含疑似敏感信息（${secretHits.join("、")}），已自动脱敏为 {env:REDACTED}`)
    } else {
      die(`输入疑似包含敏感信息（${secretHits.join("、")}），已拒绝落盘；请移除密钥或传 --redact 自动脱敏`)
    }
  }

  const date = today()
  if (logText) {
    nextBody = appendChangeLog(nextBody, `${date}: ${logText}`)
  }

  if (isSqliteStorage(root)) {
    sqliteUpsertEntry(
      root,
      prepareSqliteEntry({
        ...entry,
        title: nextTitle,
        scope: nextScope,
        tags: nextTags,
        sources: nextSources,
        confidence: nextConfidence,
        updated: date,
        body: nextBody,
      }),
    )
    ok(`已更新（sqlite -> ${rel(root, sqliteDbPath(root))}）：${entry.id}`)
    return
  }

  const fmPatch = { updated: date }
  if (hasTitle) fmPatch.title = nextTitle
  if (hasScope) fmPatch.scope = nextScope
  if (hasTags) fmPatch.tags = nextTags
  if (hasSources) fmPatch.sources = nextSources
  if (hasConfidence) fmPatch.confidence = nextConfidence

  const updatedFmText = updateFrontmatter(entry.text, fmPatch)
  const fmMatch = updatedFmText.match(/^---\r?\n[\s\S]*?\r?\n---/)
  const cleanNextBody = String(nextBody || "").replace(/^\r?\n+/, "").replace(/\r?\n*$/, "")
  const rendered = fmMatch
    ? `${fmMatch[0]}\n\n${cleanNextBody}\n`
    : renderMarkdownEntry({
        id: entry.id,
        title: nextTitle,
        type: entry.type,
        status: entry.status,
        scope: nextScope,
        tags: nextTags,
        sources: nextSources,
        created: entry.created || date,
        updated: date,
        confidence: nextConfidence,
        superseded_by: entry.superseded_by,
        pinned: entry.pinned,
        verified_commit: entry.verified_commit,
        body: nextBody,
      })
  writeAtomic(entry.file, rendered)
  ok(`已更新：${rel(root, entry.file)}`)
  rebuildIndex(root)
}

function cmdIndex(root) {
  rebuildIndex(root)
}

function cmdDrafts(root, args) {
  const drafts = sortEntriesDesc(readEntries(root).filter((entry) => entry.status === "draft"))
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          total: drafts.length,
          items: drafts.map((entry) => ({
            id: entry.id,
            title: entry.title,
            type: entry.type,
            scope: entry.scope,
            confidence: entry.confidence,
            created: entry.created,
            sources: entry.sources,
            conclusion: entry.conclusion,
            file: rel(root, entry.file),
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  if (!drafts.length) {
    ok("当前没有待审草稿（draft）。")
    return
  }

  console.log(`待审草稿共 ${drafts.length} 条：`)
  drafts.forEach((entry, idx) => {
    console.log(`\n${idx + 1}. [${entry.type}/${entry.confidence}] ${entry.title}`)
    console.log(`   id: ${entry.id} · created ${entry.created || "—"} · ${rel(root, entry.file)}`)
    if (entry.conclusion) console.log(`   结论：${entry.conclusion}`)
    if (entry.sources.length) console.log(`   来源：${entry.sources.join(", ")}`)
  })
}

function cmdApprove(root, args) {
  const targetId = args._[0]
  if (!targetId) die("缺少草稿 ID，例如：approve <id> [--note \"核对无误\"]")
  const entries = readEntries(root)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)
  if (entry.status !== "draft") die(`记忆 ${entry.id} 当前状态为 ${entry.status}，不是 draft`)

  // 单条准入检查
  const singleErrors = []
  const need = ["id", "title", "type", "scope", "tags", "created", "updated", "confidence"]
  for (const field of need) {
    const value = entry.data[field]
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) {
      singleErrors.push(`缺少 ${field}`)
    }
  }
  if (!TYPES.has(entry.type)) singleErrors.push(`type "${entry.type}" 不合法`)
  if (!CONFIDENCES.has(entry.confidence)) singleErrors.push(`confidence "${entry.confidence}" 不合法`)
  if (!entry.body.trim()) singleErrors.push("正文为空")
  const secrets = scanSecrets(entry.text)
  if (secrets.length) singleErrors.push(`疑似包含敏感信息（${secrets.join("、")}）`)
  if (singleErrors.length) {
    die(`审批被拒（${entry.id} 未通过准入校验）：${singleErrors.join("；")}`)
  }

  const pinConflicts = findPinnedConflicts(entries, entry)
  if (pinConflicts.length) {
    warn("提示：该记忆与以下核心铁律（Pinned）存在重叠，请确认无冲突：")
    for (const c of pinConflicts) {
      console.warn(`  - [pinned] ${c.pin.id} | ${c.pin.title}（${c.reasons.join("；")}）`)
    }
  }

  const date = today()
  const noteText = args.note && args.note !== true ? String(args.note).trim() : ""
  const commit = getGitHeadShort(root)
  const logLine = `${date}: 审批通过，转正为 active${noteText ? `（${noteText}）` : ""}`

  if (isSqliteStorage(root)) {
    sqliteUpsertEntry(
      root,
      prepareSqliteEntry({
        ...entry,
        status: "active",
        updated: date,
        verified_commit: commit || entry.verified_commit,
        body: appendChangeLog(entry.body, logLine),
      }),
    )
    ok(`已转正为 active：${entry.id}`)
    return
  }

  const patch = {
    status: "active",
    updated: date,
  }
  if (commit) patch.verified_commit = commit

  let next = updateFrontmatter(entry.text, patch)
  next = appendChangeLog(next, logLine)
  writeAtomic(entry.file, next)

  ok(`已转正为 active：${entry.id}`)
  rebuildIndex(root)
}

function cmdReject(root, args) {
  const targetId = args._[0]
  if (!targetId) die("缺少草稿 ID，例如：reject <id> --reason \"范围过宽\"")
  const entries = readEntries(root)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)
  if (entry.status !== "draft") die(`reject 仅用于 draft 草稿；${entry.id} 当前状态为 ${entry.status}`)

  if (args.delete) {
    if (isSqliteStorage(root)) {
      sqliteDeleteEntry(root, entry.id)
      ok(`已删除草稿：${entry.id}`)
      return
    }
    fs.unlinkSync(entry.file)
    ok(`已删除草稿：${entry.id}`)
    rebuildIndex(root)
    return
  }

  const date = today()
  const reason = args.reason && args.reason !== true ? String(args.reason).trim() : ""
  const logLine = `${date}: 审批拒绝并归档${reason ? `（${reason}）` : ""}`

  if (isSqliteStorage(root)) {
    sqliteUpsertEntry(
      root,
      prepareSqliteEntry({
        ...entry,
        updated: date,
        body: appendChangeLog(entry.body, logLine),
        archived: true,
        archive_month: "rejected",
      }),
    )
    ok(`已拒绝并归档（sqlite -> ${rel(root, sqliteDbPath(root))}）：${entry.id}`)
    return
  }

  const next = appendChangeLog(updateFrontmatter(entry.text, { updated: date }), logLine)
  const rejectDir = path.join(memoryDir(root), ARCHIVE_DIR, "rejected")
  fs.mkdirSync(rejectDir, { recursive: true })
  let dest = path.join(rejectDir, entry.name)
  let suffix = 2
  while (fs.existsSync(dest)) {
    dest = path.join(rejectDir, `${entry.base}-${suffix}.md`)
    suffix += 1
  }
  writeAtomic(dest, next)
  fs.unlinkSync(entry.file)

  ok(`已拒绝并归档至：${rel(root, dest)}`)
  rebuildIndex(root)
}

function cmdPin(root, args, enable) {
  const targetId = args._[0]
  if (!targetId) die(`缺少记忆 ID，例如：${enable ? "pin" : "unpin"} <id>`)
  const entries = readEntries(root)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  if (enable) {
    if (entry.status !== "active") die(`只有 active 记忆才能置顶；${entry.id} 当前状态为 ${entry.status}`)
    if (entry.pinned) {
      ok(`${entry.id} 已是核心铁律（pinned）`)
      return
    }
    const date = today()
    const logLine = `${date}: 标记为核心铁律（pinned）`
    if (isSqliteStorage(root)) {
      sqliteUpsertEntry(
        root,
        prepareSqliteEntry({
          ...entry,
          pinned: true,
          updated: date,
          body: appendChangeLog(entry.body, logLine),
        }),
      )
    } else {
      let next = updateFrontmatter(entry.text, { pinned: true, updated: date })
      next = appendChangeLog(next, logLine)
      writeAtomic(entry.file, next)
    }

    const pinnedCount = entries.filter((e) => e.pinned && e.status === "active").length + 1
    if (pinnedCount > MAX_RECOMMENDED_PINNED) {
      warn(`当前核心铁律已达 ${pinnedCount} 条（建议不超过 ${MAX_RECOMMENDED_PINNED} 条），请定期精简`)
    }
    ok(`已置顶为核心铁律：${entry.id}`)
    if (!isSqliteStorage(root)) rebuildIndex(root)
  } else {
    if (!entry.pinned) {
      ok(`${entry.id} 未置顶，无需取消`)
      return
    }
    const date = today()
    const logLine = `${date}: 取消核心铁律（unpin）`
    if (isSqliteStorage(root)) {
      sqliteUpsertEntry(
        root,
        prepareSqliteEntry({
          ...entry,
          pinned: false,
          updated: date,
          body: appendChangeLog(entry.body, logLine),
        }),
      )
    } else {
      let next = updateFrontmatter(entry.text, { pinned: null, updated: date })
      next = appendChangeLog(next, logLine)
      writeAtomic(entry.file, next)
    }
    ok(`已取消核心铁律：${entry.id}`)
    if (!isSqliteStorage(root)) rebuildIndex(root)
  }
}

function cmdSupersede(root, args) {
  const oldId = args._[0]
  const byId = args.by
  if (!oldId) die("缺少旧记忆 ID，例如：supersede <old-id> --by <new-id>")
  if (!byId || byId === true) die("缺少 --by <新记忆 id>")

  const entries = readEntries(root)
  const oldEntry = findEntryById(entries, oldId)
  if (!oldEntry) die(`未找到旧记忆：${oldId}`)
  const newEntry = findEntryById(entries, byId)
  if (!newEntry) die(`未找到替代记忆：${byId}`)
  if (oldEntry.id === newEntry.id) die("不能用记忆自身替代自己")

  const byMap = new Map(entries.map((e) => [e.id, e.superseded_by]))
  byMap.set(oldEntry.id, newEntry.id)
  const visited = new Set([oldEntry.id])
  let cursor = newEntry.id
  while (cursor) {
    if (visited.has(cursor)) die(`检测到循环替代：${oldEntry.id} <-> ${newEntry.id}`)
    visited.add(cursor)
    cursor = byMap.get(cursor) || ""
  }

  const date = today()
  const reason = args.reason && args.reason !== true ? String(args.reason).trim() : ""
  const oldNote = `${date}: 标记为 superseded，由 ${newEntry.id} 替代${reason ? `（${reason}）` : ""}`
  const newNote = `${date}: 替代旧记忆 ${oldEntry.id}${reason ? `（${reason}）` : ""}`

  if (isSqliteStorage(root)) {
    sqliteUpsertMany(root, [
      prepareSqliteEntry({
        ...oldEntry,
        status: "superseded",
        superseded_by: newEntry.id,
        pinned: false,
        updated: date,
        body: appendChangeLog(oldEntry.body, oldNote),
      }),
      prepareSqliteEntry({
        ...newEntry,
        updated: date,
        body: appendChangeLog(newEntry.body, newNote),
      }),
    ])
    ok(`已将 ${oldEntry.id} 标记为 superseded，指向 ${newEntry.id}`)
    return
  }

  let updatedOld = updateFrontmatter(oldEntry.text, {
    status: "superseded",
    superseded_by: newEntry.id,
    pinned: oldEntry.pinned ? null : undefined,
    updated: date,
  })
  updatedOld = appendChangeLog(updatedOld, oldNote)
  writeAtomic(oldEntry.file, updatedOld)

  let updatedNew = updateFrontmatter(newEntry.text, { updated: date })
  updatedNew = appendChangeLog(updatedNew, newNote)
  writeAtomic(newEntry.file, updatedNew)

  ok(`已将 ${oldEntry.id} 标记为 superseded，指向 ${newEntry.id}`)
  rebuildIndex(root)
}

function cmdStale(root, args) {
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：stale <id> --reason \"源码已重构\"")
  const entries = readEntries(root)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  const date = today()
  const reason = args.reason && args.reason !== true ? String(args.reason).trim() : ""
  const note = `${date}: 标记为 stale${reason ? `（${reason}）` : ""}`

  if (isSqliteStorage(root)) {
    sqliteUpsertEntry(
      root,
      prepareSqliteEntry({
        ...entry,
        status: "stale",
        pinned: false,
        updated: date,
        body: appendChangeLog(entry.body, note),
      }),
    )
    ok(`已将 ${entry.id} 标记为 stale`)
    return
  }

  let next = updateFrontmatter(entry.text, {
    status: "stale",
    pinned: entry.pinned ? null : undefined,
    updated: date,
  })
  next = appendChangeLog(next, note)
  writeAtomic(entry.file, next)

  ok(`已将 ${entry.id} 标记为 stale`)
  rebuildIndex(root)
}

function cmdTouch(root, args) {
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：touch <id> [--note \"复核有效\"]")
  const entries = readEntries(root)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  const date = today()
  const noteText = args.note && args.note !== true ? String(args.note).trim() : "复核仍有效"
  const commit = getGitHeadShort(root)
  const logLine = `${date}: ${noteText}${args.activate ? "（恢复为 active）" : ""}`

  if (isSqliteStorage(root)) {
    sqliteUpsertEntry(
      root,
      prepareSqliteEntry({
        ...entry,
        updated: date,
        verified_commit: commit || entry.verified_commit,
        status: args.activate && entry.status === "stale" ? "active" : entry.status,
        body: appendChangeLog(entry.body, logLine),
      }),
    )
    ok(`已刷新 ${entry.id} 的复核日期（${date}${commit ? ` · commit ${commit}` : ""}）`)
    return
  }

  const patch = { updated: date }
  if (commit) patch.verified_commit = commit
  if (args.activate && entry.status === "stale") {
    patch.status = "active"
  }

  let next = updateFrontmatter(entry.text, patch)
  next = appendChangeLog(next, logLine)
  writeAtomic(entry.file, next)

  ok(`已刷新 ${entry.id} 的复核日期（${date}${commit ? ` · commit ${commit}` : ""}）`)
  rebuildIndex(root)
}

export function checkMemory(root, options = {}) {
  const { noGit = false, nodeVersion = process.versions.node } = options
  const dir = memoryDir(root)
  const errors = []
  const warnings = []

  if (!fs.existsSync(dir)) {
    return { entries: [], errors, warnings, empty: true, driftedCount: 0 }
  }

  const cfgResult = loadConfig(root)
  const config = cfgResult.config
  if (cfgResult.errors.length) errors.push(...cfgResult.errors)

  if (config.storage === "sqlite" && !supportsSqlite(nodeVersion)) {
    try {
      assertSqliteSupported(nodeVersion)
    } catch (err) {
      errors.push(err.message)
    }
    return { entries: [], errors, warnings, empty: false, driftedCount: 0, storage: config.storage }
  }

  const entries = readEntries(root)
  const archivedIds = new Set(readArchivedEntries(root).map((entry) => entry.id))
  const ids = new Map()

  for (const entry of entries) {
    if (ids.has(entry.id)) {
      errors.push(`${entry.name}：id "${entry.id}" 与 ${ids.get(entry.id)} 重复`)
    } else {
      ids.set(entry.id, entry.name)
    }
  }

  const byMap = new Map(entries.map((e) => [e.id, e.superseded_by]))
  const activePinned = entries.filter((e) => e.pinned && e.status === "active")
  if (activePinned.length > MAX_RECOMMENDED_PINNED) {
    warnings.push(`核心铁律（pinned）共 ${activePinned.length} 条，建议精简到 ${MAX_RECOMMENDED_PINNED} 条以内`)
  }

  let driftedCount = 0

  for (const entry of entries) {
    const need = ["id", "title", "type", "status", "scope", "tags", "created", "updated", "confidence"]
    for (const field of need) {
      const value = entry.data[field]
      const missing =
        value === undefined ||
        value === null ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      if (missing) errors.push(`${entry.name}：缺少 ${field}`)
    }

    if (entry.id !== entry.base) {
      errors.push(`${entry.name}：frontmatter id "${entry.id}" 与文件名不一致`)
    }
    if (entry.type !== "unknown" && !TYPES.has(entry.type)) {
      errors.push(`${entry.name}：type "${entry.type}" 不合法`)
    }
    if (entry.status !== "unknown" && !STATUSES.has(entry.status)) {
      errors.push(`${entry.name}：status "${entry.status}" 不合法`)
    }
    if (entry.confidence !== "unknown" && !CONFIDENCES.has(entry.confidence)) {
      errors.push(`${entry.name}：confidence "${entry.confidence}" 不合法`)
    }
    if (entry.data.pinned !== undefined && typeof entry.data.pinned !== "boolean") {
      errors.push(`${entry.name}：pinned 必须是布尔值（true/false）`)
    }
    if (entry.pinned && entry.status !== "active") {
      warnings.push(`${entry.name}：非 active 状态不建议保留 pinned，请运行 unpin`)
    }
    for (const field of ["created", "updated"]) {
      const value = String(entry.data[field] ?? "")
      if (value && !isValidDate(value)) errors.push(`${entry.name}：${field} 不是合法日期（YYYY-MM-DD）`)
    }
    if (isValidDate(entry.created) && isValidDate(entry.updated) && entry.updated < entry.created) {
      errors.push(`${entry.name}：updated 早于 created`)
    }
    if (isValidDate(entry.created) && entry.created > today()) {
      warnings.push(`${entry.name}：created 是未来日期（${entry.created}）`)
    }
    if (entry.data.tags !== undefined && !Array.isArray(entry.data.tags)) {
      errors.push(`${entry.name}：tags 必须是数组，例如 ["auth", "cache"]`)
    }
    if (entry.data.sources !== undefined && !Array.isArray(entry.data.sources)) {
      warnings.push(`${entry.name}：sources 建议用数组`)
    }

    if (entry.status === "superseded") {
      if (!entry.superseded_by) {
        errors.push(`${entry.name}：status 为 superseded 时必须指定 superseded_by`)
      } else if (entry.superseded_by === entry.id) {
        errors.push(`${entry.name}：superseded_by 不能指向自身`)
      } else if (!ids.has(entry.superseded_by) && !archivedIds.has(entry.superseded_by)) {
        errors.push(`${entry.name}：superseded_by 指向不存在的记忆 "${entry.superseded_by}"`)
      } else {
        const visited = new Set([entry.id])
        let cursor = entry.superseded_by
        while (cursor) {
          if (visited.has(cursor)) {
            errors.push(`${entry.name}：superseded_by 存在循环引用（${cursor}）`)
            break
          }
          visited.add(cursor)
          cursor = byMap.get(cursor) || ""
        }
      }
    }

    if (entry.status === "draft") {
      warnings.push(`${entry.name}：仍处于 draft 待审状态，请运行 approve 或 reject 处理`)
    }

    if (!entry.pinned && (entry.status === "active" || entry.status === "draft")) {
      const pinConflicts = findPinnedConflicts(entries, entry)
      for (const c of pinConflicts) {
        warnings.push(`${entry.name}：与核心铁律 ${c.pin.id} 存在重叠（${c.reasons.join("；")}），请核对是否冲突`)
      }
    }

    if (!firstHeading(entry.body)) {
      warnings.push(`${entry.name}：正文缺少一级标题`)
    } else if (firstHeading(entry.body) !== entry.title) {
      warnings.push(`${entry.name}：一级标题与 frontmatter title 不一致`)
    }
    if (!entry.body.trim()) errors.push(`${entry.name}：正文为空`)
    if (entry.body.split(/\r?\n/).length > 200) {
      warnings.push(`${entry.name}：正文超过 200 行，考虑拆分或精简`)
    }

    const secrets = scanSecrets(entry.text)
    if (secrets.length) errors.push(`${entry.name}：疑似包含敏感信息（${secrets.join("、")}）`)

    for (const rawSource of entry.sources) {
      const source = normalizeSource(rawSource)
      if (!source) continue
      if (/^(?:https?:\/\/|mailto:|#)/i.test(source)) continue
      if (/[*?[\]{}]/.test(source)) continue
      const target = path.isAbsolute(source) ? source : path.resolve(root, source)
      if (!fs.existsSync(target)) {
        warnings.push(`${entry.name}：来源不存在或已移动 -> ${source}`)
      }
    }

    if (entry.status === "active" && entry.updated && isValidDate(entry.updated)) {
      const age = daysSince(entry.updated)
      if (age !== null && age > config.staleDays) {
        warnings.push(`${entry.name}：已 ${age} 天未更新，考虑复核或标为 stale`)
      }
    }

    if (!noGit && entry.status === "active" && entry.verified_commit) {
      const drift = checkSourceDrift(root, entry, config)
      if (drift.drifted) {
        driftedCount += 1
        warnings.push(
          `${entry.name}：关联源码自 ${entry.verified_commit} 后已变动 ${drift.commits} 次 / ${drift.lines} 行，建议复核后运行 touch`,
        )
      }
    }
  }

  if (config.storage === "sqlite") {
    for (const mdEntry of readMarkdownEntries(root)) {
      const inDb =
        ids.has(mdEntry.id) ||
        archivedIds.has(mdEntry.id) ||
        ids.has(mdEntry.base) ||
        archivedIds.has(mdEntry.base)
      if (!inDb) {
        errors.push(
          `SQLite 模式下发现未入库的 .md 文件：${rel(root, mdEntry.file)}（若为误手写请改用 uni-memory new --body 写入 ${rel(root, sqliteDbPath(root))} 后删除；若为迁移废弃备份请直接删除或运行 uni-memory clean）`,
        )
      }
    }
  } else {
    const file = indexPath(root)
    if (!fs.existsSync(file)) {
      if (entries.length > 0) {
        errors.push("INDEX.md 不存在，请运行 index")
      }
    } else {
      const indexText = fs.readFileSync(file, "utf8")
      if (indexText.trimEnd() !== buildIndex(entries, root, config).trimEnd()) {
        errors.push("INDEX.md 内容与记忆文件不一致，请运行 index")
      }
    }

    const historyEntries = entries.filter((e) => e.status === "stale" || e.status === "superseded")
    const hFile = historyPath(root)
    if (historyEntries.length > 0) {
      if (!fs.existsSync(hFile)) {
        errors.push("HISTORY.md 不存在，请运行 index")
      } else if (fs.readFileSync(hFile, "utf8").trimEnd() !== buildHistory(entries, root).trimEnd()) {
        errors.push("HISTORY.md 内容与历史记忆不一致，请运行 index")
      }
    } else if (fs.existsSync(hFile)) {
      errors.push("存在多余的 HISTORY.md（当前无历史记忆），请运行 index 清理")
    }
  }

  return { entries, errors, warnings, empty: false, driftedCount, storage: config.storage }
}

function getGitStagedFiles(root) {
  try {
    const out = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    return dedupe(out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
  } catch {
    return []
  }
}

function cmdCheck(root, args) {
  const sqliteMode = isSqliteStorage(root)
  if (args.staged && !sqliteMode) {
    const staged = getGitStagedFiles(root)
    const touchedMemory = staged.filter((item) => item.startsWith("docs/memory/"))
    if (!touchedMemory.length) {
      ok("暂存区未改动 docs/memory/，跳过检查")
      return
    }
  }

  const result = checkMemory(root, { noGit: Boolean(args["no-git"] || args.staged) })
  if (result.empty) {
    ok("docs/memory 不存在，暂无记忆可检查")
    return
  }
  if (!sqliteMode && !fs.existsSync(indexPath(root)) && result.entries.length === 0 && result.errors.length === 0) {
    ok("暂无记忆，INDEX.md 尚未创建")
    return
  }

  if (result.warnings.length) {
    console.warn("警告：")
    for (const item of result.warnings) console.warn(`  ⚠ ${item}`)
  }
  if (result.errors.length) {
    console.error("错误：")
    for (const item of result.errors) console.error(`  ✖ ${item}`)
    console.error(
      `\n检查失败：${result.entries.length} 条记忆，${result.errors.length} 个错误，${result.warnings.length} 个警告`,
    )
    process.exit(1)
  }
  if (args.strict && result.warnings.length) {
    console.error(`\n严格模式：${result.warnings.length} 个警告视为失败`)
    process.exit(1)
  }
  ok(`检查通过：${result.entries.length} 条记忆，${result.warnings.length} 个警告`)
}

function cmdSearch(root, args) {
  const query = args._.join(" ").trim() || (args.query && args.query !== true ? String(args.query) : "")
  if (!query) die("缺少搜索关键词，例如：search \"auth token\"")

  const limit = Number(args.limit ?? 10)
  const maxChars = args["max-chars"] ? Number(args["max-chars"]) : 0
  const result = searchEntries(root, query, {
    limit,
    type: args.type && args.type !== true ? String(args.type) : "",
    scope: args.scope && args.scope !== true ? String(args.scope) : "",
    tag: args.tag && args.tag !== true ? String(args.tag) : "",
    file: args.file && args.file !== true ? String(args.file) : "",
    status: args.status && args.status !== true ? String(args.status) : "",
    includeStale: Boolean(args["include-stale"]),
    all: Boolean(args.all),
    includeArchive: Boolean(args["include-archive"]),
  })

  if (args.json) {
    const payload = {
      query,
      total: result.total,
      items: result.items.map(({ entry, score, line }) => ({
        id: entry.id,
        title: entry.title,
        type: entry.type,
        status: entry.status,
        scope: entry.scope,
        confidence: entry.confidence,
        pinned: entry.pinned,
        updated: entry.updated,
        tags: entry.tags,
        sources: entry.sources,
        file: rel(root, entry.file),
        conclusion: entry.conclusion,
        snippet: line,
        score,
      })),
    }
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  if (!result.items.length) {
    console.log(`未找到与“${query}”相关的记忆。`)
    return
  }

  const blocks = []
  let usedChars = 0
  let omitted = 0

  for (let i = 0; i < result.items.length; i += 1) {
    const { entry, line } = result.items[i]
    const tags = entry.tags.length ? ` · ${entry.tags.map((t) => `#${t}`).join(" ")}` : ""
    const pinMark = entry.pinned ? "[pinned] " : ""
    const statusMark = entry.status !== "active" ? ` · status:${entry.status}` : ""
    const itemLines = [
      `${i + 1}. ${pinMark}[${entry.type}/${entry.confidence}] ${entry.title}`,
      `   ${rel(root, entry.file)} · updated ${entry.updated || "—"}${statusMark}${tags}`,
    ]
    if (args.brief) {
      if (entry.conclusion) itemLines.push(`   结论：${entry.conclusion}`)
      if (entry.sources.length) itemLines.push(`   来源：${entry.sources.join(", ")}`)
    } else if (line) {
      itemLines.push(`   匹配：${line}`)
    }
    const block = itemLines.join("\n")
    if (maxChars > 0 && blocks.length > 0 && usedChars + block.length > maxChars) {
      omitted = result.items.length - i
      break
    }
    usedChars += block.length
    blocks.push(block)
  }

  console.log(
    `找到 ${result.total} 条相关记忆${result.total > blocks.length ? `，显示前 ${blocks.length} 条` : ""}：`,
  )
  console.log(`\n${blocks.join("\n\n")}`)
  if (omitted > 0) {
    console.log(`\n（已按 --max-chars=${maxChars} 预算省略其余 ${omitted} 条）`)
  }
}

function cmdContext(root, args) {
  const { config } = loadConfig(root)
  const limit = args.limit !== undefined ? Number(args.limit) : config.maxRecallItems
  const maxChars = args["max-chars"] !== undefined ? Number(args["max-chars"]) : config.maxRecallChars
  const paths = [...args._]
  if (args.files && args.files !== true) {
    paths.push(...splitList(args.files))
  }
  const result = contextEntries(root, paths, {
    gitDiff: Boolean(args["git-diff"]),
    limit,
    maxChars,
  })

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          targets: result.targets,
          totalMatched: result.totalMatched,
          truncated: result.truncated,
          items: result.items.map(({ entry, score, reasons }) => ({
            id: entry.id,
            title: entry.title,
            type: entry.type,
            confidence: entry.confidence,
            pinned: entry.pinned,
            file: rel(root, entry.file),
            sources: entry.sources,
            conclusion: entry.conclusion,
            boundary: entry.boundary,
            reasons,
            score,
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  if (!result.items.length) {
    console.log("当前上下文未命中相关生效记忆。")
    return
  }

  console.log(
    `命中 ${result.items.length} 条相关生效记忆${result.truncated ? `（共 ${result.totalMatched} 条，已按预算裁剪）` : ""}：`,
  )
  for (const item of result.items) {
    console.log(formatContextItemText(root, item))
  }
}

// ---------- 生命周期归档清理（gc） ----------

export function gcEntries(root, options = {}) {
  const { config } = loadConfig(root)
  const supersededDays = Number.isFinite(options.supersededDays) ? options.supersededDays : 90
  const staleDays = Number.isFinite(options.staleDays) ? options.staleDays : config.staleDays
  const write = Boolean(options.write)

  const entries = readEntries(root)
  const candidates = []
  const sqliteMode = config.storage === "sqlite"

  for (const entry of entries) {
    if (entry.status !== "superseded" && entry.status !== "stale") continue
    const refDate = entry.updated || entry.created
    if (!refDate || !isValidDate(refDate)) continue
    const age = daysSince(refDate)
    if (age === null) continue
    const threshold = entry.status === "superseded" ? supersededDays : staleDays
    if (age < threshold) continue

    const month = refDate.slice(0, 7) || today().slice(0, 7)
    if (sqliteMode) {
      candidates.push({
        entry,
        age,
        threshold,
        archiveMonth: month,
        from: entry.id,
        to: `archive/${month}/${entry.id}`,
        dest: "",
      })
      continue
    }
    const destDir = path.join(memoryDir(root), ARCHIVE_DIR, month)
    let dest = path.join(destDir, entry.name)
    let suffix = 2
    while (fs.existsSync(dest)) {
      dest = path.join(destDir, `${entry.base}-${suffix}.md`)
      suffix += 1
    }
    candidates.push({
      entry,
      age,
      threshold,
      archiveMonth: month,
      from: rel(root, entry.file),
      to: rel(root, dest),
      dest,
    })
  }

  if (write && candidates.length) {
    if (sqliteMode) {
      sqliteArchiveEntries(
        root,
        candidates.map((item) => ({ id: item.entry.id, archiveMonth: item.archiveMonth })),
      )
    } else {
      for (const item of candidates) {
        fs.mkdirSync(path.dirname(item.dest), { recursive: true })
        writeAtomic(item.dest, item.entry.text)
        fs.unlinkSync(item.entry.file)
      }
      rebuildIndex(root, true)
    }
  }

  return {
    write,
    supersededDays,
    staleDays,
    candidates,
  }
}

function cmdGc(root, args) {
  const { config } = loadConfig(root)
  const write = Boolean(args.write) && !args["dry-run"]
  const supersededDays = args["superseded-days"] !== undefined ? Number(args["superseded-days"]) : 90
  const staleDays = args["stale-days"] !== undefined ? Number(args["stale-days"]) : config.staleDays
  const result = gcEntries(root, { write, supersededDays, staleDays })

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          write: result.write,
          supersededDays: result.supersededDays,
          staleDays: result.staleDays,
          count: result.candidates.length,
          candidates: result.candidates.map((c) => ({
            id: c.entry.id,
            status: c.entry.status,
            age: c.age,
            from: c.from,
            to: c.to,
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  if (!result.candidates.length) {
    ok(`没有需要归档的记忆（阈值：superseded >= ${result.supersededDays} 天，stale >= ${result.staleDays} 天）`)
    return
  }

  for (const item of result.candidates) {
    const prefix = result.write ? "→" : "~"
    console.log(`${prefix} [${item.entry.status} ${item.age}d] ${item.from} -> ${item.to}`)
  }
  if (result.write) {
    ok(`已归档 ${result.candidates.length} 条记忆并更新索引`)
  } else {
    console.log(`\n干跑：${result.candidates.length} 条待归档。确认无误后加 --write 执行。`)
  }
}

// ---------- 健康度体检（stats） ----------

export function collectStats(root, options = {}) {
  const { noGit = false } = options
  const { config, exists: hasConfig } = loadConfig(root)
  const entries = readEntries(root)
  const archived = readArchivedEntries(root)

  const byStatus = {}
  const byType = {}
  const byConfidence = {}
  const tagCounts = new Map()
  let missingSourcesCount = 0
  let staleAgeCount = 0
  let driftedCount = 0

  for (const entry of entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1
    byType[entry.type] = (byType[entry.type] ?? 0) + 1
    byConfidence[entry.confidence] = (byConfidence[entry.confidence] ?? 0) + 1
    for (const tag of entry.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
    }

    for (const rawSource of entry.sources) {
      const source = normalizeSource(rawSource)
      if (!source || /^(?:https?:\/\/|mailto:|#)/i.test(source) || /[*?[\]{}]/.test(source)) continue
      const target = path.isAbsolute(source) ? source : path.resolve(root, source)
      if (!fs.existsSync(target)) {
        missingSourcesCount += 1
        break
      }
    }

    if (entry.status === "active" && entry.updated && isValidDate(entry.updated)) {
      const age = daysSince(entry.updated)
      if (age !== null && age > config.staleDays) staleAgeCount += 1
    }

    if (!noGit && entry.status === "active" && entry.verified_commit) {
      if (checkSourceDrift(root, entry, config).drifted) driftedCount += 1
    }
  }

  const sqliteMode = config.storage === "sqlite"
  const idxFile = indexPath(root)
  const indexChars = !sqliteMode && fs.existsSync(idxFile) ? fs.readFileSync(idxFile, "utf8").length : 0
  const indexEstimatedTokens = Math.ceil(indexChars / 2.5)
  const dbBytes = sqliteMode ? sqliteDbSizeBytes(root) : 0
  const pinnedCount = entries.filter((e) => e.pinned && e.status === "active").length
  const draftCount = entries.filter((e) => e.status === "draft").length

  const sortedTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const topTags = sortedTags.slice(0, 8).map(([tag, count]) => ({ tag, count }))
  const singletonTagsCount = sortedTags.filter(([, count]) => count === 1).length

  return {
    storage: config.storage,
    total: entries.length,
    archivedCount: archived.length,
    hasConfig,
    writeMode: config.writeMode,
    recallMode: config.recallMode,
    pinnedCount,
    draftCount,
    byStatus,
    byType,
    byConfidence,
    indexChars,
    indexEstimatedTokens,
    dbBytes,
    missingSourcesCount,
    staleAgeCount,
    driftedCount,
    topTags,
    singletonTagsCount,
  }
}

function cmdStats(root, args) {
  const s = collectStats(root, { noGit: Boolean(args["no-git"]) })
  if (args.json) {
    console.log(JSON.stringify(s, null, 2))
    return
  }

  const fmtMap = (obj) =>
    Object.entries(obj)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k} ${v}`)
      .join(" · ") || "—"

  console.log(`uni-memory 健康度报告`)
  console.log(`- 存储后端：${s.storage}${s.storage === "sqlite" ? `（${s.dbBytes} 字节）` : ""}`)
  console.log(`- 记忆总数：${s.total}（归档 ${s.archivedCount} · 核心铁律 ${s.pinnedCount} · 待审草稿 ${s.draftCount}）`)
  console.log(`- 策略配置：writeMode=${s.writeMode} · recallMode=${s.recallMode}${s.hasConfig ? "（config.json）" : "（默认）"}`)
  console.log(`- 状态分布：${fmtMap(s.byStatus)}`)
  console.log(`- 类型分布：${fmtMap(s.byType)}`)
  if (s.storage !== "sqlite") {
    console.log(`- 索引体积：${s.indexChars} 字符（约 ${s.indexEstimatedTokens} tokens）`)
  }
  console.log(
    `- 健康隐患：源码漂移 ${s.driftedCount} · 失效来源 ${s.missingSourcesCount} · 超期未更 ${s.staleAgeCount}`,
  )
  if (s.topTags.length) {
    console.log(
      `- 高频标签：${s.topTags.map((t) => `#${t.tag}(${t.count})`).join(" ")}（孤立标签 ${s.singletonTagsCount} 个）`,
    )
  }
}

export function ensureSqliteGitignore(root) {
  const dir = memoryDir(root)
  const file = path.join(dir, ".gitignore")
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") : ""
  const lines = existing.split("\n").map((l) => l.trim())
  if (lines.includes("memory.db*") || lines.includes("memory.db")) {
    return { changed: false, path: file }
  }
  const snippet = "# uni-memory:sqlite\nmemory.db*\n"
  const next = existing.trim() ? `${existing.replace(/\n+$/, "")}\n\n${snippet}` : snippet
  fs.mkdirSync(dir, { recursive: true })
  writeAtomic(file, next)
  return { changed: true, path: file }
}

export function updateProjectConfig(root, patch) {
  const dir = memoryDir(root)
  const file = configPath(root)
  let current = {}
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8")
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config.json 根节点必须是 JSON 对象")
    }
    current = parsed
  }
  const next = { ...current, ...patch }
  fs.mkdirSync(dir, { recursive: true })
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
  return next
}

export function migrateStorage(
  root,
  { to, force = false, clean = false, trackDb = false, nodeVersion = process.versions.node } = {},
) {
  const target = String(to || "").trim().toLowerCase()
  if (!STORAGE_MODES.has(target)) {
    throw new Error(`--to 必须是：${[...STORAGE_MODES].join(" | ")}`)
  }
  const dir = memoryDir(root)
  if (!fs.existsSync(dir)) {
    throw new Error(`未找到项目记忆目录：${dir}，请先运行 uni-memory init`)
  }

  const cfgRes = loadConfig(root)
  if (cfgRes.errors.length) {
    throw new Error(`config.json 存在错误：${cfgRes.errors.join("；")}`)
  }
  const current = cfgRes.config.storage
  if (current === target) {
    throw new Error(
      `当前项目已处于 ${target} 存储模式，无需迁移${clean ? "（如需清理迁移后残留的旧后端文件，请运行 uni-memory clean）" : ""}`,
    )
  }

  if (target === "sqlite") {
    assertSqliteSupported(nodeVersion)
    const dbFile = sqliteDbPath(root)
    if (fs.existsSync(dbFile) && !force) {
      throw new Error(`目标数据库已存在（${rel(root, dbFile)}），如需覆盖请传 --force`)
    }

    const activeEntries = readMarkdownEntries(root)
    const archivedEntries = readMarkdownArchivedEntries(root)
    const allEntries = [...activeEntries, ...archivedEntries]
    const seen = new Set()
    for (const entry of allEntries) {
      if (seen.has(entry.id)) {
        throw new Error(`发现重复记忆 ID "${entry.id}"，请先修复后再迁移`)
      }
      seen.add(entry.id)
    }

    if (allEntries.length > 0) {
      sqliteUpsertMany(root, allEntries.map(prepareSqliteEntry), { replace: true })
    } else {
      initSqliteDb(root, { nodeVersion })
    }

    updateProjectConfig(root, { storage: "sqlite" })
    const gitignoreRes = trackDb ? { changed: false, path: path.join(dir, ".gitignore") } : ensureSqliteGitignore(root)

    const cleaned = clean ? cleanUnusedStorage(root, { dryRun: false, force: true }).removed.length : 0

    return {
      from: "markdown",
      to: "sqlite",
      activeCount: activeEntries.length,
      archivedCount: archivedEntries.length,
      gitignoreUpdated: gitignoreRes.changed,
      cleaned,
    }
  }

  // sqlite -> markdown
  assertSqliteSupported(nodeVersion)
  const activeEntries = sqliteListEntries(root, { archived: false })
  const archivedEntries = sqliteListEntries(root, { archived: true })

  const plan = []
  for (const entry of activeEntries) {
    plan.push({
      entry,
      dest: path.join(dir, `${entry.id}.md`),
    })
  }
  for (const entry of archivedEntries) {
    const sub = entry.archive_month || (entry.updated ? entry.updated.slice(0, 7) : "") || "legacy"
    plan.push({
      entry,
      dest: path.join(dir, ARCHIVE_DIR, sub, `${entry.id}.md`),
    })
  }

  if (!force) {
    const existingMd = readMarkdownEntries(root)
    const conflicting = plan.filter((p) => fs.existsSync(p.dest))
    if (existingMd.length > 0 || conflicting.length > 0) {
      throw new Error("目标目录已存在 Markdown 记忆文件，如需覆盖请传 --force")
    }
  }

  for (const item of plan) {
    fs.mkdirSync(path.dirname(item.dest), { recursive: true })
    writeAtomic(item.dest, renderMarkdownEntry(item.entry))
  }

  updateProjectConfig(root, { storage: "markdown" })
  rebuildIndex(root, true)
  const checkResult = checkMemory(root, { noGit: true })

  const cleaned = clean ? cleanUnusedStorage(root, { dryRun: false, force: true }).removed.length : 0

  return {
    from: "sqlite",
    to: "markdown",
    activeCount: activeEntries.length,
    archivedCount: archivedEntries.length,
    cleaned,
    checkResult,
  }
}

export function cleanUnusedStorage(root, { dryRun = false, force = false } = {}) {
  const dir = memoryDir(root)
  if (!fs.existsSync(dir)) {
    throw new Error(`未找到项目记忆目录：${dir}，请先运行 uni-memory init`)
  }
  const cfgRes = loadConfig(root)
  if (cfgRes.errors.length) {
    throw new Error(`config.json 存在错误：${cfgRes.errors.join("；")}`)
  }
  const storage = cfgRes.config.storage
  const targets = []

  if (storage === "sqlite") {
    const dbFile = sqliteDbPath(root)
    if (!fs.existsSync(dbFile) && !force) {
      throw new Error(`未找到 ${rel(root, dbFile)}，已拒绝清理旧 Markdown 文件以防数据丢失（如需强制执行请传 --force）`)
    }
    for (const entry of readMarkdownEntries(root)) {
      targets.push({ path: entry.file, relPath: rel(root, entry.file), kind: "file" })
    }
    for (const genFile of [indexPath(root), historyPath(root)]) {
      if (fs.existsSync(genFile)) {
        targets.push({ path: genFile, relPath: rel(root, genFile), kind: "file" })
      }
    }
    const archiveRoot = path.join(dir, ARCHIVE_DIR)
    if (fs.existsSync(archiveRoot)) {
      targets.push({ path: archiveRoot, relPath: rel(root, archiveRoot), kind: "dir" })
    }
  } else {
    const dbFiles = ["", "-wal", "-shm"]
      .map((suffix) => `${sqliteDbPath(root)}${suffix}`)
      .filter((f) => fs.existsSync(f))
    if (dbFiles.length > 0 && !force) {
      const hasMd = readMarkdownEntries(root).length > 0 || readMarkdownArchivedEntries(root).length > 0
      const hasDbEntries =
        fs.existsSync(sqliteDbPath(root)) &&
        supportsSqlite() &&
        sqliteListEntries(root, { includeArchived: true }).length > 0
      if (!hasMd && hasDbEntries) {
        throw new Error(
          "当前为 markdown 模式但尚无任何 .md 记忆，而 memory.db 中仍有数据；为防误删请先迁移或传 --force 强制清理",
        )
      }
    }
    for (const f of dbFiles) {
      targets.push({ path: f, relPath: rel(root, f), kind: "file" })
    }
  }

  const removed = []
  if (!dryRun) {
    for (const item of targets) {
      if (!fs.existsSync(item.path)) continue
      if (item.kind === "dir") {
        fs.rmSync(item.path, { recursive: true, force: true })
      } else {
        fs.unlinkSync(item.path)
      }
      removed.push(item.relPath)
    }
  }

  return {
    storage,
    dryRun,
    targets: targets.map((t) => t.relPath),
    removed,
  }
}

function cmdClean(root, args) {
  let res
  try {
    res = cleanUnusedStorage(root, {
      dryRun: Boolean(args["dry-run"]),
      force: Boolean(args.force),
    })
  } catch (err) {
    die(err.message || String(err))
  }

  if (args.json) {
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (!res.targets.length) {
    ok(`当前（${res.storage} 模式）没有可清理的旧存储备份文件。`)
    return
  }

  for (const item of res.targets) {
    console.log(`${res.dryRun ? "~" : "-"} ${item}`)
  }
  if (res.dryRun) {
    console.log(`\n干跑：发现 ${res.targets.length} 项非当前后端（${res.storage}）的旧文件。去掉 --dry-run 执行清理。`)
  } else {
    ok(`已清理 ${res.removed.length} 项非当前后端（${res.storage}）的旧文件。`)
  }
}

function cmdMigrate(root, args) {
  const target = args.to && args.to !== true ? String(args.to) : ""
  if (!target) die("缺少目标后端，例如：migrate --to sqlite 或 migrate --to markdown")

  let res
  try {
    res = migrateStorage(root, {
      to: target,
      force: Boolean(args.force),
      clean: Boolean(args.clean),
      trackDb: Boolean(args["track-db"]),
    })
  } catch (err) {
    die(err.message || String(err))
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          from: res.from,
          to: res.to,
          activeCount: res.activeCount,
          archivedCount: res.archivedCount,
          cleaned: res.cleaned,
          checkErrors: res.checkResult ? res.checkResult.errors : [],
        },
        null,
        2,
      ),
    )
    return
  }

  ok(
    `迁移完成（${res.from} -> ${res.to}）：活跃记忆 ${res.activeCount} 条，归档记忆 ${res.archivedCount} 条`,
  )
  if (res.to === "sqlite") {
    if (!args["track-db"]) {
      console.log(`ℹ 已确保 docs/memory/.gitignore 忽略 memory.db*`)
    }
    if (!args.clean) {
      console.log(`ℹ 原有 Markdown 文件已保留作为备份；验证无误后可运行 uni-memory clean 清理。`)
    }
  } else {
    if (res.checkResult && res.checkResult.errors.length > 0) {
      for (const err of res.checkResult.errors) warn(`导出校验错误：${err}`)
    }
    if (!args.clean) {
      console.log(`ℹ 原有 memory.db 已保留作为备份；验证无误后可运行 uni-memory clean 清理。`)
    }
  }

  for (const msg of formatProjectLegacyHookWarnings(detectLegacyHooks(root, { scope: "project" }), root)) {
    warn(msg)
  }
}

export const MEMORY_COMMANDS = new Set([
  "new",
  "get",
  "edit",
  "index",
  "check",
  "search",
  "context",
  "drafts",
  "approve",
  "reject",
  "pin",
  "unpin",
  "supersede",
  "stale",
  "touch",
  "gc",
  "stats",
  "migrate",
  "clean",
])

export function runMemoryCommand(command, rawArgs = []) {
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    usage()
    return
  }

  const args = parseArgs(rawArgs)
  const root = path.resolve(args.root && args.root !== true ? String(args.root) : findRoot())

  switch (command) {
    case "new":
      cmdNew(root, args)
      return
    case "get":
      cmdGet(root, args)
      return
    case "edit":
      cmdEdit(root, args)
      return
    case "index":
      cmdIndex(root)
      return
    case "check":
      cmdCheck(root, args)
      return
    case "search":
      cmdSearch(root, args)
      return
    case "context":
      cmdContext(root, args)
      return
    case "drafts":
      cmdDrafts(root, args)
      return
    case "approve":
      cmdApprove(root, args)
      return
    case "reject":
      cmdReject(root, args)
      return
    case "pin":
      cmdPin(root, args, true)
      return
    case "unpin":
      cmdPin(root, args, false)
      return
    case "supersede":
      cmdSupersede(root, args)
      return
    case "stale":
      cmdStale(root, args)
      return
    case "touch":
      cmdTouch(root, args)
      return
    case "gc":
      cmdGc(root, args)
      return
    case "stats":
      cmdStats(root, args)
      return
    case "migrate":
      cmdMigrate(root, args)
      return
    case "clean":
      cmdClean(root, args)
      return
    default:
      die(`未知命令：${command}\n运行 uni-memory --help 查看用法`)
  }
}

function main() {
  const argv = process.argv.slice(2)
  if (!argv.length || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    usage()
    return
  }
  runMemoryCommand(argv[0], argv.slice(1))
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMainModule()) {
  main()
}
