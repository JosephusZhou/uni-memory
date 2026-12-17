import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  assertSqliteSupported,
  buildFtsTokens,
  initSqliteDb,
  sqliteArchiveEntries,
  sqliteDbPath,
  sqliteDeleteEntry,
  sqliteGetEntry,
  sqliteListEntries,
  sqliteUpsertEntry,
  sqliteUpsertMany,
  supportsSqlite,
  withSqliteDatabase,
} from "../src/storage-sqlite.mjs"

const MODULE_URL = new URL("../src/storage-sqlite.mjs", import.meta.url).href
const temps = []

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "um-sqlite-"))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop(), { recursive: true, force: true })
  }
})

describe("SQLite 存储层基础能力与 Node 版本门控", () => {
  it("supportsSqlite 与 assertSqliteSupported 准确判断 Node >= 22.5", () => {
    assert.equal(supportsSqlite("18.20.4"), false)
    assert.equal(supportsSqlite("20.19.0"), false)
    assert.equal(supportsSqlite("22.4.9"), false)
    assert.equal(supportsSqlite("22.5.0"), true)
    assert.equal(supportsSqlite("v22.22.1"), true)
    assert.equal(supportsSqlite("24.0.0"), true)
    assert.equal(supportsSqlite(""), false)

    assert.throws(
      () => assertSqliteSupported("20.18.1"),
      (err) => err.message.includes("22.5") && err.message.includes("markdown"),
    )
  })

  it("buildFtsTokens 正确生成英文驼峰拆词与中文二元切词", () => {
    const tokens = buildFtsTokens("Redis缓存失效策略 sessionManager")
    assert.ok(tokens.includes("redis"))
    assert.ok(tokens.includes("缓存"))
    assert.ok(tokens.includes("存失"))
    assert.ok(tokens.includes("失效"))
    assert.ok(tokens.includes("sessionmanager"))
    assert.ok(tokens.includes("session"))
    assert.ok(tokens.includes("manager"))
  })

  it("单文件落盘无 wal/shm 残留，支持完整事务 CRUD 与归档", { skip: !supportsSqlite() }, () => {
    const root = makeProject()
    const dbFile = initSqliteDb(root)
    assert.equal(dbFile, sqliteDbPath(root))
    assert.ok(fs.existsSync(dbFile))

    const entry = {
      id: "2026-12-05-redis-cache",
      title: "Redis缓存必须主动失效",
      type: "pitfall",
      status: "active",
      scope: "backend",
      tags: ["redis", "cache", "redis"],
      sources: ["src/cache/redis.ts#L10-L20", "src/auth/session.ts"],
      created: "2026-12-05",
      updated: "2026-12-05",
      confidence: "high",
      pinned: true,
      verified_commit: "abc1234",
      body: "# Redis缓存必须主动失效\n\n## 结论\n\n登录态变更后必须主动删除缓存。",
      conclusion: "登录态变更后必须主动删除缓存。",
      boundary: "仅适用于登录态会话缓存。",
    }
    sqliteUpsertEntry(root, entry)

    const fetched = sqliteGetEntry(root, entry.id)
    assert.ok(fetched)
    assert.equal(fetched.title, entry.title)
    assert.deepEqual(fetched.tags, ["redis", "cache"])
    assert.deepEqual(fetched.sources, ["src/cache/redis.ts#L10-L20", "src/auth/session.ts"])
    assert.equal(fetched.pinned, true)
    assert.equal(fetched.archived, false)

    // 归档与查询隔离
    sqliteUpsertMany(root, [
      {
        ...entry,
        id: "2026-01-01-old-rule",
        title: "旧规则",
        status: "stale",
        pinned: false,
      },
    ])
    assert.equal(sqliteListEntries(root).length, 2)
    sqliteArchiveEntries(root, [{ id: "2026-01-01-old-rule", archiveMonth: "2026-01" }])
    assert.equal(sqliteListEntries(root).length, 1)
    const archived = sqliteListEntries(root, { archived: true })
    assert.equal(archived.length, 1)
    assert.equal(archived[0].archive_month, "2026-01")
    assert.equal(sqliteGetEntry(root, "2026-01-01-old-rule", { includeArchived: false }), null)
    assert.ok(sqliteGetEntry(root, "2026-01-01-old-rule", { includeArchived: true }))

    // 删除
    assert.equal(sqliteDeleteEntry(root, "2026-01-01-old-rule"), true)
    assert.equal(sqliteDeleteEntry(root, "not-exists"), false)

    // 单文件落盘，不残留 -wal / -shm
    const memFiles = fs.readdirSync(path.join(root, "docs", "memory"))
    assert.deepEqual(memFiles, ["memory.db"])
  })

  it("独立子进程懒加载 node:sqlite 时不向 stderr 泄漏 ExperimentalWarning", { skip: !supportsSqlite() }, () => {
    const root = makeProject()
    const script = `
      import { initSqliteDb, sqliteUpsertEntry, sqliteListEntries } from ${JSON.stringify(MODULE_URL)};
      const root = ${JSON.stringify(root)};
      initSqliteDb(root);
      sqliteUpsertEntry(root, {
        id: "2026-12-05-test",
        title: "测试告警过滤",
        type: "command",
        status: "active",
        scope: "general",
        tags: ["test"],
        sources: [],
        created: "2026-12-05",
        updated: "2026-12-05",
        confidence: "high",
        body: "# 测试告警过滤\\n\\n正文",
      });
      console.log(sqliteListEntries(root).length);
    `
    let stderr = ""
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    assert.equal(stdout.trim(), "1")

    // 用 spawnSync 精确捕获 stderr 验证无 ExperimentalWarning
    const cp = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { spawnSync } from "node:child_process";
         const r = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(script)}], { encoding: "utf8" });
         console.log(JSON.stringify({ status: r.status, stdout: r.stdout.trim(), stderr: r.stderr }));`,
      ],
      { encoding: "utf8" },
    )
    const parsed = JSON.parse(cp)
    stderr = parsed.stderr
    assert.equal(parsed.status, 0)
    assert.equal(parsed.stdout, "1")
    assert.equal(stderr.includes("ExperimentalWarning"), false, `Unexpected stderr: ${stderr}`)
  })

  it("project 作用域保持 DELETE 日志模式，global 作用域启用 WAL 与 busy_timeout=5000 并支持多进程并发读写", { skip: !supportsSqlite() }, async () => {
    const projectRoot = makeProject()
    const globalStoreDir = path.join(makeProject(), "projects", "test-uuid")

    const projectPragma = withSqliteDatabase(projectRoot, (db) => ({
      journalMode: db.prepare("PRAGMA journal_mode").get().journal_mode,
      busyTimeout: db.prepare("PRAGMA busy_timeout").get().timeout,
    }))
    assert.equal(String(projectPragma.journalMode).toLowerCase(), "delete")
    assert.equal(Number(projectPragma.busyTimeout), 3000)

    const globalTarget = { storeDir: globalStoreDir, scope: "global" }
    const globalPragma = withSqliteDatabase(globalTarget, (db) => ({
      journalMode: db.prepare("PRAGMA journal_mode").get().journal_mode,
      busyTimeout: db.prepare("PRAGMA busy_timeout").get().timeout,
    }))
    assert.equal(String(globalPragma.journalMode).toLowerCase(), "wal")
    assert.equal(Number(globalPragma.busyTimeout), 5000)

    // 模拟 4 个工作树子进程并发向同一个全局 memory.db 读写
    const workerCount = 4
    const perWorker = 8
    const workers = Array.from({ length: workerCount }, (_, idx) => {
      const script = `
        import { sqliteUpsertEntry, sqliteListEntries } from ${JSON.stringify(MODULE_URL)};
        const target = ${JSON.stringify(globalTarget)};
        for (let i = 0; i < ${perWorker}; i += 1) {
          sqliteUpsertEntry(target, {
            id: "2026-12-11-w${idx}-item-" + i,
            title: "工作树 ${idx} 并发写入 " + i,
            type: "decision",
            status: "active",
            scope: "worktree-${idx}",
            tags: ["concurrent", "w${idx}"],
            sources: ["src/w${idx}.mjs"],
            created: "2026-12-11",
            updated: "2026-12-11",
            confidence: "high",
            body: "# 并发测试\\n\\n正文 " + i,
          });
          sqliteListEntries(target);
        }
      `
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
        })
        let err = ""
        child.stderr.on("data", (chunk) => {
          err += chunk.toString()
        })
        child.on("close", (code) => {
          if (code === 0) resolve()
          else reject(new Error(`worker ${idx} exited with ${code}: ${err}`))
        })
      })
    })

    await Promise.all(workers)
    const all = sqliteListEntries(globalTarget)
    assert.equal(all.length, workerCount * perWorker)
  })
})
