import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

export const SQLITE_DB_NAME = "memory.db"
export const SQLITE_MIN_NODE = "22.5.0"
export const SQLITE_SCHEMA_VERSION = "1"

let cachedSqliteModule = null

export function resolveSqliteTarget(target, options = {}) {
  const storageScope =
    options.storageScope ||
    (options.scope === "global" || options.scope === "project" ? options.scope : null) ||
    (target && typeof target === "object" && (target.scope === "global" || target.scope === "project")
      ? target.scope
      : "project")

  if (target && typeof target === "object") {
    const dbFile =
      options.dbFile ||
      target.dbFile ||
      (options.storeDir
        ? path.join(options.storeDir, SQLITE_DB_NAME)
        : target.storeDir
          ? path.join(target.storeDir, SQLITE_DB_NAME)
          : path.join(target.projectRoot || target.root, "docs", "memory", SQLITE_DB_NAME))
    return { dbFile, scope: storageScope }
  }

  const dbFile =
    options.dbFile ||
    (options.storeDir
      ? path.join(options.storeDir, SQLITE_DB_NAME)
      : path.join(target, "docs", "memory", SQLITE_DB_NAME))
  return { dbFile, scope: storageScope }
}

export function sqliteDbPath(target, options = {}) {
  return resolveSqliteTarget(target, options).dbFile
}

export function supportsSqlite(version = process.versions.node) {
  const match = String(version || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 22 || (major === 22 && minor >= 5)
}

export function assertSqliteSupported(version = process.versions.node) {
  if (!supportsSqlite(version)) {
    const label = String(version || "unknown").replace(/^v/i, "")
    throw new Error(
      `SQLite 存储模式需要 Node.js >= 22.5（当前版本：v${label}）。请升级 Node.js，或在 docs/memory/config.json 中改用 "storage": "markdown"。`,
    )
  }
}

export function loadNodeSqlite(version = process.versions.node) {
  assertSqliteSupported(version)
  if (cachedSqliteModule) return cachedSqliteModule

  // 仅在首次加载内置 node:sqlite 时抑制该实验特性告警，避免污染 stderr 与脚本输出
  const origEmitWarning = process.emitWarning
  process.emitWarning = function filteredEmitWarning(warning, ...args) {
    const name = typeof args[0] === "string" ? args[0] : args[0]?.type || warning?.name || ""
    const msg = typeof warning === "string" ? warning : warning?.message || ""
    if (name === "ExperimentalWarning" && /SQLite/i.test(msg)) return
    return origEmitWarning.call(this, warning, ...args)
  }
  try {
    const req = createRequire(import.meta.url)
    cachedSqliteModule = req("node:sqlite")
    return cachedSqliteModule
  } finally {
    process.emitWarning = origEmitWarning
  }
}

function normalizeSourceForIndex(source) {
  return String(source || "")
    .trim()
    .replace(/#L\d+(?:-L?\d+)?$/i, "")
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .trim()
}

function splitCamel(word) {
  return word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s_./:-]+/)
    .filter((part) => part.length >= 2)
}

