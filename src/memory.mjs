#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  atomicWriteFile,
  BACKUP_PROJECT_DIR_NAME,
  findGlobalProjectByPrefix,
  getGlobalStoreDir,
  getProjectIdentity,
  getRegisteredPathsSet,
  globalProjectDir,
  listGitWorktreePaths,
  lookupGlobalMatch,
  normalizeComparePath,
  normalizeProjectMeta,
  readProjectMeta,
  readRegistry,
  removeGlobalProjectFromRegistry,
  resolveMemoryStore,
  saveProjectMetaAndSyncRegistry,
  syncSleepMs,
} from "./global-store.mjs"
import { detectLegacyHooks, formatProjectLegacyHookWarnings } from "./legacy-hooks.mjs"
import { ASSETS_DIR, readPackageVersion, resolveHomeDir } from "./paths.mjs"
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
  uni-memory status [--check] [--json] [--root <目录>]
  uni-memory projects [--json]
  uni-memory bind <uuid-or-prefix> [--force] [--root <目录>]
  uni-memory unbind [--root <目录>]
  uni-memory rename <新项目名> [--uuid <前缀>] [--root <目录>]
  uni-memory migrate --to <sqlite|markdown> [--scope <global|project>] [--force] [--clean] [--keep-source] [--track-db]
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
  支持项目级（<root>/docs/memory/）与全局级（~/.uni-memory/projects/<uuid>/）两种存储位置，
  项目级优先于全局级。索引由本脚本生成，不要手改。

status / projects / bind / unbind / rename 选项：
  status --check        门控探针（供 Agent 使用），输出单个 token 并按状态给退出码：
                          0 已启用：global:sqlite:<uuid> / project:markdown
                          1 项目内未启用：uninitialized
                          2 当前目录不在任何项目内：no-project（需改用 --root <项目根>）
                          3 已启用但当前 Node 读不了 SQLite（自动切换更高 Node 失败）：unavailable:sqlite:node-<版本>
  status --json         以 JSON 输出当前作用域、后端、存储路径、UUID 与冲突告警（含 probe/reason/usable）
  projects --json       以 JSON 列出本机所有全局记忆项目及记忆统计
  bind <prefix>         按完整 UUID 或唯一前缀将当前项目绑定到指定全局记忆库（--force 允许覆盖现有绑定）
  unbind                解除当前目录与全局记忆库的绑定（不会删除全局记忆数据）
  rename <新项目名>     修改当前全局记忆项目的显示名称（可用 --uuid <前缀> 指定其他全局项目）`)
}

const STRICT_PROJECT_MARKERS = [MEMORY_DIR, [".git"]]
// opencode 的全局配置就落在 ~/.opencode，家目录不能凭它算作“项目根”，否则任何在 home 下的 cwd 都会被误判成某个未启用的项目
const TOOL_CONFIG_MARKERS = [["opencode.json"], ["opencode.jsonc"], [".opencode"]]

export function hasProjectMarkers(dir, { homeDir } = {}) {
  const abs = path.resolve(dir)
  // 家目录一律走 resolveEnv 同款解析：库调用方传 homeDir、测试用 UNI_MEMORY_TEST_HOME 时都算得准
  const home = resolveHomeDir(homeDir)
  let isHome = false
  try {
    isHome = normalizeComparePath(abs) === normalizeComparePath(home)
  } catch {
    isHome = false
  }
  const markers = isHome ? STRICT_PROJECT_MARKERS : [...STRICT_PROJECT_MARKERS, ...TOOL_CONFIG_MARKERS]
  return markers.some((segments) => fs.existsSync(path.join(abs, ...segments)))
}

export function findRoot(start = process.cwd(), env) {
  let current = path.resolve(start)
  const registeredPaths = getRegisteredPathsSet(env)
  while (true) {
    if (hasProjectMarkers(current, { homeDir: env?.homeDir })) return current
    if (registeredPaths.size > 0 && registeredPaths.has(normalizeComparePath(current))) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(start)
    current = parent
  }
}

export function resolveStoreContext(rootOrStore, options = {}) {
  if (rootOrStore && typeof rootOrStore === "object" && typeof rootOrStore.projectRoot === "string") {
    return rootOrStore
  }
  return resolveMemoryStore(rootOrStore, {
    env: options.env,
    autoBind: options.autoBind ?? true,
    checkShadowedGlobal: options.checkShadowedGlobal ?? false,
  })
}

function effectiveStoreDir(store) {
  return store.storeDir || path.join(store.projectRoot, ...MEMORY_DIR)
}

function sqliteTargetFor(store) {
  return {
    storeDir: effectiveStoreDir(store),
    scope: store.scope === "global" ? "global" : "project",
  }
}

function formatStorePath(store, filePath) {
  if (!filePath) return ""
  if (store.scope === "global") {
    return path.resolve(filePath).split(path.sep).join("/")
  }
  return rel(store.projectRoot, filePath)
}

export function projectMemoryDir(root) {
  return path.join(path.resolve(root), ...MEMORY_DIR)
}

export function memoryDir(root, options) {
  const store = resolveStoreContext(root, options)
  return effectiveStoreDir(store)
}

export function indexPath(root, options) {
  return path.join(memoryDir(root, options), INDEX_NAME)
}

export function historyPath(root, options) {
  return path.join(memoryDir(root, options), HISTORY_NAME)
}

export function configPath(root, options) {
  return path.join(memoryDir(root, options), CONFIG_NAME)
}

export function rel(root, file) {
  return path.relative(root, file).split(path.sep).join("/")
}

export function loadConfig(root, options = {}) {
  const store = resolveStoreContext(root, options)
  const config = { ...DEFAULT_CONFIG }
  if (store.scope === "none") {
    return { config, exists: false, errors: [], store }
  }
  const file = path.join(store.storeDir, CONFIG_NAME)
  if (!fs.existsSync(file)) {
    return { config, exists: false, errors: [], store }
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return {
      config,
      exists: true,
      errors: [`config.json 解析失败：${error.message}`],
      store,
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      config,
      exists: true,
      errors: ["config.json 根节点必须是 JSON 对象"],
      store,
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

  return { config, exists: true, errors, store }
}

export function parseArgs(argv) {
  const result = { _: [] }
  const booleanFlags = new Set([
    "strict", "all", "include-stale", "include-archive", "brief", "json",
    "git-diff", "redact", "strict-dedupe", "activate", "pinned", "draft",
    "active", "no-git", "write", "dry-run", "staged", "delete", "force",
    "clean", "track-db", "check", "keep-source",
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

export function isSqliteStorage(root, options = {}) {
  return loadConfig(root, options).config.storage === "sqlite"
}

export function readMarkdownEntries(root, options = {}) {
  const store = resolveStoreContext(root, options)
  if (store.scope === "none") return []
  const dir = store.storeDir
  if (!dir || !fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name.endsWith(".md") && !RESERVED.has(name) && !name.startsWith("_"))
    .sort()
    .map((name) => parseEntryFile(path.join(dir, name), name, false))
}

export function readMarkdownArchivedEntries(root, options = {}) {
  const store = resolveStoreContext(root, options)
  if (store.scope === "none") return []
  const archiveRoot = path.join(store.storeDir, ARCHIVE_DIR)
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

export function readEntries(root, options = {}) {
  const store = resolveStoreContext(root, options)
  if (store.scope === "none") return []
  if (isSqliteStorage(store)) return sqliteListEntries(sqliteTargetFor(store), { archived: false })
  return readMarkdownEntries(store)
}

export function readArchivedEntries(root, options = {}) {
  const store = resolveStoreContext(root, options)
  if (store.scope === "none") return []
  if (isSqliteStorage(store)) return sqliteListEntries(sqliteTargetFor(store), { archived: true })
  return readMarkdownArchivedEntries(store)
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

export function buildIndex(entries, root, config = DEFAULT_CONFIG, options = {}) {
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
  const cmdPrefix =
    options.scope === "global" ? "uni-memory" : `node ${rel(root, fileURLToPath(import.meta.url))}`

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
    `> 重建：\`${cmdPrefix} index\``,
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
      `- 待审草稿：${draftEntries.length} 条（不参与日常召回，运行 \`${cmdPrefix} drafts\` 查看并审批）`,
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
      `> 生效记忆较多，可先按模块定位后运行 \`${cmdPrefix} search "<关键词>" --scope <范围>\`。`,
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