// 预分词生成空格分隔 token 串，弥补 SQLite FTS5 原生 unicode61/trigram 无法匹配中文 2 字词的缺陷
export function buildFtsTokens(text) {
  const raw = String(text || "").normalize("NFKC")
  if (!raw.trim()) return ""
  const out = []

  for (const segment of raw.split(/\s+/).filter(Boolean)) {
    for (const match of segment.matchAll(/[A-Za-z0-9][A-Za-z0-9_./:-]*/g)) {
      const token = match[0]
      const lower = token.toLowerCase()
      out.push(lower)
      for (const sub of splitCamel(token)) {
        if (sub !== lower) out.push(sub)
      }
    }
    for (const match of segment.matchAll(/\p{Script=Han}+/gu)) {
      const han = match[0]
      out.push(han)
      if (han.length >= 2) {
        for (let i = 0; i <= han.length - 2; i += 1) {
          out.push(han.slice(i, i + 2))
        }
      }
    }
  }

  return out.join(" ")
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id              TEXT PRIMARY KEY,
      title           TEXT NOT NULL,
      type            TEXT NOT NULL,
      status          TEXT NOT NULL,
      scope           TEXT NOT NULL,
      created         TEXT NOT NULL,
      updated         TEXT NOT NULL,
      confidence      TEXT NOT NULL,
      superseded_by   TEXT NOT NULL DEFAULT '',
      pinned          INTEGER NOT NULL DEFAULT 0,
      verified_commit TEXT NOT NULL DEFAULT '',
      body            TEXT NOT NULL DEFAULT '',
      conclusion      TEXT NOT NULL DEFAULT '',
      boundary        TEXT NOT NULL DEFAULT '',
      archived        INTEGER NOT NULL DEFAULT 0,
      archive_month   TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_memories_status_archived ON memories(archived, status);
    CREATE INDEX IF NOT EXISTS idx_memories_type_scope ON memories(type, scope);
    CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated DESC);

    CREATE TABLE IF NOT EXISTS memory_tags (
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      tag       TEXT NOT NULL,
      tag_lower TEXT NOT NULL,
      PRIMARY KEY (memory_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_tags_lower ON memory_tags(tag_lower);

    CREATE TABLE IF NOT EXISTS memory_sources (
      memory_id         TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      source            TEXT NOT NULL,
      normalized_source TEXT NOT NULL,
      PRIMARY KEY (memory_id, source)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_sources_norm ON memory_sources(normalized_source);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      memory_id      UNINDEXED,
      title_tokens,
      tags_tokens,
      scope_tokens,
      sources_tokens,
      body_tokens,
      tokenize = 'unicode61'
    );
  `)

  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(SQLITE_SCHEMA_VERSION)
}

export function openSqliteDatabase(dbFile, options = {}) {
  const { createDir = true, nodeVersion = process.versions.node, scope = "project" } = options
  const { DatabaseSync } = loadNodeSqlite(nodeVersion)
  if (createDir) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  }
  const db = new DatabaseSync(dbFile)
  try {
    if (scope === "global") {
      // 必须先设置 busy_timeout，避免多工作树并发打开时 PRAGMA journal_mode = WAL 立即报 SQLITE_BUSY
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")
      const currentMode = String(db.prepare("PRAGMA journal_mode").get()?.journal_mode || "").toLowerCase()
      if (currentMode !== "wal") {
        db.exec("PRAGMA journal_mode = WAL;")
      }
    } else {
      db.exec("PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE;")
    }
    const hasSchema = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'")
      .get()
    if (!hasSchema) {
      ensureSchema(db)
    }
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // ignore close failure
    }
    throw error
  }
}

export function withSqliteDatabase(target, fn, options = {}) {
  const resolved = resolveSqliteTarget(target, options)
  const db = openSqliteDatabase(resolved.dbFile, { ...options, scope: resolved.scope })
  try {
    return fn(db, resolved.dbFile)
  } finally {
    db.close()
  }
}

export function initSqliteDb(target, options = {}) {
  return withSqliteDatabase(target, (_db, dbFile) => dbFile, options)
}

function runTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // 事务已被 SQLite 自动回滚时忽略二次回滚报错
    }
    throw error
  }
}

function hydrateRows(db, rows, dbFile) {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const placeholders = ids.map(() => "?").join(", ")

  const tagMap = new Map()
  for (const row of db.prepare(`SELECT memory_id, tag FROM memory_tags WHERE memory_id IN (${placeholders}) ORDER BY rowid`).all(...ids)) {
    if (!tagMap.has(row.memory_id)) tagMap.set(row.memory_id, [])
    tagMap.get(row.memory_id).push(row.tag)
  }

  const sourceMap = new Map()
  for (const row of db.prepare(`SELECT memory_id, source FROM memory_sources WHERE memory_id IN (${placeholders}) ORDER BY rowid`).all(...ids)) {
    if (!sourceMap.has(row.memory_id)) sourceMap.set(row.memory_id, [])
    sourceMap.get(row.memory_id).push(row.source)
  }

  return rows.map((row) => {
    const tags = tagMap.get(row.id) || []
    const sources = sourceMap.get(row.id) || []
    const pinned = Boolean(row.pinned)
    const archived = Boolean(row.archived)
    const data = {
      id: row.id,
      title: row.title,
      type: row.type,
      status: row.status,
      scope: row.scope,
      tags,
      sources,
      created: row.created,
      updated: row.updated,
      confidence: row.confidence,
      ...(row.superseded_by ? { superseded_by: row.superseded_by } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(row.verified_commit ? { verified_commit: row.verified_commit } : {}),
    }
    const text = [
      row.title,
      row.scope,
      tags.join(" "),
      sources.join(" "),
      row.body,
    ].join("\n")

    return {
      file: dbFile,
      name: row.id,
      base: row.id,
      archived,
      archive_month: row.archive_month || "",
      text,
      data,
      body: row.body || "",
      id: row.id,
      title: row.title,
      type: row.type,
      status: row.status,
      scope: row.scope,
      tags,
      sources,
      created: row.created,
      updated: row.updated,
      confidence: row.confidence,
      superseded_by: row.superseded_by || "",
      pinned,
      verified_commit: row.verified_commit || "",
      conclusion: row.conclusion || "",
      boundary: row.boundary || "",
    }
  })
}

function upsertEntryInTx(db, entry) {
  const tags = Array.isArray(entry.tags) ? entry.tags.map((t) => String(t).trim()).filter(Boolean) : []
  const sources = Array.isArray(entry.sources) ? entry.sources.map((s) => String(s).trim()).filter(Boolean) : []
  const uniqueTags = [...new Set(tags)]
  const uniqueSources = [...new Set(sources)]

  db.prepare(`
    INSERT INTO memories (
      id, title, type, status, scope, created, updated, confidence,
      superseded_by, pinned, verified_commit, body, conclusion, boundary,
      archived, archive_month
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      type = excluded.type,
      status = excluded.status,
      scope = excluded.scope,
      created = excluded.created,
      updated = excluded.updated,
      confidence = excluded.confidence,
      superseded_by = excluded.superseded_by,
      pinned = excluded.pinned,
      verified_commit = excluded.verified_commit,
      body = excluded.body,
      conclusion = excluded.conclusion,
      boundary = excluded.boundary,
      archived = excluded.archived,
      archive_month = excluded.archive_month
  `).run(
    String(entry.id),
    String(entry.title ?? ""),
    String(entry.type ?? "unknown"),
    String(entry.status ?? "active"),
    String(entry.scope ?? "general"),
    String(entry.created ?? ""),
    String(entry.updated ?? entry.created ?? ""),
    String(entry.confidence ?? "medium"),
    String(entry.superseded_by ?? ""),
    entry.pinned ? 1 : 0,
    String(entry.verified_commit ?? ""),
    String(entry.body ?? ""),
    String(entry.conclusion ?? ""),
    String(entry.boundary ?? ""),
    entry.archived ? 1 : 0,
    String(entry.archive_month ?? ""),
  )

  db.prepare("DELETE FROM memory_tags WHERE memory_id = ?").run(entry.id)
  const insertTag = db.prepare("INSERT INTO memory_tags (memory_id, tag, tag_lower) VALUES (?, ?, ?)")
  for (const tag of uniqueTags) {
    insertTag.run(entry.id, tag, tag.toLowerCase())
  }

  db.prepare("DELETE FROM memory_sources WHERE memory_id = ?").run(entry.id)
  const insertSource = db.prepare(
    "INSERT INTO memory_sources (memory_id, source, normalized_source) VALUES (?, ?, ?)",
  )
  for (const source of uniqueSources) {
    insertSource.run(entry.id, source, normalizeSourceForIndex(source).toLowerCase())
  }

  db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(entry.id)
  db.prepare(`
    INSERT INTO memories_fts (
      memory_id, title_tokens, tags_tokens, scope_tokens, sources_tokens, body_tokens
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    entry.id,
    buildFtsTokens(`${entry.title ?? ""} ${entry.id ?? ""}`),
    buildFtsTokens(uniqueTags.join(" ")),
    buildFtsTokens(`${entry.type ?? ""} ${entry.scope ?? ""}`),
    buildFtsTokens(uniqueSources.join(" ")),
    buildFtsTokens(entry.body ?? ""),
  )
}

export function sqliteListEntries(target, { archived = false, includeArchived = false } = {}) {
  const dbFile = sqliteDbPath(target)
  if (!fs.existsSync(dbFile)) {
    assertSqliteSupported()
    return []
  }
  return withSqliteDatabase(target, (db, file) => {
    const sql = includeArchived
      ? "SELECT * FROM memories ORDER BY id ASC"
      : "SELECT * FROM memories WHERE archived = ? ORDER BY id ASC"
    const rows = includeArchived ? db.prepare(sql).all() : db.prepare(sql).all(archived ? 1 : 0)
    return hydrateRows(db, rows, file)
  })
}

export function sqliteGetEntry(target, rawId, { includeArchived = true } = {}) {
  const id = String(rawId || "").trim().replace(/\.md$/, "")
  if (!id) return null
  const dbFile = sqliteDbPath(target)
  if (!fs.existsSync(dbFile)) {
    assertSqliteSupported()
    return null
  }
  return withSqliteDatabase(target, (db, file) => {
    const sql = includeArchived
      ? "SELECT * FROM memories WHERE id = ?"
      : "SELECT * FROM memories WHERE id = ? AND archived = 0"
    const row = db.prepare(sql).get(id)
    if (!row) return null
    return hydrateRows(db, [row], file)[0] || null
  })
}

export function sqliteUpsertEntry(target, entry) {
  return withSqliteDatabase(target, (db) => {
    runTransaction(db, () => {
      upsertEntryInTx(db, entry)
    })
  })
}

export function sqliteUpsertMany(target, entries, { replace = false } = {}) {
  return withSqliteDatabase(target, (db) => {
    runTransaction(db, () => {
      if (replace) {
        db.exec("DELETE FROM memories_fts; DELETE FROM memory_tags; DELETE FROM memory_sources; DELETE FROM memories;")
      }
      for (const entry of entries) {
        upsertEntryInTx(db, entry)
      }
    })
  })
}

export function sqliteDeleteEntry(target, rawId) {
  const id = String(rawId || "").trim().replace(/\.md$/, "")
  if (!id) return false
  return withSqliteDatabase(target, (db) => {
    return runTransaction(db, () => {
      db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id)
      const res = db.prepare("DELETE FROM memories WHERE id = ?").run(id)
      return Number(res.changes || 0) > 0
    })
  })
}

export function sqliteArchiveEntries(target, items) {
  if (!items.length) return 0
  return withSqliteDatabase(target, (db) => {
    return runTransaction(db, () => {
      const stmt = db.prepare("UPDATE memories SET archived = 1, archive_month = ? WHERE id = ?")
      let changed = 0
      for (const item of items) {
        const res = stmt.run(String(item.archiveMonth || ""), String(item.id))
        changed += Number(res.changes || 0)
      }
      return changed
    })
  })
}

export function sqliteDbSizeBytes(target) {
  const dbFile = sqliteDbPath(target)
  if (!fs.existsSync(dbFile)) return 0
  return fs.statSync(dbFile).size
}

const CONFIDENCE_WEIGHT = { high: 1.25, medium: 1.0, low: 0.75 }
const STATUS_WEIGHT = { active: 1.0, stale: 0.6, draft: 0.5, superseded: 0.35 }

function escapeFtsTerm(term) {
  return `"${String(term).replaceAll('"', '""')}"`
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, "\\$&")
}

function findBestSnippet(entry, needles) {
  for (const raw of (entry.body || "").split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("<!--") || trimmed.startsWith("#")) continue
    const lower = trimmed.normalize("NFKC").toLowerCase()
    if (needles.some((needle) => lower.includes(needle))) {
      return trimmed.slice(0, 160)
    }
  }
  return entry.conclusion || ""
}

export function sqliteSearchEntries(target, queryInfo, options = {}) {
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

  const dbFile = sqliteDbPath(target)
  if (!fs.existsSync(dbFile)) {
    assertSqliteSupported()
    return { total: 0, items: [] }
  }

  const ftsTerms = [...new Set([...(queryInfo.phrases || []), ...(queryInfo.units || []).map((u) => u.text)])]
    .map((t) => t.trim())
    .filter(Boolean)
  if (!ftsTerms.length) {
    return { total: 0, items: [] }
  }

  const matchExpr = ftsTerms.map(escapeFtsTerm).join(" OR ")
  const where = ["memories_fts MATCH ?"]
  const params = [matchExpr]

  if (!includeArchive) {
    where.push("m.archived = 0")
  }
  if (!all) {
    if (status) {
      where.push("LOWER(m.status) = ?")
      params.push(status.toLowerCase())
    } else if (includeStale) {
      where.push("m.status IN ('active', 'stale')")
    } else {
      where.push("m.status = 'active'")
    }
  }
  if (type) {
    where.push("LOWER(m.type) = ?")
    params.push(type.toLowerCase())
  }
  if (scope) {
    where.push("LOWER(m.scope) = ?")
    params.push(scope.toLowerCase())
  }
  if (tag) {
    where.push("EXISTS (SELECT 1 FROM memory_tags mt WHERE mt.memory_id = m.id AND mt.tag_lower = ?)")
    params.push(tag.toLowerCase())
  }
  if (file) {
    const normFile = file.toLowerCase()
    const filePrefix = `${escapeLike(normFile)}/%`
    where.push(
      `EXISTS (
        SELECT 1 FROM memory_sources ms
        WHERE ms.memory_id = m.id AND (
          ms.normalized_source = ?
          OR ms.normalized_source LIKE ? ESCAPE '\\'
          OR SUBSTR(?, 1, LENGTH(ms.normalized_source) + 1) = ms.normalized_source || '/'
          OR INSTR(ms.normalized_source, ?) > 0
        )
      )`,
    )
    params.push(normFile, filePrefix, normFile, normFile)
  }

  return withSqliteDatabase(target, (db, dbPath) => {
    const sql = `
      SELECT m.*, bm25(memories_fts, 0.0, 12.0, 8.0, 6.0, 4.0, 2.0) AS fts_rank
      FROM memories_fts
      JOIN memories m ON m.id = memories_fts.memory_id
      WHERE ${where.join(" AND ")}
    `
    const rows = db.prepare(sql).all(...params)
    if (!rows.length) return { total: 0, items: [] }

    const entries = hydrateRows(db, rows, dbPath)
    const primaryUnits = (queryInfo.units || []).filter((u) => u.kind !== "subword")
    const totalPrimary = primaryUnits.length || (queryInfo.units || []).length || 1
    const needles = [...(queryInfo.phrases || []), ...(queryInfo.units || []).map((u) => u.text)]

    const scored = entries.map((entry, idx) => {
      const bm25Raw = Number(rows[idx].fts_rank)
      const bm25Positive = Number.isFinite(bm25Raw) ? Math.max(0.5, -bm25Raw) : 0.5

      const title = entry.title.normalize("NFKC").toLowerCase()
      const tagsText = entry.tags.join(" ").normalize("NFKC").toLowerCase()
      const searchable = `${title} ${tagsText} ${entry.id.toLowerCase()} ${entry.scope.toLowerCase()} ${entry.sources.join(" ").toLowerCase()} ${entry.body.normalize("NFKC").toLowerCase()}`

      const matchedPrimary = primaryUnits.filter((u) => searchable.includes(u.text)).length
      const matchedAny = (queryInfo.units || []).filter((u) => searchable.includes(u.text)).length
      const coverage = Math.min(1, (matchedPrimary || matchedAny) / totalPrimary)

      let phraseBoost = 0
      for (const phrase of queryInfo.phrases || []) {
        if (title.includes(phrase)) phraseBoost += 5
        else if (tagsText.includes(phrase)) phraseBoost += 4
        else if (searchable.includes(phrase)) phraseBoost += 2
      }

      let finalScore = (bm25Positive + phraseBoost + matchedPrimary * 1.5) * (0.55 + 0.45 * coverage)
      finalScore *= CONFIDENCE_WEIGHT[entry.confidence] ?? 0.9
      finalScore *= STATUS_WEIGHT[entry.status] ?? 0.5
      if (entry.pinned && entry.status === "active") finalScore += 4

      return {
        entry,
        score: Number(finalScore.toFixed(3)),
        line: findBestSnippet(entry, needles),
      }
    })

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
  })
}

export function sqliteListActiveEntries(target, { seenIds = [] } = {}) {
  const dbFile = sqliteDbPath(target)
  if (!fs.existsSync(dbFile)) {
    assertSqliteSupported()
    return []
  }
  return withSqliteDatabase(target, (db, file) => {
    const cleanSeen = seenIds.map((id) => String(id)).filter(Boolean)
    if (!cleanSeen.length) {
      const rows = db
        .prepare("SELECT * FROM memories WHERE archived = 0 AND status = 'active' ORDER BY id ASC")
        .all()
      return hydrateRows(db, rows, file)
    }
    const placeholders = cleanSeen.map(() => "?").join(", ")
    const rows = db
      .prepare(`SELECT * FROM memories WHERE archived = 0 AND status = 'active' AND id NOT IN (${placeholders}) ORDER BY id ASC`)
      .all(...cleanSeen)
    return hydrateRows(db, rows, file)
  })
}