export function buildHistory(entries, root, options = {}) {
  const historyEntries = sortEntriesDesc(
    entries.filter((entry) => entry.status === "stale" || entry.status === "superseded"),
  )
  const latest = historyEntries.reduce(
    (max, entry) => (entry.updated && entry.updated > max ? entry.updated : max),
    "",
  )
  const date = latest || today()
  const rebuildCmd =
    options.scope === "global" ? "uni-memory index" : `node ${rel(root, fileURLToPath(import.meta.url))} index`

  const lines = [
    "# 历史记忆清单",
    "",
    "> 本文件由 uni-memory 脚本生成，请勿手改；仅收录 `stale` 与 `superseded` 记忆，不参与默认检索。",
    `> 重建：\`${rebuildCmd}\``,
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
  atomicWriteFile(file, content)
}

export function rebuildIndex(root, quiet = false, options = {}) {
  const store = resolveStoreContext(root, options)
  const { config } = loadConfig(store)
  if (config.storage === "sqlite") {
    assertSqliteSupported()
    if (!quiet) {
      ok("SQLite 模式维护实时索引，无需生成 INDEX.md / HISTORY.md")
    }
    return false
  }
  const dir = effectiveStoreDir(store)
  fs.mkdirSync(dir, { recursive: true })
  const activeStore =
    store.scope === "none" ? { ...store, scope: "project", storeDir: dir } : store
  const entries = readEntries(activeStore)
  const content = buildIndex(entries, activeStore.projectRoot, config, { scope: activeStore.scope })
  const file = path.join(dir, INDEX_NAME)
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  let changed = false

  if (current !== content) {
    writeAtomic(file, content)
    changed = true
  }

  const historyEntries = entries.filter((e) => e.status === "stale" || e.status === "superseded")
  const hFile = path.join(dir, HISTORY_NAME)
  if (historyEntries.length > 0) {
    const hContent = buildHistory(entries, activeStore.projectRoot, { scope: activeStore.scope })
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
    if (changed) ok(`索引已更新：${formatStorePath(activeStore, file)}（${entries.length} 条）`)
    else ok(`索引已是最新：${formatStorePath(activeStore, file)}（${entries.length} 条）`)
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
    env,
  } = options

  const store = resolveStoreContext(root, { env })
  if (store.scope === "none") {
    return { total: 0, items: [], initialized: false, scope: "none" }
  }

  const queryInfo = tokenizeQuery(query)
  if (!queryInfo.units.length && !queryInfo.phrases.length) {
    return { total: 0, items: [], initialized: true, scope: store.scope }
  }

  const normalizedFile = file ? normalizeInputPath(store.projectRoot, file).toLowerCase() : ""
  const { config } = loadConfig(store)
  if (config.storage === "sqlite") {
    const res = sqliteSearchEntries(sqliteTargetFor(store), queryInfo, {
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
    return { ...res, initialized: true, scope: store.scope }
  }

  let entries = readEntries(store)
  if (includeArchive) entries = entries.concat(readArchivedEntries(store))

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
    initialized: true,
    scope: store.scope,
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
  const store = resolveStoreContext(root, { env: options.env })
  if (store.scope === "none") {
    return {
      targets: [],
      totalMatched: 0,
      truncated: false,
      items: [],
      initialized: false,
      scope: "none",
    }
  }
  const { config } = loadConfig(store)
  const {
    gitDiff = false,
    limit = config.maxRecallItems,
    maxChars = config.maxRecallChars,
    seenIds = [],
  } = options

  const seenSet = new Set(seenIds)
  let targets = inputPaths.map((item) => normalizeInputPath(store.projectRoot, item)).filter(Boolean)
  if (gitDiff) {
    targets = dedupe([...targets, ...getGitChangedFiles(store.projectRoot)])
  }

  const entries =
    config.storage === "sqlite"
      ? sqliteListActiveEntries(sqliteTargetFor(store), { seenIds })
      : readEntries(store).filter((entry) => entry.status === "active" && !seenSet.has(entry.id))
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
    const blockText = formatContextItemText(store, item)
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
    initialized: true,
    scope: store.scope,
  }
}

function formatContextItemText(rootOrStore, item) {
  const store = resolveStoreContext(rootOrStore)
  const { entry, reasons } = item
  const pinMark = entry.pinned ? "[pinned] " : ""
  const lines = [
    `- ${pinMark}[${entry.type}/${entry.confidence}] ${entry.title} (${formatStorePath(store, entry.file)})`,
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

export function getEntryById(root, rawId, options = {}) {
  const store = resolveStoreContext(root, options)
  if (store.scope === "none") return null
  if (isSqliteStorage(store)) {
    return sqliteGetEntry(sqliteTargetFor(store), rawId, { includeArchived: true })
  }
  const active = findEntryById(readMarkdownEntries(store), rawId)
  if (active) return active
  return findEntryById(readMarkdownArchivedEntries(store), rawId)
}

function cmdNew(root, args) {
  const store = resolveStoreContext(root)
  const { config } = loadConfig(store)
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

  const existing = readEntries(store)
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
  const dir = effectiveStoreDir(store)
  fs.mkdirSync(dir, { recursive: true })
  const activeStore =
    store.scope === "none" ? { ...store, scope: "project", storeDir: dir } : store

  const verifiedCommit = status === "active" ? getGitHeadShort(activeStore.projectRoot) : ""
  const isSqlite = config.storage === "sqlite"
  const finalBody =
    rawBody !== null ? normalizeBodyWithHeading(rawBody, title) : buildBodySkeleton({ title: String(title), status, date })
  let id = `${date}-${slug}`
  let suffix = 2

  if (isSqlite) {
    const target = sqliteTargetFor(activeStore)
    while (sqliteGetEntry(target, id, { includeArchived: true })) {
      id = `${date}-${slug}-${suffix}`
      suffix += 1
    }
    sqliteUpsertEntry(
      target,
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
    ok(`已创建（${status}，sqlite -> ${formatStorePath(activeStore, sqliteDbPath(target))}）：${id}`)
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
    ok(`已创建（${status}）：${formatStorePath(activeStore, file)}`)
    rebuildIndex(activeStore)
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
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：get <id> [--json]")
  const entry = getEntryById(store, targetId)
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
          file: formatStorePath(store, entry.file),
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
  metaLines.push(`storage: ${formatStorePath(store, entry.file)}`)

  console.log(`${metaLines.join("\n")}\n\n${entry.body.trimEnd()}`)
}

function cmdEdit(root, args) {
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：edit <id> --body \"...\" 或 --append-log \"补充说明\"")

  const entries = readEntries(store)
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

  if (isSqliteStorage(store)) {
    const target = sqliteTargetFor(store)
    sqliteUpsertEntry(
      target,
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
    ok(`已更新（sqlite -> ${formatStorePath(store, sqliteDbPath(target))}）：${entry.id}`)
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
  ok(`已更新：${formatStorePath(store, entry.file)}`)
  rebuildIndex(store)
}

function cmdIndex(root) {
  rebuildIndex(root)
}

function cmdDrafts(root, args) {
  const store = resolveStoreContext(root)
  const drafts = sortEntriesDesc(readEntries(store).filter((entry) => entry.status === "draft"))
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
            file: formatStorePath(store, entry.file),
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
    console.log(`   id: ${entry.id} · created ${entry.created || "—"} · ${formatStorePath(store, entry.file)}`)
    if (entry.conclusion) console.log(`   结论：${entry.conclusion}`)
    if (entry.sources.length) console.log(`   来源：${entry.sources.join(", ")}`)
  })
}

function cmdApprove(root, args) {
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die("缺少草稿 ID，例如：approve <id> [--note \"核对无误\"]")
  const entries = readEntries(store)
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
  const commit = getGitHeadShort(store.projectRoot)
  const logLine = `${date}: 审批通过，转正为 active${noteText ? `（${noteText}）` : ""}`

  if (isSqliteStorage(store)) {
    sqliteUpsertEntry(
      sqliteTargetFor(store),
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
  rebuildIndex(store)
}

function cmdReject(root, args) {
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die("缺少草稿 ID，例如：reject <id> --reason \"范围过宽\"")
  const entries = readEntries(store)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)
  if (entry.status !== "draft") die(`reject 仅用于 draft 草稿；${entry.id} 当前状态为 ${entry.status}`)

  if (args.delete) {
    if (isSqliteStorage(store)) {
      sqliteDeleteEntry(sqliteTargetFor(store), entry.id)
      ok(`已删除草稿：${entry.id}`)
      return
    }
    fs.unlinkSync(entry.file)
    ok(`已删除草稿：${entry.id}`)
    rebuildIndex(store)
    return
  }

  const date = today()
  const reason = args.reason && args.reason !== true ? String(args.reason).trim() : ""
  const logLine = `${date}: 审批拒绝并归档${reason ? `（${reason}）` : ""}`

  if (isSqliteStorage(store)) {
    const target = sqliteTargetFor(store)
    sqliteUpsertEntry(
      target,
      prepareSqliteEntry({
        ...entry,
        updated: date,
        body: appendChangeLog(entry.body, logLine),
        archived: true,
        archive_month: "rejected",
      }),
    )
    ok(`已拒绝并归档（sqlite -> ${formatStorePath(store, sqliteDbPath(target))}）：${entry.id}`)
    return
  }

  const next = appendChangeLog(updateFrontmatter(entry.text, { updated: date }), logLine)
  const rejectDir = path.join(effectiveStoreDir(store), ARCHIVE_DIR, "rejected")
  fs.mkdirSync(rejectDir, { recursive: true })
  let dest = path.join(rejectDir, entry.name)
  let suffix = 2
  while (fs.existsSync(dest)) {
    dest = path.join(rejectDir, `${entry.base}-${suffix}.md`)
    suffix += 1
  }
  writeAtomic(dest, next)
  fs.unlinkSync(entry.file)

  ok(`已拒绝并归档至：${formatStorePath(store, dest)}`)
  rebuildIndex(store)
}

function cmdPin(root, args, enable) {
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die(`缺少记忆 ID，例如：${enable ? "pin" : "unpin"} <id>`)
  const entries = readEntries(store)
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
    if (isSqliteStorage(store)) {
      sqliteUpsertEntry(
        sqliteTargetFor(store),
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
    if (!isSqliteStorage(store)) rebuildIndex(store)
  } else {
    if (!entry.pinned) {
      ok(`${entry.id} 未置顶，无需取消`)
      return
    }
    const date = today()
    const logLine = `${date}: 取消核心铁律（unpin）`
    if (isSqliteStorage(store)) {
      sqliteUpsertEntry(
        sqliteTargetFor(store),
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
    if (!isSqliteStorage(store)) rebuildIndex(store)
  }
}

function cmdSupersede(root, args) {
  const store = resolveStoreContext(root)
  const oldId = args._[0]
  const byId = args.by
  if (!oldId) die("缺少旧记忆 ID，例如：supersede <old-id> --by <new-id>")
  if (!byId || byId === true) die("缺少 --by <新记忆 id>")

  const entries = readEntries(store)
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

  if (isSqliteStorage(store)) {
    sqliteUpsertMany(sqliteTargetFor(store), [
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
  rebuildIndex(store)
}

function cmdStale(root, args) {
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：stale <id> --reason \"源码已重构\"")
  const entries = readEntries(store)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  const date = today()
  const reason = args.reason && args.reason !== true ? String(args.reason).trim() : ""
  const note = `${date}: 标记为 stale${reason ? `（${reason}）` : ""}`

  if (isSqliteStorage(store)) {
    sqliteUpsertEntry(
      sqliteTargetFor(store),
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
  rebuildIndex(store)
}

function cmdTouch(root, args) {
  const store = resolveStoreContext(root)
  const targetId = args._[0]
  if (!targetId) die("缺少记忆 ID，例如：touch <id> [--note \"复核有效\"]")
  const entries = readEntries(store)
  const entry = findEntryById(entries, targetId)
  if (!entry) die(`未找到记忆：${targetId}`)

  const date = today()
  const noteText = args.note && args.note !== true ? String(args.note).trim() : "复核仍有效"
  const commit = getGitHeadShort(store.projectRoot)
  const logLine = `${date}: ${noteText}${args.activate ? "（恢复为 active）" : ""}`

  if (isSqliteStorage(store)) {
    sqliteUpsertEntry(
      sqliteTargetFor(store),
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
  rebuildIndex(store)
}

export function checkMemory(root, options = {}) {
  const { noGit = false, nodeVersion = process.versions.node, env } = options
  const store = resolveStoreContext(root, { env })
  const dir = store.storeDir
  const errors = []
  const warnings = []

  if (store.scope === "none" || !dir || !fs.existsSync(dir)) {
    return { entries: [], errors, warnings, empty: true, driftedCount: 0, scope: store.scope }
  }

  const cfgResult = loadConfig(store)
  const config = cfgResult.config
  if (cfgResult.errors.length) errors.push(...cfgResult.errors)

  if (config.storage === "sqlite" && !supportsSqlite(nodeVersion)) {
    try {
      assertSqliteSupported(nodeVersion)
    } catch (err) {
      errors.push(err.message)
    }
    return {
      entries: [],
      errors,
      warnings,
      empty: false,
      driftedCount: 0,
      storage: config.storage,
      scope: store.scope,
      uuid: store.uuid,
      storeDir: store.storeDir,
    }
  }

  const entries = readEntries(store)
  const archivedIds = new Set(readArchivedEntries(store).map((entry) => entry.id))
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
      const target = path.isAbsolute(source) ? source : path.resolve(store.projectRoot, source)
      if (!fs.existsSync(target)) {
        const suffix = store.scope === "global" ? "（全局多工作树模式下可能位于其他分支）" : ""
        warnings.push(`${entry.name}：来源不存在或已移动 -> ${source}${suffix}`)
      }
    }

    if (entry.status === "active" && entry.updated && isValidDate(entry.updated)) {
      const age = daysSince(entry.updated)
      if (age !== null && age > config.staleDays) {
        warnings.push(`${entry.name}：已 ${age} 天未更新，考虑复核或标为 stale`)
      }
    }

    if (!noGit && entry.status === "active" && entry.verified_commit) {
      const drift = checkSourceDrift(store.projectRoot, entry, config)
      if (drift.drifted) {
        driftedCount += 1
        warnings.push(
          `${entry.name}：关联源码自 ${entry.verified_commit} 后已变动 ${drift.commits} 次 / ${drift.lines} 行，建议复核后运行 touch`,
        )
      }
    }
  }

  if (config.storage === "sqlite") {
    const target = sqliteTargetFor(store)
    for (const mdEntry of readMarkdownEntries(store)) {
      const inDb =
        ids.has(mdEntry.id) ||
        archivedIds.has(mdEntry.id) ||
        ids.has(mdEntry.base) ||
        archivedIds.has(mdEntry.base)
      if (!inDb) {
        errors.push(
          `SQLite 模式下发现未入库的 .md 文件：${formatStorePath(store, mdEntry.file)}（若为误手写请改用 uni-memory new --body 写入 ${formatStorePath(store, sqliteDbPath(target))} 后删除；若为迁移废弃备份请直接删除或运行 uni-memory clean）`,
        )
      }
    }
  } else {
    const file = path.join(dir, INDEX_NAME)
    if (!fs.existsSync(file)) {
      if (entries.length > 0) {
        errors.push("INDEX.md 不存在，请运行 index")
      }
    } else {
      const indexText = fs.readFileSync(file, "utf8")
      if (indexText.trimEnd() !== buildIndex(entries, store.projectRoot, config, { scope: store.scope }).trimEnd()) {
        errors.push("INDEX.md 内容与记忆文件不一致，请运行 index")
      }
    }

    const historyEntries = entries.filter((e) => e.status === "stale" || e.status === "superseded")
    const hFile = path.join(dir, HISTORY_NAME)
    if (historyEntries.length > 0) {
      if (!fs.existsSync(hFile)) {
        errors.push("HISTORY.md 不存在，请运行 index")
      } else if (
        fs.readFileSync(hFile, "utf8").trimEnd() !==
        buildHistory(entries, store.projectRoot, { scope: store.scope }).trimEnd()
      ) {
        errors.push("HISTORY.md 内容与历史记忆不一致，请运行 index")
      }
    } else if (fs.existsSync(hFile)) {
      errors.push("存在多余的 HISTORY.md（当前无历史记忆），请运行 index 清理")
    }
  }

  return {
    entries,
    errors,
    warnings,
    empty: false,
    driftedCount,
    storage: config.storage,
    scope: store.scope,
    uuid: store.uuid,
    storeDir: store.storeDir,
  }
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
  const store = resolveStoreContext(root)
  const sqliteMode = store.scope !== "none" && isSqliteStorage(store)
  if (args.staged) {
    if (store.scope === "global") {
      ok("当前使用全局记忆存储，暂存区无 docs/memory/ 改动，跳过检查")
      return
    }
    if (!sqliteMode) {
      const staged = getGitStagedFiles(store.projectRoot)
      const touchedMemory = staged.filter((item) => item.startsWith("docs/memory/"))
      if (!touchedMemory.length) {
        ok("暂存区未改动 docs/memory/，跳过检查")
        return
      }
    }
  }

  if (store.scope === "none") {
    ok("当前项目未初始化记忆存储，暂无记忆可检查")
    return
  }

  const result = checkMemory(store, { noGit: Boolean(args["no-git"] || args.staged) })
  if (result.empty) {
    ok("当前项目未初始化记忆存储，暂无记忆可检查")
    return
  }
  if (!sqliteMode && !fs.existsSync(path.join(store.storeDir, INDEX_NAME)) && result.entries.length === 0 && result.errors.length === 0) {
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

  const store = resolveStoreContext(root)
  if (store.scope === "none") {
    if (args.json) {
      console.log(JSON.stringify({ initialized: false, scope: "none", query, total: 0, items: [] }, null, 2))
    } else {
      console.log("当前项目未初始化 uni-memory，已跳过搜索。")
    }
    return
  }

  const limit = Number(args.limit ?? 10)
  const maxChars = args["max-chars"] ? Number(args["max-chars"]) : 0
  const result = searchEntries(store, query, {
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
        file: formatStorePath(store, entry.file),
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
      `   ${formatStorePath(store, entry.file)} · updated ${entry.updated || "—"}${statusMark}${tags}`,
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
  const store = resolveStoreContext(root)
  if (store.scope === "none") {
    if (args.json) {
      console.log(
        JSON.stringify(
          { initialized: false, scope: "none", targets: [], totalMatched: 0, truncated: false, items: [] },
          null,
          2,
        ),
      )
    } else {
      console.log("当前项目未初始化 uni-memory，已跳过上下文检索。")
    }
    return
  }

  const { config } = loadConfig(store)
  const limit = args.limit !== undefined ? Number(args.limit) : config.maxRecallItems
  const maxChars = args["max-chars"] !== undefined ? Number(args["max-chars"]) : config.maxRecallChars
  const paths = [...args._]
  if (args.files && args.files !== true) {
    paths.push(...splitList(args.files))
  }
  const result = contextEntries(store, paths, {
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
            file: formatStorePath(store, entry.file),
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
    console.log(formatContextItemText(store, item))
  }
}

// ---------- 生命周期归档清理（gc） ----------

export function gcEntries(root, options = {}) {
  const store = resolveStoreContext(root, { env: options.env })
  const { config } = loadConfig(store)
  const supersededDays = Number.isFinite(options.supersededDays) ? options.supersededDays : 90
  const staleDays = Number.isFinite(options.staleDays) ? options.staleDays : config.staleDays
  const write = Boolean(options.write)

  if (store.scope === "none") {
    return { write, supersededDays, staleDays, candidates: [] }
  }

  const entries = readEntries(store)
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
    const destDir = path.join(store.storeDir, ARCHIVE_DIR, month)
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
      from: formatStorePath(store, entry.file),
      to: formatStorePath(store, dest),
      dest,
    })
  }

  if (write && candidates.length) {
    if (sqliteMode) {
      sqliteArchiveEntries(
        sqliteTargetFor(store),
        candidates.map((item) => ({ id: item.entry.id, archiveMonth: item.archiveMonth })),
      )
    } else {
      for (const item of candidates) {
        fs.mkdirSync(path.dirname(item.dest), { recursive: true })
        writeAtomic(item.dest, item.entry.text)
        fs.unlinkSync(item.entry.file)
      }
      rebuildIndex(store, true)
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
  const { noGit = false, env } = options
  const store = resolveStoreContext(root, { env })
  const { config, exists: hasConfig } = loadConfig(store)
  const entries = readEntries(store)
  const archived = readArchivedEntries(store)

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
      const target = path.isAbsolute(source) ? source : path.resolve(store.projectRoot, source)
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
      if (checkSourceDrift(store.projectRoot, entry, config).drifted) driftedCount += 1
    }
  }

  const sqliteMode = config.storage === "sqlite"
  const idxFile = store.storeDir ? path.join(store.storeDir, INDEX_NAME) : ""
  const indexChars = !sqliteMode && idxFile && fs.existsSync(idxFile) ? fs.readFileSync(idxFile, "utf8").length : 0
  const indexEstimatedTokens = Math.ceil(indexChars / 2.5)
  const dbBytes = sqliteMode && store.scope !== "none" ? sqliteDbSizeBytes(sqliteTargetFor(store)) : 0
  const pinnedCount = entries.filter((e) => e.pinned && e.status === "active").length
  const draftCount = entries.filter((e) => e.status === "draft").length

  const sortedTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const topTags = sortedTags.slice(0, 8).map(([tag, count]) => ({ tag, count }))
  const singletonTagsCount = sortedTags.filter(([, count]) => count === 1).length

  return {
    scope: store.scope,
    uuid: store.uuid,
    storeDir: store.storeDir,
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
  const scopeLabel =
    s.scope === "global"
      ? `global（${s.uuid} -> ${s.storeDir}）`
      : s.scope === "project"
        ? "project（docs/memory/）"
        : "none（未初始化）"
  console.log(`- 存储作用域：${scopeLabel}`)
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
  const dir = projectMemoryDir(root)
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

export function updateProjectConfig(root, patch, options = {}) {
  const dir = options.storeDir || memoryDir(root, options)
  const file = path.join(dir, CONFIG_NAME)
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

const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }

function moveDirDirect(src, dest) {
  let lastError = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(src, dest)
      return { method: "rename", dest }
    } catch (error) {
      lastError = error
      if (error && error.code === "EXDEV") break
      if (error && (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY")) {
        syncSleepMs(30 * (attempt + 1))
        continue
      }
      throw error
    }
  }

  if (
    lastError &&
    (lastError.code === "EXDEV" ||
      lastError.code === "EPERM" ||
      lastError.code === "EACCES" ||
      lastError.code === "EBUSY")
  ) {
    fs.cpSync(src, dest, { recursive: true, force: true })
    if (!fs.existsSync(dest)) {
      throw new Error(`跨设备复制目录失败，目标目录不存在：${dest}`)
    }
    fs.rmSync(src, RM_RETRY_OPTS)
    return { method: "copy-delete", dest }
  }
  throw lastError
}

export function moveDirectorySafe(srcDir, destDir) {
  const src = path.resolve(srcDir)
  const dest = path.resolve(destDir)
  fs.mkdirSync(path.dirname(dest), { recursive: true })

  if (!fs.existsSync(dest)) {
    return moveDirDirect(src, dest)
  }

  // 两阶段安全交换：先将旧目标移至同级隐藏备份，新目录落位成功后再删除旧备份；失败时尽力恢复旧目标
  const oldBackup = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.old-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  )
  moveDirDirect(dest, oldBackup)
  try {
    const res = moveDirDirect(src, dest)
    fs.rmSync(oldBackup, RM_RETRY_OPTS)
    return res
  } catch (error) {
    if (!fs.existsSync(dest) && fs.existsSync(oldBackup)) {
      try {
        moveDirDirect(oldBackup, dest)
      } catch {
        // 恢复失败时保留 oldBackup，不覆盖原始异常
      }
    }
    throw error
  }
}

function getGitTrackedMemoryFiles(projectRoot) {
  try {
    const out = execFileSync("git", ["ls-files", "docs/memory"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

function extractPortableConfig(store, targetStorage) {
  const file = store.storeDir ? path.join(store.storeDir, CONFIG_NAME) : ""
  const portableKeys = new Set(Object.keys(DEFAULT_CONFIG))
  const out = {}
  if (file && fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (portableKeys.has(k)) out[k] = v
        }
      }
    } catch {
      // ignore invalid config; validated earlier
    }
  }
  out.storage = targetStorage
  return out
}

function renderRulesDocForMigrate() {
  const tpl = fs.readFileSync(path.join(ASSETS_DIR, "RULES.md"), "utf8")
  return tpl.replaceAll("{{VERSION}}", readPackageVersion())
}

function writeEntriesToStore(targetStore, format, activeEntries, archivedEntries, { nodeVersion, trackDb = false } = {}) {
  const dir = targetStore.storeDir
  fs.mkdirSync(dir, { recursive: true })
  const allEntries = [...activeEntries, ...archivedEntries]

  if (format === "sqlite") {
    const sqlTarget = sqliteTargetFor(targetStore)
    if (allEntries.length > 0) {
      sqliteUpsertMany(sqlTarget, allEntries.map(prepareSqliteEntry), { replace: true })
    } else {
      initSqliteDb(sqlTarget, { nodeVersion })
    }
    const gitignoreRes =
      targetStore.scope === "project" && !trackDb
        ? ensureSqliteGitignore(targetStore.projectRoot)
        : { changed: false, path: path.join(dir, ".gitignore") }
    return { gitignoreUpdated: gitignoreRes.changed }
  }

  for (const entry of activeEntries) {
    const dest = path.join(dir, `${entry.id}.md`)
    writeAtomic(dest, renderMarkdownEntry(entry))
  }
  for (const entry of archivedEntries) {
    const sub = entry.archive_month || (entry.updated ? entry.updated.slice(0, 7) : "") || "legacy"
    const dest = path.join(dir, ARCHIVE_DIR, sub, `${entry.id}.md`)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    writeAtomic(dest, renderMarkdownEntry(entry))
  }
  rebuildIndex(targetStore, true)
  return { gitignoreUpdated: false }
}

const MIGRATE_SCOPES = new Set(["project", "global"])

export function migrateStorage(
  root,
  {
    to,
    scope,
    force = false,
    clean = false,
    keepSource = false,
    trackDb = false,
    name,
    nodeVersion = process.versions.node,
    env,
  } = {},
) {
  const rawTo = to !== undefined && to !== null && to !== "" ? String(to).trim().toLowerCase() : ""
  const rawScope = scope !== undefined && scope !== null && scope !== "" ? String(scope).trim().toLowerCase() : ""
  if (!rawTo && !rawScope) {
    throw new Error("请指定迁移目标：--to <sqlite|markdown> 或 --scope <global|project>")
  }
  if (rawTo && !STORAGE_MODES.has(rawTo)) {
    throw new Error(`--to 必须是：${[...STORAGE_MODES].join(" | ")}`)
  }
  if (rawScope && !MIGRATE_SCOPES.has(rawScope)) {
    throw new Error(`--scope 必须是：${[...MIGRATE_SCOPES].join(" | ")}`)
  }

  const store = resolveStoreContext(root, { env })
  if (store.scope === "none" || !store.storeDir || !fs.existsSync(store.storeDir)) {
    throw new Error("未找到已初始化的记忆存储目录，请先运行 uni-memory init")
  }

  const cfgRes = loadConfig(store)
  if (cfgRes.errors.length) {
    throw new Error(`config.json 存在错误：${cfgRes.errors.join("；")}`)
  }

  const currentScope = store.scope
  const currentFormat = cfgRes.config.storage
  const targetScope = rawScope || currentScope
  const targetFormat = rawTo || currentFormat

  if (targetScope === currentScope && targetFormat === currentFormat) {
    throw new Error(
      `当前项目已处于 ${currentScope}/${currentFormat} 存储模式，无需迁移${clean ? "（如需清理迁移后残留的旧后端文件，请运行 uni-memory clean）" : ""}`,
    )
  }

  if (currentFormat === "sqlite" || targetFormat === "sqlite") {
    assertSqliteSupported(nodeVersion)
  }

  // ---------- 同作用域格式迁移 ----------
  if (targetScope === currentScope) {
    const dir = store.storeDir
    const sqlTarget = sqliteTargetFor(store)

    if (targetFormat === "sqlite") {
      const dbFile = sqliteDbPath(sqlTarget)
      if (fs.existsSync(dbFile) && !force) {
        throw new Error(`目标数据库已存在（${formatStorePath(store, dbFile)}），如需覆盖请传 --force`)
      }

      const activeEntries = readMarkdownEntries(store)
      const archivedEntries = readMarkdownArchivedEntries(store)
      const allEntries = [...activeEntries, ...archivedEntries]
      const seen = new Set()
      for (const entry of allEntries) {
        if (seen.has(entry.id)) {
          throw new Error(`发现重复记忆 ID "${entry.id}"，请先修复后再迁移`)
        }
        seen.add(entry.id)
      }

      if (allEntries.length > 0) {
        sqliteUpsertMany(sqlTarget, allEntries.map(prepareSqliteEntry), { replace: true })
      } else {
        initSqliteDb(sqlTarget, { nodeVersion })
      }

      updateProjectConfig(store, { storage: "sqlite" }, { storeDir: dir })
      const gitignoreRes =
        store.scope === "global" || trackDb
          ? { changed: false, path: path.join(dir, ".gitignore") }
          : ensureSqliteGitignore(store.projectRoot)

      const cleaned = clean ? cleanUnusedStorage(store, { dryRun: false, force: true }).removed.length : 0

      return {
        scope: currentScope,
        fromScope: currentScope,
        toScope: targetScope,
        from: "markdown",
        to: "sqlite",
        storeDir: dir,
        uuid: store.uuid,
        activeCount: activeEntries.length,
        archivedCount: archivedEntries.length,
        gitignoreUpdated: gitignoreRes.changed,
        cleaned,
      }
    }

    // sqlite -> markdown（同作用域）
    const activeEntries = sqliteListEntries(sqlTarget, { archived: false })
    const archivedEntries = sqliteListEntries(sqlTarget, { archived: true })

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
      const existingMd = readMarkdownEntries(store)
      const conflicting = plan.filter((p) => fs.existsSync(p.dest))
      if (existingMd.length > 0 || conflicting.length > 0) {
        throw new Error("目标目录已存在 Markdown 记忆文件，如需覆盖请传 --force")
      }
    }

    for (const item of plan) {
      fs.mkdirSync(path.dirname(item.dest), { recursive: true })
      writeAtomic(item.dest, renderMarkdownEntry(item.entry))
    }

    updateProjectConfig(store, { storage: "markdown" }, { storeDir: dir })
    rebuildIndex(store, true)
    const checkResult = checkMemory(store, { noGit: true, nodeVersion, env })

    const cleaned = clean ? cleanUnusedStorage(store, { dryRun: false, force: true }).removed.length : 0

    return {
      scope: currentScope,
      fromScope: currentScope,
      toScope: targetScope,
      from: "sqlite",
      to: "markdown",
      storeDir: dir,
      uuid: store.uuid,
      activeCount: activeEntries.length,
      archivedCount: archivedEntries.length,
      cleaned,
      checkResult,
    }
  }

  // ---------- 跨作用域迁移 ----------
  const activeEntries = readEntries(store)
  const archivedEntries = readArchivedEntries(store)
  const seen = new Set()
  for (const entry of [...activeEntries, ...archivedEntries]) {
    if (seen.has(entry.id)) {
      throw new Error(`发现重复记忆 ID "${entry.id}"，请先修复后再迁移`)
    }
    seen.add(entry.id)
  }

  const portableCfg = extractPortableConfig(store, targetFormat)

  // project -> global
  if (targetScope === "global") {
    const existingGlobal = lookupGlobalMatch(store.projectRoot, { env, autoBind: false })
    if (existingGlobal && !force) {
      throw new Error(
        `已存在匹配的全局记忆项目（UUID: ${existingGlobal.uuid}，名称: ${existingGlobal.meta?.name || "unnamed"}），如需覆盖请传 --force`,
      )
    }

    const identity = getProjectIdentity(store.projectRoot)
    const projectName = (name && String(name).trim()) || existingGlobal?.meta?.name || identity.defaultName
    const targetUuid = existingGlobal && force ? existingGlobal.uuid : crypto.randomUUID()
    const targetDir = globalProjectDir(targetUuid, env)
    const stagingDir = path.join(
      path.dirname(targetDir),
      `.${path.basename(targetDir)}.migrate-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    )

    let checkResult
    try {
      fs.mkdirSync(stagingDir, { recursive: true })
      writeAtomic(path.join(stagingDir, CONFIG_NAME), `${JSON.stringify(portableCfg, null, 2)}\n`)
      const stagingStore = {
        scope: "global",
        projectRoot: store.projectRoot,
        storeDir: stagingDir,
        uuid: targetUuid,
        meta: null,
        matchedBy: "uuid",
        shadowedGlobal: null,
      }
      writeEntriesToStore(stagingStore, targetFormat, activeEntries, archivedEntries, { nodeVersion, trackDb })
      checkResult = checkMemory(stagingStore, { noGit: true, nodeVersion, env })
      if (checkResult.errors.length > 0) {
        throw new Error(`迁移后校验失败，已中止并回滚：${checkResult.errors.join("；")}`)
      }
    } catch (error) {
      fs.rmSync(stagingDir, RM_RETRY_OPTS)
      throw error
    }

    // 校验通过：若覆盖已有全局目录且存在历史 backup-project-memory，先迁入 staging 保留
    const prevBackupDir = path.join(targetDir, BACKUP_PROJECT_DIR_NAME)
    if (existingGlobal && force && (keepSource || clean) && fs.existsSync(prevBackupDir)) {
      fs.cpSync(prevBackupDir, path.join(stagingDir, BACKUP_PROJECT_DIR_NAME), { recursive: true, force: true })
    }
    moveDirectorySafe(stagingDir, targetDir)
    const now = new Date().toISOString()
    const baseMeta = existingGlobal?.meta || {}
    saveProjectMetaAndSyncRegistry(
      {
        version: 1,
        uuid: targetUuid,
        name: projectName,
        gitCommonDirs: [
          ...(baseMeta.gitCommonDirs || []),
          ...(identity.gitCommonDir ? [identity.gitCommonDir] : []),
        ],
        remoteUrls: [
          ...(baseMeta.remoteUrls || []),
          ...(identity.remoteUrl ? [identity.remoteUrl] : []),
        ],
        paths: [...(baseMeta.paths || []), identity.rootPath],
        createdAt: baseMeta.createdAt || now,
        updatedAt: now,
      },
      env,
    )

    const projMemDir = projectMemoryDir(store.projectRoot)
    const hadGitTrackedFiles = getGitTrackedMemoryFiles(store.projectRoot).length > 0
    let sourceAction = "backed-up"
    let backupDir = null

    if (keepSource) {
      sourceAction = "kept"
    } else if (clean) {
      fs.rmSync(projMemDir, RM_RETRY_OPTS)
      sourceAction = "deleted"
    } else {
      backupDir = path.join(targetDir, BACKUP_PROJECT_DIR_NAME)
      moveDirectorySafe(projMemDir, backupDir)
      sourceAction = "backed-up"
    }

    return {
      scope: "global",
      fromScope: "project",
      toScope: "global",
      from: currentFormat,
      to: targetFormat,
      uuid: targetUuid,
      name: projectName,
      storeDir: targetDir,
      activeCount: activeEntries.length,
      archivedCount: archivedEntries.length,
      sourceAction,
      backupDir,
      hadGitTrackedFiles,
      gitignoreUpdated: false,
      cleaned: sourceAction === "deleted" ? 1 : 0,
      checkResult,
    }
  }

  // global -> project
  const projMemDir = projectMemoryDir(store.projectRoot)
  const docsDir = path.dirname(projMemDir)
  const docsExisted = fs.existsSync(docsDir)
  const existedBefore = fs.existsSync(projMemDir)
  if (existedBefore && !force) {
    throw new Error("目标项目已存在 docs/memory/ 目录，如需覆盖请传 --force")
  }

  const stagingProjDir = path.join(
    docsDir,
    `.${path.basename(projMemDir)}.migrate-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  )
  let checkResult
  let writeMeta
  try {
    fs.mkdirSync(stagingProjDir, { recursive: true })
    writeAtomic(path.join(stagingProjDir, "RULES.md"), renderRulesDocForMigrate())
    writeAtomic(path.join(stagingProjDir, CONFIG_NAME), `${JSON.stringify(portableCfg, null, 2)}\n`)
    const stagingStore = {
      scope: "project",
      projectRoot: store.projectRoot,
      storeDir: stagingProjDir,
      uuid: null,
      meta: null,
      matchedBy: null,
      shadowedGlobal: null,
    }
    writeMeta = writeEntriesToStore(stagingStore, targetFormat, activeEntries, archivedEntries, {
      nodeVersion,
      trackDb: true, // gitignore 在移入正式 docs/memory/ 后再写
    })
    checkResult = checkMemory(stagingStore, { noGit: true, nodeVersion, env })
    if (checkResult.errors.length > 0) {
      throw new Error(`迁移后校验失败，已中止并回滚：${checkResult.errors.join("；")}`)
    }
  } catch (error) {
    fs.rmSync(stagingProjDir, RM_RETRY_OPTS)
    if (!docsExisted && fs.existsSync(docsDir)) {
      try {
        if (fs.readdirSync(docsDir).length === 0) fs.rmdirSync(docsDir)
      } catch {
        // ignore cleanup failure
      }
    }
    throw error
  }

  moveDirectorySafe(stagingProjDir, projMemDir)
  let gitignoreUpdated = writeMeta?.gitignoreUpdated || false
  if (targetFormat === "sqlite" && !trackDb) {
    gitignoreUpdated = ensureSqliteGitignore(store.projectRoot).changed
  }

  let sourceAction = "kept-backup"
  let backupDir = store.storeDir
  if (clean && store.uuid) {
    fs.rmSync(store.storeDir, RM_RETRY_OPTS)
    removeGlobalProjectFromRegistry(store.uuid, env)
    sourceAction = "deleted"
    backupDir = null
  }

  return {
    scope: "project",
    fromScope: "global",
    toScope: "project",
    from: currentFormat,
    to: targetFormat,
    uuid: store.uuid,
    storeDir: projMemDir,
    activeCount: activeEntries.length,
    archivedCount: archivedEntries.length,
    sourceAction,
    backupDir,
    gitignoreUpdated,
    cleaned: sourceAction === "deleted" ? 1 : 0,
    checkResult,
  }
}

export function cleanUnusedStorage(root, { dryRun = false, force = false, env } = {}) {
  const store = resolveStoreContext(root, { env })
  if (store.scope === "none" || !store.storeDir || !fs.existsSync(store.storeDir)) {
    throw new Error("未找到已初始化的记忆存储目录，请先运行 uni-memory init")
  }
  const dir = store.storeDir
  const cfgRes = loadConfig(store)
  if (cfgRes.errors.length) {
    throw new Error(`config.json 存在错误：${cfgRes.errors.join("；")}`)
  }
  const storage = cfgRes.config.storage
  const targets = []
  const sqlTarget = sqliteTargetFor(store)
  const dbFile = sqliteDbPath(sqlTarget)

  if (storage === "sqlite") {
    if (!fs.existsSync(dbFile) && !force) {
      throw new Error(
        `未找到 ${formatStorePath(store, dbFile)}，已拒绝清理旧 Markdown 文件以防数据丢失（如需强制执行请传 --force）`,
      )
    }
    for (const entry of readMarkdownEntries(store)) {
      targets.push({ path: entry.file, relPath: formatStorePath(store, entry.file), kind: "file" })
    }
    for (const genFile of [path.join(dir, INDEX_NAME), path.join(dir, HISTORY_NAME)]) {
      if (fs.existsSync(genFile)) {
        targets.push({ path: genFile, relPath: formatStorePath(store, genFile), kind: "file" })
      }
    }
    const archiveRoot = path.join(dir, ARCHIVE_DIR)
    if (fs.existsSync(archiveRoot)) {
      targets.push({ path: archiveRoot, relPath: formatStorePath(store, archiveRoot), kind: "dir" })
    }
  } else {
    const dbFiles = ["", "-wal", "-shm"]
      .map((suffix) => `${dbFile}${suffix}`)
      .filter((f) => fs.existsSync(f))
    if (dbFiles.length > 0 && !force) {
      const hasMd = readMarkdownEntries(store).length > 0 || readMarkdownArchivedEntries(store).length > 0
      const hasDbEntries =
        fs.existsSync(dbFile) &&
        supportsSqlite() &&
        sqliteListEntries(sqlTarget, { includeArchived: true }).length > 0
      if (!hasMd && hasDbEntries) {
        throw new Error(
          "当前为 markdown 模式但尚无任何 .md 记忆，而 memory.db 中仍有数据；为防误删请先迁移或传 --force 强制清理",
        )
      }
    }
    for (const f of dbFiles) {
      targets.push({ path: f, relPath: formatStorePath(store, f), kind: "file" })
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
    scope: store.scope,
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
  if (args.to === true) die("选项 --to 缺少目标后端参数（sqlite | markdown）")
  if (args.scope === true) die("选项 --scope 缺少作用域参数（global | project）")
  const target = args.to ? String(args.to) : ""
  const targetScope = args.scope ? String(args.scope) : ""
  if (!target && !targetScope) {
    die("缺少迁移目标，例如：migrate --to sqlite 或 migrate --scope global [--to sqlite]")
  }

  let res
  try {
    res = migrateStorage(root, {
      to: target || undefined,
      scope: targetScope || undefined,
      force: Boolean(args.force),
      clean: Boolean(args.clean),
      keepSource: Boolean(args["keep-source"]),
      trackDb: Boolean(args["track-db"]),
      name: args.name && args.name !== true ? String(args.name) : undefined,
    })
  } catch (err) {
    die(err.message || String(err))
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          fromScope: res.fromScope,
          toScope: res.toScope,
          from: res.from,
          to: res.to,
          uuid: res.uuid || null,
          storeDir: res.storeDir || null,
          activeCount: res.activeCount,
          archivedCount: res.archivedCount,
          sourceAction: res.sourceAction || null,
          backupDir: res.backupDir || null,
          hadGitTrackedFiles: Boolean(res.hadGitTrackedFiles),
          cleaned: res.cleaned,
          checkErrors: res.checkResult ? res.checkResult.errors : [],
        },
        null,
        2,
      ),
    )
    return
  }

  const label =
    res.fromScope !== res.toScope
      ? `${res.fromScope}/${res.from} -> ${res.toScope}/${res.to}`
      : `${res.from} -> ${res.to}`
  ok(`迁移完成（${label}）：活跃记忆 ${res.activeCount} 条，归档记忆 ${res.archivedCount} 条`)

  if (res.fromScope !== res.toScope) {
    if (res.toScope === "global") {
      console.log(`ℹ 全局存储路径：${res.storeDir}（UUID: ${res.uuid}）`)
      if (res.sourceAction === "backed-up" && res.backupDir) {
        console.log(`ℹ 原 docs/memory/ 已移至备份目录：${res.backupDir}（全局存储已立即生效）`)
      } else if (res.sourceAction === "kept") {
        warn("已按 --keep-source 保留原 docs/memory/；注意项目级优先规则，移除 docs/memory/ 后全局存储才会生效")
      } else if (res.sourceAction === "deleted") {
        console.log("ℹ 已按 --clean 删除原 docs/memory/ 目录")
      }
      if (res.hadGitTrackedFiles && res.sourceAction !== "kept") {
        warn("原 docs/memory/ 中包含 Git 追踪文件，请检查 git status 并提交删除改动")
      }
    } else {
      console.log(`ℹ 项目级存储路径：${res.storeDir}（已生成 RULES.md 并剥离本机绑定路径）`)
      if (res.to === "sqlite" && !args["track-db"]) {
        console.log("ℹ 已确保 docs/memory/.gitignore 忽略 memory.db*")
      }
      if (res.sourceAction === "kept-backup" && res.backupDir) {
        console.log(`ℹ 原全局存储已保留作为备份：${res.backupDir}（UUID: ${res.uuid}）`)
      } else if (res.sourceAction === "deleted") {
        console.log(`ℹ 已按 --clean 清理原全局存储目录并从 registry.json 注销（UUID: ${res.uuid}）`)
      }
    }
  } else if (res.to === "sqlite") {
    if (res.scope === "project" && !args["track-db"]) {
      console.log("ℹ 已确保 docs/memory/.gitignore 忽略 memory.db*")
    }
    if (!args.clean) {
      console.log("ℹ 原有 Markdown 文件已保留作为备份；验证无误后可运行 uni-memory clean 清理。")
    }
  } else {
    if (res.checkResult && res.checkResult.errors.length > 0) {
      for (const err of res.checkResult.errors) warn(`导出校验错误：${err}`)
    }
    if (!args.clean) {
      console.log("ℹ 原有 memory.db 已保留作为备份；验证无误后可运行 uni-memory clean 清理。")
    }
  }

  for (const msg of formatProjectLegacyHookWarnings(detectLegacyHooks(root, { scope: "project" }), root)) {
    warn(msg)
  }
}

export function getMemoryStatus(root, { env, checkShadowedGlobal = true } = {}) {
  // 快速探针路径：仅检查目录与 config.json，绝不加载 node:sqlite
  const store = resolveMemoryStore(root, { env, autoBind: false, checkShadowedGlobal })
  const initialized = store.scope !== "none"
  const storage = initialized ? loadConfig(store).config.storage : null
  const shadowedGlobal = store.shadowedGlobal
    ? {
        uuid: store.shadowedGlobal.uuid,
        name: store.shadowedGlobal.meta?.name || "unnamed",
        storeDir: store.shadowedGlobal.dir,
      }
    : null
  return {
    initialized,
    scope: store.scope,
    storage,
    projectRoot: store.projectRoot,
    storeDir: store.storeDir,
    uuid: store.uuid,
    name: store.meta?.name || null,
    matchedBy: store.matchedBy,
    shadowedGlobal,
  }
}

export function listGlobalProjects({ env } = {}) {
  const storeDir = getGlobalStoreDir(env)
  const { registry } = readRegistry(env, { autoRebuild: true })
  const items = []
  for (const raw of Object.values(registry.projects || {})) {
    const meta = normalizeProjectMeta(raw)
    if (!meta) continue
    const dir = globalProjectDir(meta.uuid, env)
    if (!fs.existsSync(dir)) continue

    const fakeStore = {
      scope: "global",
      projectRoot: dir,
      storeDir: dir,
      uuid: meta.uuid,
      meta,
      matchedBy: "uuid",
      shadowedGlobal: null,
    }
    const { config } = loadConfig(fakeStore)
    const storage = config.storage
    let activeCount = 0
    let archivedCount = 0
    let countReadable = true

    if (storage === "sqlite") {
      const dbFile = sqliteDbPath(sqliteTargetFor(fakeStore))
      if (fs.existsSync(dbFile)) {
        if (supportsSqlite()) {
          try {
            activeCount = sqliteListEntries(sqliteTargetFor(fakeStore), { archived: false }).length
            archivedCount = sqliteListEntries(sqliteTargetFor(fakeStore), { archived: true }).length
          } catch {
            countReadable = false
          }
        } else {
          countReadable = false
        }
      }
    } else {
      activeCount = readMarkdownEntries(fakeStore).length
      archivedCount = readMarkdownArchivedEntries(fakeStore).length
    }

    items.push({
      uuid: meta.uuid,
      name: meta.name,
      storage,
      dir,
      activeCount: countReadable ? activeCount : null,
      archivedCount: countReadable ? archivedCount : null,
      totalCount: countReadable ? activeCount + archivedCount : null,
      gitCommonDirs: meta.gitCommonDirs,
      remoteUrls: meta.remoteUrls,
      paths: meta.paths,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    })
  }

  items.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")) || a.uuid.localeCompare(b.uuid))
  return { storeDir, total: items.length, projects: items }
}

function collectPathsToUnbind(absRoot, identity, existing) {
  const drop = new Set()
  if (identity.rootPath) drop.add(identity.rootPath)
  if (existing?.matchedPath) drop.add(existing.matchedPath)
  if (identity.isGit) {
    for (const wtPath of listGitWorktreePaths(absRoot)) {
      drop.add(wtPath)
    }
  }
  return drop
}

export function bindGlobalProject(root, prefix, { env, force = false } = {}) {
  const cleanPrefix = String(prefix || "").trim()
  if (!cleanPrefix) {
    throw new Error("缺少全局项目 UUID 或前缀，例如：uni-memory bind <uuid-or-prefix>")
  }

  const { match, candidates } = findGlobalProjectByPrefix(cleanPrefix, env)
  if (candidates.length === 0) {
    throw new Error(`未找到匹配前缀 "${cleanPrefix}" 的全局项目（运行 uni-memory projects 查看可用列表）`)
  }
  if (candidates.length > 1) {
    const lines = candidates.map((c) => `  - ${c.uuid} (${c.name})`).join("\n")
    throw new Error(`前缀 "${cleanPrefix}" 匹配到多个全局项目，请提供更长的前缀：\n${lines}`)
  }

  const targetMeta = readProjectMeta(match.uuid, env) || match
  const absRoot = path.resolve(root)
  const projMemDir = projectMemoryDir(absRoot)
  const hasProjectDir = fs.existsSync(projMemDir) && fs.statSync(projMemDir).isDirectory()
  if (hasProjectDir && !force) {
    throw new Error(
      `当前项目已存在项目级存储（docs/memory/），项目级优先会遮蔽全局绑定。如需迁移请运行 uni-memory migrate --scope global；若确认仅添加全局绑定请传 --force`,
    )
  }

  const identity = getProjectIdentity(absRoot)
  const existing = lookupGlobalMatch(absRoot, { env, autoBind: false, identity })
  if (existing && existing.uuid !== targetMeta.uuid) {
    if (!force) {
      throw new Error(
        `当前项目已绑定到全局项目 ${existing.uuid}（${existing.meta?.name || "unnamed"}）。如需改绑请先运行 uni-memory unbind，或传 --force 强制重绑`,
      )
    }
    // 强制重绑时清理旧项目中对当前仓库及所有关联 worktree 的绑定，避免双键冲突或旧 worktree 自动写回
    const oldMeta = readProjectMeta(existing.uuid, env) || existing.meta
    const dropPaths = collectPathsToUnbind(absRoot, identity, existing)
    const cleanedOld = {
      ...oldMeta,
      gitCommonDirs: (oldMeta.gitCommonDirs || []).filter((d) => d !== identity.gitCommonDir),
      remoteUrls: (oldMeta.remoteUrls || []).filter((u) => u !== identity.remoteUrl),
      paths: (oldMeta.paths || []).filter((p) => !dropPaths.has(p)),
    }
    saveProjectMetaAndSyncRegistry(cleanedOld, env)
  }

  const nextMeta = {
    ...targetMeta,
    gitCommonDirs: [...(targetMeta.gitCommonDirs || []), ...(identity.gitCommonDir ? [identity.gitCommonDir] : [])],
    remoteUrls: [...(targetMeta.remoteUrls || []), ...(identity.remoteUrl ? [identity.remoteUrl] : [])],
    paths: [...(targetMeta.paths || []), identity.rootPath],
  }
  const saved = saveProjectMetaAndSyncRegistry(nextMeta, env)
  return {
    uuid: saved.uuid,
    name: saved.name,
    dir: globalProjectDir(saved.uuid, env),
    meta: saved,
    hasProjectDir,
    replacedUuid: existing && existing.uuid !== saved.uuid ? existing.uuid : null,
  }
}

export function unbindGlobalProject(root, { env } = {}) {
  const absRoot = path.resolve(root)
  const identity = getProjectIdentity(absRoot)
  const existing = lookupGlobalMatch(absRoot, { env, autoBind: false, identity })
  if (!existing) {
    const hasProjectDir = fs.existsSync(projectMemoryDir(absRoot))
    throw new Error(
      hasProjectDir
        ? "当前项目使用的是项目级 docs/memory/，未绑定全局记忆库"
        : "当前目录未绑定任何全局记忆库",
    )
  }

  const currentMeta = readProjectMeta(existing.uuid, env) || existing.meta
  const dropPaths = collectPathsToUnbind(absRoot, identity, existing)
  const nextMeta = {
    ...currentMeta,
    gitCommonDirs: (currentMeta.gitCommonDirs || []).filter((d) => d !== identity.gitCommonDir),
    remoteUrls: (currentMeta.remoteUrls || []).filter((u) => u !== identity.remoteUrl),
    paths: (currentMeta.paths || []).filter((p) => !dropPaths.has(p)),
  }
  const saved = saveProjectMetaAndSyncRegistry(nextMeta, env)
  return {
    uuid: saved.uuid,
    name: saved.name,
    dir: globalProjectDir(saved.uuid, env),
    meta: saved,
  }
}

// 门控探针四态：退出码与输出 token 双重可判定，避免把“不在项目内/后端不可用”误当成“未初始化”
const PROBE_EXIT = { ok: 0, uninitialized: 1, "no-project": 2, unavailable: 3 }

function probeStatus(status, nodeVersion = String(process.versions.node || "unknown"), { homeDir } = {}) {
  if (status.initialized) {
    if (status.storage === "sqlite" && !supportsSqlite(nodeVersion)) {
      return { reason: "unavailable", probe: `unavailable:sqlite:node-${nodeVersion}` }
    }
    const label =
      status.scope === "global" ? `global:${status.storage}:${status.uuid}` : `project:${status.storage}`
    return { reason: "ok", probe: label }
  }
  if (hasProjectMarkers(status.projectRoot, { homeDir })) return { reason: "uninitialized", probe: "uninitialized" }
  return { reason: "no-project", probe: "no-project" }
}

function cmdStatus(root, args) {
  const status = getMemoryStatus(root, { checkShadowedGlobal: !args.check })
  const nodeVersion = String(process.versions.node || "unknown")
  // home 用与 resolveEnv 同一套解析，保证“项目根判定”和“家目录判定”不会各算各的
  const { reason, probe } = probeStatus(status, nodeVersion, { homeDir: resolveHomeDir() })
  const usable = reason === "ok"

  if (args.json) {
    console.log(JSON.stringify({ ...status, probe, reason, usable, nodeVersion }, null, 2))
    if (args.check && !usable) process.exit(PROBE_EXIT[reason] || 1)
    return
  }

  if (args.check) {
    console.log(probe)
    if (reason === "no-project") {
      console.error(`ℹ 当前目录不在任何项目内（无 .git / docs/memory）：${status.projectRoot}`)
      console.error("  项目在别的路径时请加 --root <项目根> 重跑，不要据此判定“未初始化”。")
    } else if (reason === "unavailable") {
      const where = status.uuid ? `${status.scope}:${status.uuid}` : status.scope
      console.error(`⚠ 已初始化（${where}），但当前 Node v${nodeVersion} 无法读写 SQLite 记忆。`)
      console.error("  已尝试自动切换到本机更高版本 Node 但没找到；请安装 Node >= 22.5，或设置 UNI_MEMORY_NODE 指向一个 22.5+ 的可执行文件。")
      console.error("  本次检索失败不等于“无可复用记忆”。")
    }
    if (!usable) process.exit(PROBE_EXIT[reason] || 1)
    return
  }

  if (!status.initialized) {
    if (reason === "no-project") {
      console.log("当前目录不在任何项目内（未找到 .git / docs/memory），未初始化 uni-memory。")
      console.log("请在项目根目录执行，或加 --root <项目根>；不需要记忆的目录无需处理。")
    } else {
      console.log("当前项目未初始化 uni-memory（scope: none）。")
      console.log("运行 `uni-memory init`（项目级）或 `uni-memory init --scope global`（全局级）启用记忆。")
    }
    return
  }

  console.log("uni-memory 状态")
  console.log(`- 生效作用域：${status.scope}`)
  console.log(`- 存储后端：${status.storage}`)
  if (status.uuid) {
    console.log(`- 全局 UUID：${status.uuid}${status.name ? `（${status.name}）` : ""}`)
  }
  console.log(`- 存储路径：${status.storeDir}`)
  if (status.matchedBy) {
    console.log(`- 识别方式：${status.matchedBy}`)
  }
  if (status.shadowedGlobal) {
    warn(
      `检测到项目级 docs/memory/ 与全局记忆并存：当前优先使用项目级 docs/memory/，全局项目 ${status.shadowedGlobal.uuid}（${status.shadowedGlobal.name}）处于被遮蔽状态。`,
    )
  }
  if (reason === "unavailable") {
    warn(
      `当前 Node v${nodeVersion} 低于 SQLite 后端所需的 22.5，且未找到可自动切换的更高版本；检索与写入都会失败，请安装 Node >= 22.5 或设置 UNI_MEMORY_NODE。`,
    )
  }
}

function cmdProjects(args) {
  const result = listGlobalProjects()
  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (!result.projects.length) {
    console.log(`全局记忆目录（${result.storeDir}）下暂无项目。`)
    return
  }

  console.log(`全局记忆项目共 ${result.total} 个（${result.storeDir}）：`)
  for (const p of result.projects) {
    const countLabel =
      p.totalCount === null
        ? "记忆数不可读（需 Node >= 22.5）"
        : `记忆 ${p.activeCount} 条${p.archivedCount ? `（归档 ${p.archivedCount}）` : ""}`
    console.log(`\n- ${p.uuid}  ${p.name}`)
    console.log(`  后端：${p.storage} · ${countLabel} · 更新：${p.updatedAt || "—"}`)
    if (p.remoteUrls.length) console.log(`  remote：${p.remoteUrls.join(", ")}`)
    if (p.paths.length) console.log(`  路径：${p.paths.join(", ")}`)
  }
}

function cmdBind(root, args) {
  const prefix = args._[0]
  if (!prefix) die("缺少全局项目 UUID 或前缀，例如：uni-memory bind <uuid-or-prefix> [--force]")
  let res
  try {
    res = bindGlobalProject(root, prefix, { force: Boolean(args.force) })
  } catch (err) {
    die(err.message || String(err))
  }
  ok(`已绑定到全局项目：${res.uuid}（${res.name}）`)
  console.log(`  存储路径：${res.dir}`)
  if (res.replacedUuid) {
    console.log(`ℹ 已同时解除原绑定：${res.replacedUuid}`)
  }
  if (res.hasProjectDir) {
    warn("当前项目仍存在 docs/memory/（项目级优先），如需切换到全局存储请运行 uni-memory migrate --scope global")
  }
}

export function renameGlobalProject(root, newName, { uuid, env } = {}) {
  const cleanName = String(newName ?? "").replace(/\s+/g, " ").trim()
  if (!cleanName) {
    throw new Error("新项目名不能为空，例如：uni-memory rename <新项目名>")
  }

  let targetMeta
  if (uuid) {
    const cleanPrefix = String(uuid).trim()
    const { match, candidates } = findGlobalProjectByPrefix(cleanPrefix, env)
    if (candidates.length === 0) {
      throw new Error(`未找到匹配前缀 "${cleanPrefix}" 的全局项目（运行 uni-memory projects 查看可用列表）`)
    }
    if (candidates.length > 1) {
      const lines = candidates.map((c) => `  - ${c.uuid} (${c.name})`).join("\n")
      throw new Error(`前缀 "${cleanPrefix}" 匹配到多个全局项目，请提供更长的前缀：\n${lines}`)
    }
    targetMeta = readProjectMeta(match.uuid, env) || match
  } else {
    const store = resolveMemoryStore(root, { env, autoBind: false, checkShadowedGlobal: false })
    if (store.scope === "project") {
      throw new Error(
        "当前项目使用的是项目级 docs/memory/，仅全局记忆项目支持修改项目名（如需修改指定全局项目请传 --uuid <前缀>）",
      )
    }
    if (store.scope === "none" || !store.uuid) {
      throw new Error("当前目录未绑定任何全局记忆库（运行 uni-memory projects 查看列表，或传 --uuid <前缀> 指定项目）")
    }
    targetMeta = readProjectMeta(store.uuid, env) || store.meta
  }

  const oldName = targetMeta.name
  const dir = globalProjectDir(targetMeta.uuid, env)
  if (oldName === cleanName) {
    return { uuid: targetMeta.uuid, oldName, name: cleanName, changed: false, dir, meta: targetMeta }
  }

  const saved = saveProjectMetaAndSyncRegistry({ ...targetMeta, name: cleanName }, env)
  return { uuid: saved.uuid, oldName, name: saved.name, changed: true, dir, meta: saved }
}

function cmdUnbind(root) {
  let res
  try {
    res = unbindGlobalProject(root)
  } catch (err) {
    die(err.message || String(err))
  }
  ok(`已解除当前目录与全局项目 ${res.uuid}（${res.name}）的绑定`)
  console.log(`ℹ 全局记忆数据仍完整保留在：${res.dir}（随时可用 uni-memory bind ${res.uuid.slice(0, 8)} 重绑）`)
}

function cmdRename(root, args) {
  const newName = args._.join(" ").trim()
  if (!newName) die("缺少新项目名，例如：uni-memory rename <新项目名> [--uuid <前缀>]")
  if (args.uuid === true) die("选项 --uuid 缺少前缀参数")

  let res
  try {
    res = renameGlobalProject(root, newName, { uuid: args.uuid || undefined })
  } catch (err) {
    die(err.message || String(err))
  }

  if (!res.changed) {
    ok(`全局项目名称未变化：${res.name}（${res.uuid}）`)
    return
  }
  ok(`已修改全局项目名称：${res.oldName} -> ${res.name}（${res.uuid}）`)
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
  "status",
  "projects",
  "bind",
  "unbind",
  "rename",
  "migrate",
  "clean",
])

export function runMemoryCommand(command, rawArgs = []) {
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    usage()
    return
  }

  const args = parseArgs(rawArgs)
  if (command === "projects") {
    cmdProjects(args)
    return
  }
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
    case "status":
      cmdStatus(root, args)
      return
    case "bind":
      cmdBind(root, args)
      return
    case "unbind":
      cmdUnbind(root)
      return
    case "rename":
      cmdRename(root, args)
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
