import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { createGlobalProject } from "../src/global-store.mjs"
import {
  appendChangeLog,
  bindGlobalProject,
  checkMemory,
  cleanUnusedStorage,
  collectStats,
  contextEntries,
  findRoot,
  gcEntries,
  getMemoryStatus,
  hasProjectMarkers,
  listGlobalProjects,
  loadConfig,
  migrateStorage,
  parseFrontmatter,
  redactSecrets,
  scanSecrets,
  searchEntries,
  tokenizeQuery,
  unbindGlobalProject,
  updateFrontmatter,
  updateProjectConfig,
} from "../src/memory.mjs"
import { resolveEnv } from "../src/paths.mjs"
import { initSqliteDb, sqliteUpsertEntry, supportsSqlite } from "../src/storage-sqlite.mjs"

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/uni-memory.mjs")
const temps = []

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "um-test-"))
  temps.push(dir)
  return dir
}

function runCli(root, args, { expectFail = false, input } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args, "--root", root], {
      cwd: root,
      encoding: "utf8",
      input,
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    })
    if (expectFail) assert.fail(`Expected command to fail: ${args.join(" ")}`)
    return { code: 0, stdout, stderr: "" }
  } catch (err) {
    if (!expectFail) {
      assert.fail(`Command failed (${err.status}): ${args.join(" ")}\nSTDOUT: ${err.stdout}\nSTDERR: ${err.stderr}`)
    }
    return { code: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" }
  }
}

function writeMemory(root, fileName, frontmatter, body) {
  const dir = path.join(root, "docs", "memory")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, fileName)
  fs.writeFileSync(file, `---\n${frontmatter.trim()}\n---\n\n${body.trim()}\n`, "utf8")
  return file
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop(), { recursive: true, force: true })
  }
})

describe("M1: frontmatter 工具与防泄密", () => {
  it("updateFrontmatter 保留原有注释与未改字段，并支持新增和删除键", () => {
    const raw = [
      "---",
      "# 自定义注释",
      'id: "2026-04-01-demo"',
      'title: "示例标题"',
      "type: pitfall",
      "status: active",
      'tags: ["a", "b"]',
      "pinned: true",
      "custom_keep: keep-me",
      "---",
      "",
      "# 示例标题",
      "",
      "正文不动。",
    ].join("\n")

    const updated = updateFrontmatter(raw, {
      status: "superseded",
      superseded_by: "2026-04-02-new",
      pinned: null,
      updated: "2026-04-02",
    })

    assert.match(updated, /# 自定义注释/)
    assert.match(updated, /custom_keep: keep-me/)
    assert.doesNotMatch(updated, /pinned:/)
    assert.match(updated, /status: superseded/)
    assert.match(updated, /superseded_by: "2026-04-02-new"/)
    assert.match(updated, /正文不动。/)

    const parsed = parseFrontmatter(updated)
    assert.equal(parsed.data.status, "superseded")
    assert.equal(parsed.data.superseded_by, "2026-04-02-new")
    assert.equal(parsed.data.pinned, undefined)
  })

  it("appendChangeLog 在已有变更记录末尾追加，缺节时自动补节", () => {
    const withSection = "# 标题\n\n## 变更记录\n\n- 2026-04-01: 创建\n"
    const r1 = appendChangeLog(withSection, "2026-04-02: 更新")
    assert.match(r1, /- 2026-04-01: 创建\n- 2026-04-02: 更新\n/)

    const withoutSection = "# 标题\n\n## 结论\n\n内容\n"
    const r2 = appendChangeLog(withoutSection, "2026-04-02: 创建")
    assert.match(r2, /## 变更记录\n\n- 2026-04-02: 创建\n/)
  })

  it("scanSecrets / redactSecrets 命中真实密钥且豁免占位符", () => {
    const awsKey = "AKIA" + "Q9W8E7R6T5Y4U3I2"
    const ghToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    assert.deepEqual(scanSecrets(`key=${awsKey}`), ["AWS Access Key"])
    assert.equal(redactSecrets(`token=${ghToken}`), "token={env:REDACTED}")
    assert.deepEqual(scanSecrets("key=AKIAIOSFODNN7EXAMPLE"), [])
    assert.deepEqual(scanSecrets("api_key: {env:OPENAI_API_KEY}"), [])
    assert.deepEqual(scanSecrets('token: "your_token_placeholder_1234"'), [])
  })

  it("new 命令入口防泄密拦截，--redact 可自动脱敏", () => {
    const root = makeProject()
    const fakeSecret = "sk-" + "AbCdEfGhIjKlMnOpQrStUvWxYz123456"
    const fail = runCli(root, ["new", "--title", `不要写死 ${fakeSecret}`, "--type", "pitfall"], {
      expectFail: true,
    })
    assert.match(fail.stderr, /敏感信息/)

    const pass = runCli(root, ["new", "--title", `不要写死 ${fakeSecret}`, "--type", "pitfall", "--redact"])
    assert.match(pass.stdout, /已创建/)
    const files = fs.readdirSync(path.join(root, "docs", "memory")).filter((f) => f.endsWith(".md") && f !== "INDEX.md")
    const content = fs.readFileSync(path.join(root, "docs", "memory", files[0]), "utf8")
    assert.doesNotMatch(content, new RegExp(fakeSecret))
    assert.match(content, /\{env:REDACTED\}/)
  })
})

describe("M1: 中文分词、过滤搜索、context 预取与生命周期命令", () => {
  it("tokenizeQuery 支持中文 2-gram 与英文驼峰拆词", () => {
    const q = tokenizeQuery("订单金额浮点数 AppError")
    const texts = q.units.map((u) => u.text)
    assert.ok(texts.includes("订单"))
    assert.ok(texts.includes("金额"))
    assert.ok(texts.includes("浮点"))
    assert.ok(texts.includes("apperror"))
    assert.ok(texts.includes("app"))
    assert.ok(texts.includes("error"))
    assert.ok(q.phrases.includes("订单金额浮点数"))
  })

  it("search 默认仅查 active，支持 --all、--type、--scope、--file、--brief、--max-chars 与 --json", () => {
    const root = makeProject()
    fs.mkdirSync(path.join(root, "src", "orders"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "orders", "calc.ts"), "export const x = 1\n")

    writeMemory(
      root,
      "2026-04-01-order-old.md",
      `id: "2026-04-01-order-old"
title: "旧版订单金额用浮点数计算"
type: domain
status: superseded
superseded_by: "2026-04-02-order-new"
scope: orders
tags: ["order", "money"]
created: 2026-04-01
updated: 2026-04-01
confidence: high
sources: ["src/orders/calc.ts"]`,
      `# 旧版订单金额用浮点数计算

## 结论
旧方案用 Number 存元，已废弃。`,
    )

    writeMemory(
      root,
      "2026-04-02-order-new.md",
      `id: "2026-04-02-order-new"
title: "订单金额一律用整数分计算"
type: domain
status: active
scope: orders
tags: ["order", "money"]
created: 2026-04-02
updated: 2026-04-02
confidence: high
sources: ["src/orders/calc.ts"]`,
      `# 订单金额一律用整数分计算

## 结论
所有订单金额按整数分存储和计算，禁止使用浮点数。`,
    )

    writeMemory(
      root,
      "2026-04-03-draft-note.md",
      `id: "2026-04-03-draft-note"
title: "订单金额退款草稿"
type: domain
status: draft
scope: orders
tags: ["order"]
created: 2026-04-03
updated: 2026-04-03
confidence: low
sources: ["src/orders/calc.ts"]`,
      `# 订单金额退款草稿

## 结论
尚未确认的草稿结论。`,
    )

    runCli(root, ["index"])

    // 默认仅查 active，且支持无空格中文查询
    const defaultRes = searchEntries(root, "订单金额浮点数")
    assert.equal(defaultRes.items.length, 1)
    assert.equal(defaultRes.items[0].entry.id, "2026-04-02-order-new")

    // --all 返回全部状态，但 active 排在 superseded 与 draft 前
    const allRes = searchEntries(root, "订单金额", { all: true })
    assert.equal(allRes.items.length, 3)
    assert.equal(allRes.items[0].entry.id, "2026-04-02-order-new")

    // CLI --json 与 --brief --max-chars
    const jsonOut = runCli(root, ["search", "订单金额", "--type", "domain", "--scope", "orders", "--file", "src/orders/calc.ts", "--json"])
    const parsed = JSON.parse(jsonOut.stdout)
    assert.equal(parsed.items.length, 1)
    assert.equal(parsed.items[0].id, "2026-04-02-order-new")
    assert.match(parsed.items[0].conclusion, /整数分/)

    const briefOut = runCli(root, ["search", "订单", "--all", "--brief", "--max-chars", "120"])
    assert.match(briefOut.stdout, /结论：/)
    assert.match(briefOut.stdout, /已按 --max-chars=120 预算省略/)
  })

  it("context 按文件路径与目录精准预取，严格跳过 draft/stale/superseded", () => {
    const root = makeProject()
    writeMemory(
      root,
      "2026-04-01-auth-session.md",
      `id: "2026-04-01-auth-session"
title: "修改权限后必须清理 Redis Session 缓存"
type: pitfall
status: active
scope: auth
tags: ["auth", "redis"]
created: 2026-04-01
updated: 2026-04-01
confidence: high
sources: ["src/auth/session.ts"]`,
      `# 修改权限后必须清理 Redis Session 缓存

## 结论
变更角色后必须删除对应 session key。

## 边界与验证
仅影响登录态会话，不影响公开 API。`,
    )

    writeMemory(
      root,
      "2026-04-02-auth-draft.md",
      `id: "2026-04-02-auth-draft"
title: "未审批的认证草稿"
type: pitfall
status: draft
scope: auth
tags: ["auth"]
created: 2026-04-02
updated: 2026-04-02
confidence: medium
sources: ["src/auth/session.ts"]`,
      `# 未审批的认证草稿

## 结论
草稿不应被预取。`,
    )

    const ctx = contextEntries(root, ["src/auth/login.ts"])
    assert.equal(ctx.items.length, 1)
    assert.equal(ctx.items[0].entry.id, "2026-04-01-auth-session")
    assert.match(ctx.items[0].reasons[0], /同目录/)

    const cliOut = runCli(root, ["context", "src/auth/session.ts", "--json"])
    const payload = JSON.parse(cliOut.stdout)
    assert.equal(payload.items.length, 1)
    assert.match(payload.items[0].reasons[0], /精确来源/)
  })

  it("new 查重冲突预警 + --strict-dedupe 拦截 + supersede/stale/touch 与环校验", () => {
    const root = makeProject()
    fs.mkdirSync(path.join(root, "src", "api"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "api", "v2.ts"), "export {}\n")

    runCli(root, [
      "new",
      "--title",
      "v2 接口统一返回 JSON 格式",
      "--type",
      "decision",
      "--scope",
      "api",
      "--tags",
      "api,json",
      "--sources",
      "src/api/v2.ts",
      "--confidence",
      "high",
    ])

    // 同源新建触发 --strict-dedupe 中止
    const dupFail = runCli(
      root,
      [
        "new",
        "--title",
        "v2 接口采用 JSON 协议",
        "--type",
        "decision",
        "--tags",
        "api,json",
        "--sources",
        "src/api/v2.ts",
        "--strict-dedupe",
      ],
      { expectFail: true },
    )
    assert.match(dupFail.stderr, /strict-dedupe/)

    // 正常创建新方案并 supersede 旧方案
    runCli(root, [
      "new",
      "--title",
      "v2 接口改用 Protobuf 协议",
      "--type",
      "decision",
      "--scope",
      "api",
      "--tags",
      "api,protobuf",
      "--sources",
      "src/api/v2.ts",
      "--confidence",
      "high",
    ])

    const files = fs
      .readdirSync(path.join(root, "docs", "memory"))
      .filter((f) => f.endsWith(".md") && f !== "INDEX.md")
      .sort()
    const oldId = files.find((f) => f.includes("json")).replace(/\.md$/, "")
    const newId = files.find((f) => f.includes("protobuf")).replace(/\.md$/, "")

    runCli(root, ["supersede", oldId, "--by", newId, "--reason", "压测吞吐升级"])
    const oldText = fs.readFileSync(path.join(root, "docs", "memory", `${oldId}.md`), "utf8")
    const newText = fs.readFileSync(path.join(root, "docs", "memory", `${newId}.md`), "utf8")
    assert.match(oldText, /status: superseded/)
    assert.match(oldText, new RegExp(`superseded_by: "${newId}"`))
    assert.match(oldText, /压测吞吐升级/)
    assert.match(newText, new RegExp(`替代旧记忆 ${oldId}`))

    // 循环替代应被拒绝
    const cycleFail = runCli(root, ["supersede", newId, "--by", oldId], { expectFail: true })
    assert.match(cycleFail.stderr, /循环替代/)

    // stale 与 touch --activate
    runCli(root, ["stale", newId, "--reason", "待确认"])
    assert.match(fs.readFileSync(path.join(root, "docs", "memory", `${newId}.md`), "utf8"), /status: stale/)
    runCli(root, ["touch", newId, "--activate", "--note", "复核依然有效"])
    assert.match(fs.readFileSync(path.join(root, "docs", "memory", `${newId}.md`), "utf8"), /status: active/)

    // 最终 check 应无错误
    const checked = checkMemory(root)
    assert.equal(checked.errors.length, 0)

    // 破坏 superseded_by 指向不存在 ID，check 必须报错
    const broken = oldText.replace(`superseded_by: "${newId}"`, 'superseded_by: "not-exist-id"')
    fs.writeFileSync(path.join(root, "docs", "memory", `${oldId}.md`), broken, "utf8")
    const badCheck = checkMemory(root)
    assert.ok(badCheck.errors.some((e) => e.includes("指向不存在的记忆")))
  })
})

describe("M2: config.json 策略旋钮、draft 审批流、pinned 铁律、Git 漂移与索引分层", () => {
  it("config.json 支持三种 writeMode 并严格校验非法配置", () => {
    const root = makeProject()
    const memDir = path.join(root, "docs", "memory")
    fs.mkdirSync(memDir, { recursive: true })

    // 1. 零配置默认 direct + markdown
    assert.equal(loadConfig(root).config.writeMode, "direct")
    assert.equal(loadConfig(root).config.storage, "markdown")

    // 合法 storage 值
    fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ storage: "sqlite" }), "utf8")
    assert.equal(loadConfig(root).config.storage, "sqlite")
    assert.equal(loadConfig(root).errors.length, 0)
    fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ storage: "markdown" }), "utf8")
    assert.equal(loadConfig(root).config.storage, "markdown")

    // 2. writeMode = draft
    fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ writeMode: "draft" }), "utf8")
    runCli(root, ["new", "--title", "需要审批的新约定", "--type", "pitfall", "--tags", "t1"])
    let files = fs.readdirSync(memDir).filter((f) => f.endsWith(".md") && f !== "INDEX.md")
    assert.match(fs.readFileSync(path.join(memDir, files[0]), "utf8"), /status: draft/)

    // 显式 --active 可覆盖
    runCli(root, ["new", "--title", "显式直接生效的记忆", "--type", "pitfall", "--tags", "t2", "--active"])
    const activeFile = fs.readdirSync(memDir).find((f) => f.includes("显式直接生效"))
    assert.match(fs.readFileSync(path.join(memDir, activeFile), "utf8"), /status: active/)

    // 3. writeMode = by-type
    fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ writeMode: "by-type" }), "utf8")
    runCli(root, ["new", "--title", "架构决策进草稿", "--type", "decision", "--tags", "arch"])
    runCli(root, ["new", "--title", "调试命令直接生效", "--type", "command", "--tags", "cmd"])
    const decFile = fs.readdirSync(memDir).find((f) => f.includes("架构决策"))
    const cmdFile = fs.readdirSync(memDir).find((f) => f.includes("调试命令"))
    assert.match(fs.readFileSync(path.join(memDir, decFile), "utf8"), /status: draft/)
    assert.match(fs.readFileSync(path.join(memDir, cmdFile), "utf8"), /status: active/)

    // 4. 非法配置触发 check error
    fs.writeFileSync(
      path.join(memDir, "config.json"),
      JSON.stringify({ storage: "postgres", writeMode: "invalid", staleDays: -5 }),
      "utf8",
    )
    const checked = checkMemory(root)
    assert.ok(checked.errors.some((e) => e.includes("storage")))
    assert.ok(checked.errors.some((e) => e.includes("writeMode")))
    assert.ok(checked.errors.some((e) => e.includes("staleDays")))
  })

  it("drafts / approve / reject 完整审批流与准入密钥拦截", () => {
    const root = makeProject()
    runCli(root, ["new", "--title", "待审的缓存规则", "--type", "convention", "--tags", "cache", "--draft"])
    runCli(root, ["new", "--title", "需要被拒绝的草稿", "--type", "pitfall", "--tags", "bad", "--draft"])

    const draftsOut = JSON.parse(runCli(root, ["drafts", "--json"]).stdout)
    assert.equal(draftsOut.total, 2)

    const approveId = draftsOut.items.find((i) => i.title.includes("缓存规则")).id
    const rejectId = draftsOut.items.find((i) => i.title.includes("被拒绝")).id

    // check --strict 遇到 draft 应失败
    runCli(root, ["check", "--strict"], { expectFail: true })

    // 往草稿里混入密钥时，approve 必须拦截
    const approveFile = path.join(root, "docs", "memory", `${approveId}.md`)
    const originalDraft = fs.readFileSync(approveFile, "utf8")
    fs.writeFileSync(approveFile, `${originalDraft}\n泄漏: ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8\n`, "utf8")
    const badApprove = runCli(root, ["approve", approveId], { expectFail: true })
    assert.match(badApprove.stderr, /敏感信息/)

    // 恢复干净内容后审批转正
    fs.writeFileSync(approveFile, originalDraft, "utf8")
    runCli(root, ["approve", approveId, "--note", "团队确认"])
    const approvedText = fs.readFileSync(approveFile, "utf8")
    assert.match(approvedText, /status: active/)
    assert.match(approvedText, /团队确认/)

    // 拒绝草稿默认归档到 archive/rejected/
    runCli(root, ["reject", rejectId, "--reason", "适用范围太宽"])
    assert.equal(fs.existsSync(path.join(root, "docs", "memory", `${rejectId}.md`)), false)
    const archived = path.join(root, "docs", "memory", "archive", "rejected", `${rejectId}.md`)
    assert.equal(fs.existsSync(archived), true)
    assert.match(fs.readFileSync(archived, "utf8"), /适用范围太宽/)

    // 剩余无 draft 后 strict check 通过
    runCli(root, ["check", "--strict"])
  })

  it("pin / unpin 与铁律冲突提醒", () => {
    const root = makeProject()
    fs.mkdirSync(path.join(root, "src", "pay"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "pay", "amount.ts"), "export const fen = 100\n")

    runCli(root, [
      "new",
      "--title",
      "支付金额必须使用整数分",
      "--type",
      "domain",
      "--scope",
      "billing",
      "--tags",
      "pay,money",
      "--sources",
      "src/pay/amount.ts",
      "--pinned",
    ])
    const pinId = fs
      .readdirSync(path.join(root, "docs", "memory"))
      .find((f) => f.includes("支付金额"))
      .replace(/\.md$/, "")

    // INDEX.md 包含 核心铁律（Pinned） 区
    const indexMd = fs.readFileSync(path.join(root, "docs", "memory", "INDEX.md"), "utf8")
    assert.match(indexMd, /## 核心铁律（Pinned）/)

    // 新建同源普通记忆时，check 应提示与核心铁律重叠
    runCli(root, [
      "new",
      "--title",
      "支付金额展示格式化说明",
      "--type",
      "convention",
      "--scope",
      "billing",
      "--tags",
      "pay,format",
      "--sources",
      "src/pay/amount.ts",
    ])
    const checked = checkMemory(root)
    assert.ok(checked.warnings.some((w) => w.includes(`核心铁律 ${pinId}`)))

    // unpin 后不再置顶
    runCli(root, ["unpin", pinId])
    const indexAfter = fs.readFileSync(path.join(root, "docs", "memory", "INDEX.md"), "utf8")
    assert.doesNotMatch(indexAfter, /## 核心铁律（Pinned）/)
  })

  it("Git verified_commit 自动记录与源码漂移检测，以及不存在 commit 的安全降级", () => {
    const root = makeProject()
    const git = (args) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })

    git(["init"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Test User"])
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "core.ts"), "export const v = 0\n")
    git(["add", "."])
    git(["commit", "-m", "init"])

    // 把 driftCommits 调成 2 方便测试
    fs.mkdirSync(path.join(root, "docs", "memory"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs", "memory", "config.json"), JSON.stringify({ driftCommits: 2 }), "utf8")

    runCli(root, [
      "new",
      "--title",
      "核心模块初始化顺序约定",
      "--type",
      "convention",
      "--tags",
      "core",
      "--sources",
      "src/core.ts",
    ])
    const memName = fs.readdirSync(path.join(root, "docs", "memory")).find((f) => f.includes("核心模块"))
    const memId = memName.replace(/\.md$/, "")
    const memFile = path.join(root, "docs", "memory", memName)
    assert.match(fs.readFileSync(memFile, "utf8"), /verified_commit: "[0-9a-f]+"/)

    // 连续改动源码 2 次提交，应触发漂移警告
    fs.writeFileSync(path.join(root, "src", "core.ts"), "export const v = 1\n")
    git(["add", "src/core.ts"])
    git(["commit", "-m", "change 1"])
    fs.writeFileSync(path.join(root, "src", "core.ts"), "export const v = 2\n")
    git(["add", "src/core.ts"])
    git(["commit", "-m", "change 2"])

    const drifted = checkMemory(root)
    assert.equal(drifted.driftedCount, 1)
    assert.ok(drifted.warnings.some((w) => w.includes("已变动 2 次")))

    // --no-git 跳过漂移检测
    const skipped = checkMemory(root, { noGit: true })
    assert.equal(skipped.driftedCount, 0)

    // touch 刷新 verified_commit 后告警消失
    runCli(root, ["touch", memId, "--note", "已同步核对最新代码"])
    assert.equal(checkMemory(root).driftedCount, 0)

    // 模拟浅克隆/rebase 导致 commit 不存在，不应抛异常
    const fakeShaText = fs.readFileSync(memFile, "utf8").replace(/verified_commit: "[^"]+"/, 'verified_commit: "deadbee"')
    fs.writeFileSync(memFile, fakeShaText, "utf8")
    const shallowRes = checkMemory(root)
    assert.equal(shallowRes.errors.length, 0)
  })

  it("INDEX.md 40+ 条生效记忆自动生成模块导航，HISTORY.md 自动拆分与清空清理", () => {
    const root = makeProject()
    for (let i = 1; i <= 42; i += 1) {
      const id = `2026-04-01-item-${String(i).padStart(2, "0")}`
      const scope = i % 2 === 0 ? "backend" : "frontend"
      writeMemory(
        root,
        `${id}.md`,
        `id: "${id}"
title: "生效记忆条目 ${i}"
type: convention
status: active
scope: ${scope}
tags: ["${scope}", "rule"]
created: 2026-04-01
updated: 2026-04-01
confidence: medium
sources: []`,
        `# 生效记忆条目 ${i}\n\n## 结论\n\n内容 ${i}。\n`,
      )
    }

    writeMemory(
      root,
      "2026-03-01-old-stale.md",
      `id: "2026-03-01-old-stale"
title: "过期历史记忆"
type: pitfall
status: stale
scope: legacy
tags: ["old"]
created: 2026-03-01
updated: 2026-03-01
confidence: low
sources: []`,
      "# 过期历史记忆\n\n## 结论\n\n历史结论。\n",
    )

    runCli(root, ["index"])
    const indexMd = fs.readFileSync(path.join(root, "docs", "memory", "INDEX.md"), "utf8")
    const historyMdPath = path.join(root, "docs", "memory", "HISTORY.md")
    assert.match(indexMd, /## 模块导航/)
    assert.match(indexMd, /`backend`/)
    assert.match(indexMd, /`frontend`/)
    assert.doesNotMatch(indexMd, /过期历史记忆/)
    assert.match(indexMd, /\[HISTORY\.md\]\(\.\/HISTORY\.md\)/)
    assert.equal(fs.existsSync(historyMdPath), true)
    assert.match(fs.readFileSync(historyMdPath, "utf8"), /过期历史记忆/)
    assert.equal(checkMemory(root).errors.length, 0)

    // 把历史记忆恢复为 active 后重建索引，HISTORY.md 应自动清理
    runCli(root, ["touch", "2026-03-01-old-stale", "--activate"])
    assert.equal(fs.existsSync(historyMdPath), false)
    assert.equal(checkMemory(root).errors.length, 0)
  })
})

describe("M3: gc 归档、stats 与 check --staged", () => {
  it("gc 默认干跑预览，--write 归档到 archive/YYYY-MM/，search --include-archive 可检索，stats 统计准确", () => {
    const root = makeProject()
    writeMemory(
      root,
      "2026-04-01-current.md",
      `id: "2026-04-01-current"
title: "当前生效方案"
type: decision
status: active
scope: core
tags: ["core", "v2"]
created: 2026-04-01
updated: 2026-04-01
confidence: high
pinned: true
sources: []`,
      "# 当前生效方案\n\n## 结论\n\n使用新方案。\n",
    )
    writeMemory(
      root,
      "2024-01-10-ancient-old.md",
      `id: "2024-01-10-ancient-old"
title: "古老的已替代方案"
type: decision
status: superseded
superseded_by: "2026-04-01-current"
scope: core
tags: ["core", "legacy"]
created: 2024-01-10
updated: 2024-01-10
confidence: medium
sources: []`,
      "# 古老的已替代方案\n\n## 结论\n\n旧版古老方案已退出历史舞台。\n",
    )
    runCli(root, ["index"])

    // 默认干跑不移动文件
    const dry = gcEntries(root, { write: false, supersededDays: 90 })
    assert.equal(dry.candidates.length, 1)
    assert.equal(fs.existsSync(path.join(root, "docs", "memory", "2024-01-10-ancient-old.md")), true)

    // --write 执行归档
    runCli(root, ["gc", "--write", "--superseded-days", "90"])
    assert.equal(fs.existsSync(path.join(root, "docs", "memory", "2024-01-10-ancient-old.md")), false)
    assert.equal(
      fs.existsSync(path.join(root, "docs", "memory", "archive", "2024-01", "2024-01-10-ancient-old.md")),
      true,
    )
    // 历史记忆全部归档后 HISTORY.md 自动清空，且 check 依然通过
    assert.equal(fs.existsSync(path.join(root, "docs", "memory", "HISTORY.md")), false)
    assert.equal(checkMemory(root).errors.length, 0)

    // 默认搜不到归档，带 --include-archive --all 可检索
    assert.equal(
      searchEntries(root, "退出历史舞台", { all: true }).items.some((i) => i.entry.id === "2024-01-10-ancient-old"),
      false,
    )
    assert.equal(
      searchEntries(root, "退出历史舞台", { all: true, includeArchive: true }).items.some(
        (i) => i.entry.id === "2024-01-10-ancient-old",
      ),
      true,
    )

    // stats 统计准确
    const stats = collectStats(root, { noGit: true })
    assert.equal(stats.total, 1)
    assert.equal(stats.archivedCount, 1)
    assert.equal(stats.pinnedCount, 1)
    assert.ok(stats.indexChars > 0)
    assert.ok(stats.indexEstimatedTokens > 0)
    const statsJson = JSON.parse(runCli(root, ["stats", "--no-git", "--json"]).stdout)
    assert.equal(statsJson.archivedCount, 1)
  })

  it("check --staged 无 docs/memory 暂存改动时跳过，暂存含密钥记忆时阻断", () => {
    const root = makeProject()
    const git = (args) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    git(["init"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "T"])

    fs.writeFileSync(path.join(root, "app.ts"), "export const a = 1\n")
    git(["add", "app.ts"])
    const skipOut = runCli(root, ["check", "--staged"])
    assert.match(skipOut.stdout, /跳过检查/)

    writeMemory(
      root,
      "2026-04-01-leak.md",
      `id: "2026-04-01-leak"
title: "泄露测试"
type: pitfall
status: active
scope: general
tags: ["sec"]
created: 2026-04-01
updated: 2026-04-01
confidence: high
sources: []`,
      "# 泄露测试\n\n## 结论\n\nAKIAQ9W8E7R6T5Y4U3I2\n",
    )
    runCli(root, ["index"])
    git(["add", "docs/memory"])
    const blocked = runCli(root, ["check", "--staged"], { expectFail: true })
    assert.match(blocked.stderr, /敏感信息/)
  })
})

describe("M4: Markdown 与 SQLite 双后端全命令参数化一致性", () => {
  const backends = supportsSqlite() ? ["markdown", "sqlite"] : ["markdown"]

  for (const storage of backends) {
    it(`[${storage}] 全生命周期命令（new/drafts/approve/reject/pin/supersede/stale/touch/search/context/gc/stats/check/index）语义一致`, () => {
      const root = makeProject()
      const memDir = path.join(root, "docs", "memory")
      fs.mkdirSync(memDir, { recursive: true })
      fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ storage }), "utf8")
      fs.mkdirSync(path.join(root, "src", "auth"), { recursive: true })
      fs.writeFileSync(path.join(root, "src", "auth", "session.ts"), "export const s = 1\n")
      if (storage === "sqlite") initSqliteDb(root)

      // 1. new + 防泄密拦截 + --redact
      const failSecret = runCli(
        root,
        ["new", "--title", "token ghp_1234567890abcdef1234567890abcdef123456 泄漏", "--type", "pitfall", "--tags", "sec"],
        { expectFail: true },
      )
      assert.match(failSecret.stderr, /敏感信息/)

      runCli(root, [
        "new",
        "--title",
        "登录态变更后必须删除 Redis 缓存",
        "--type",
        "pitfall",
        "--scope",
        "auth",
        "--tags",
        "auth,redis,cache",
        "--sources",
        "src/auth/session.ts",
        "--confidence",
        "high",
      ])
      runCli(root, [
        "new",
        "--title",
        "旧版 Session 缓存刷新方案",
        "--type",
        "decision",
        "--scope",
        "auth",
        "--tags",
        "auth,session",
        "--sources",
        "src/auth/session.ts",
      ])
      runCli(root, [
        "new",
        "--title",
        "待审批草稿一",
        "--type",
        "convention",
        "--tags",
        "draft1",
        "--draft",
      ])
      runCli(root, [
        "new",
        "--title",
        "待审批草稿二",
        "--type",
        "convention",
        "--tags",
        "draft2",
        "--draft",
      ])
      runCli(root, [
        "new",
        "--title",
        "待删除草稿三",
        "--type",
        "convention",
        "--tags",
        "draft3",
        "--draft",
      ])

      // 2. drafts / approve / reject
      const drafts = JSON.parse(runCli(root, ["drafts", "--json"]).stdout)
      assert.equal(drafts.total, 3)
      const draft1 = drafts.items.find((i) => i.title === "待审批草稿一").id
      const draft2 = drafts.items.find((i) => i.title === "待审批草稿二").id
      const draft3 = drafts.items.find((i) => i.title === "待删除草稿三").id

      runCli(root, ["approve", draft1, "--note", "核对完成"])
      runCli(root, ["reject", draft2, "--reason", "范围过宽"])
      runCli(root, ["reject", draft3, "--delete"])
      assert.equal(JSON.parse(runCli(root, ["drafts", "--json"]).stdout).total, 0)

      // 3. search / context
      const searchRes = JSON.parse(runCli(root, ["search", "缓存", "--json"]).stdout)
      assert.ok(searchRes.total >= 1)
      const cacheId = searchRes.items[0].id
      const oldRes = JSON.parse(runCli(root, ["search", "旧版 Session", "--json"]).stdout)
      const oldId = oldRes.items[0].id

      const ctxRes = JSON.parse(runCli(root, ["context", "src/auth/session.ts", "--json"]).stdout)
      assert.ok(ctxRes.items.some((i) => i.id === cacheId))

      // 4. pin / unpin / supersede / stale / touch
      runCli(root, ["pin", cacheId])
      runCli(root, ["unpin", cacheId])
      runCli(root, ["pin", cacheId])
      runCli(root, ["supersede", oldId, "--by", cacheId, "--reason", "已迁移"])
      runCli(root, ["stale", draft1, "--reason", "需复核"])
      runCli(root, ["touch", draft1, "--activate", "--note", "确认仍有效"])

      // 5. index & check & check --staged
      const idxOut = runCli(root, ["index"])
      if (storage === "sqlite") {
        assert.match(idxOut.stdout, /实时索引/)
        assert.equal(fs.existsSync(path.join(memDir, "INDEX.md")), false)
        assert.equal(fs.existsSync(path.join(memDir, "HISTORY.md")), false)
      } else {
        assert.equal(fs.existsSync(path.join(memDir, "INDEX.md")), true)
      }
      const checked = checkMemory(root, { noGit: true })
      assert.equal(checked.errors.length, 0, `check errors: ${checked.errors.join("; ")}`)
      runCli(root, ["check", "--no-git"])

      // 6. gc --write & stats --json
      if (storage === "sqlite") {
        // 写入一条超期 superseded 条目验证 gc 归档
        sqliteUpsertEntry(root, {
          id: "2024-01-01-ancient-old",
          title: "远古废弃规则",
          type: "pitfall",
          status: "superseded",
          superseded_by: cacheId,
          scope: "auth",
          tags: ["old"],
          sources: [],
          created: "2024-01-01",
          updated: "2024-01-01",
          confidence: "low",
          body: "# 远古废弃规则\n\n## 结论\n\n早已废弃。",
          conclusion: "早已废弃。",
          boundary: "",
        })
      } else {
        writeMemory(
          root,
          "2024-01-01-ancient-old.md",
          `id: "2024-01-01-ancient-old"
title: "远古废弃规则"
type: pitfall
status: superseded
superseded_by: "${cacheId}"
scope: auth
tags: ["old"]
created: 2024-01-01
updated: 2024-01-01
confidence: low
sources: []`,
          "# 远古废弃规则\n\n## 结论\n\n早已废弃。\n",
        )
        runCli(root, ["index"])
      }
      const gcRes = JSON.parse(runCli(root, ["gc", "--write", "--json"]).stdout)
      assert.equal(gcRes.count, 1)
      assert.equal(gcRes.candidates[0].id, "2024-01-01-ancient-old")

      const statsJson = JSON.parse(runCli(root, ["stats", "--no-git", "--json"]).stdout)
      assert.equal(statsJson.storage, storage)
      assert.equal(statsJson.pinnedCount, 1)
      assert.equal(statsJson.archivedCount, 2) // 1 rejected + 1 gc archived
      if (storage === "sqlite") {
        assert.ok(statsJson.dbBytes > 0)
        // SQLite 模式下 check --staged 仍执行全库校验
        const stagedOut = runCli(root, ["check", "--staged"])
        assert.match(stagedOut.stdout, /检查通过/)
      }
    })

    it(`[${storage}] 单步 CLI 读写（new --body / --body-file / get / edit）双后端一致`, () => {
      const root = makeProject()
      const memDir = path.join(root, "docs", "memory")
      fs.mkdirSync(memDir, { recursive: true })
      fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ storage }), "utf8")
      if (storage === "sqlite") initSqliteDb(root)

      // 1. new --body 一步落盘并拦截敏感信息
      const secretBody = runCli(
        root,
        [
          "new",
          "--title",
          "正文含密钥必须拦截",
          "--type",
          "pitfall",
          "--tags",
          "sec",
          "--body",
          "## 结论\n\n密码是 AKIAQ9W8E7R6T5Y4U3I2",
        ],
        { expectFail: true },
      )
      assert.match(secretBody.stderr, /敏感信息/)

      // 2. new --body + --redact 一步脱敏落盘
      runCli(root, [
        "new",
        "--title",
        "网关签名必须用原始请求体",
        "--type",
        "integration",
        "--scope",
        "api",
        "--tags",
        "webhook,hmac",
        "--confidence",
        "high",
        "--body",
        "## 结论\n\n使用原始 Buffer 验签，测试凭证 AKIAQ9W8E7R6T5Y4U3I2 已脱敏。",
        "--redact",
      ])

      const found = JSON.parse(runCli(root, ["search", "原始请求体", "--json"]).stdout)
      assert.equal(found.total, 1)
      const id = found.items[0].id

      // 3. get <id> --json & 文本输出
      const gotJson = JSON.parse(runCli(root, ["get", id, "--json"]).stdout)
      assert.equal(gotJson.id, id)
      assert.equal(gotJson.title, "网关签名必须用原始请求体")
      assert.match(gotJson.body, /^# 网关签名必须用原始请求体/)
      assert.match(gotJson.body, /\{env:REDACTED\}/)
      assert.equal(gotJson.body.includes("AKIAQ9W8E7R6T5Y4U3I2"), false)

      const gotText = runCli(root, ["get", id]).stdout
      assert.match(gotText, /id: /)
      assert.match(gotText, /使用原始 Buffer 验签/)

      // 4. new --body-file - 从 stdin 读取正文
      runCli(
        root,
        [
          "new",
          "--title",
          "标准输入写入测试",
          "--type",
          "command",
          "--tags",
          "stdin,cli",
          "--body-file",
          "-",
        ],
        { input: "## 结论\n\n通过管道直接传入完整正文。\n" },
      )
      const stdinFound = JSON.parse(runCli(root, ["search", "标准输入写入", "--json"]).stdout)
      assert.equal(stdinFound.total, 1)
      const stdinId = stdinFound.items[0].id
      const stdinGot = JSON.parse(runCli(root, ["get", stdinId, "--json"]).stdout)
      assert.match(stdinGot.body, /通过管道直接传入完整正文/)

      // 5. edit <id> 修改标题/标签/正文并追加变更记录
      runCli(root, [
        "edit",
        id,
        "--title",
        "Webhook 验签必须使用原始 Buffer",
        "--tags",
        "webhook,hmac,raw-body",
        "--append-log",
        "补充中间件顺序说明",
      ])
      const edited = JSON.parse(runCli(root, ["get", id, "--json"]).stdout)
      assert.equal(edited.title, "Webhook 验签必须使用原始 Buffer")
      assert.deepEqual(edited.tags, ["webhook", "hmac", "raw-body"])
      assert.equal(edited.scope, "api")
      assert.match(edited.body, /^# Webhook 验签必须使用原始 Buffer/)
      assert.match(edited.body, /补充中间件顺序说明/)

      // edit 敏感信息拦截
      const badEdit = runCli(
        root,
        ["edit", id, "--body", "## 结论\n\nghp_1234567890abcdef1234567890abcdef123456"],
        { expectFail: true },
      )
      assert.match(badEdit.stderr, /敏感信息/)

      // edit --body-file <真实文件> + --redact 脱敏落盘
      if (storage === "markdown") {
        // 预先在 frontmatter 注入注释与自定义字段，验证 edit 原地保留
        const mdPath = path.join(memDir, `${id}.md`)
        const rawMd = fs.readFileSync(mdPath, "utf8")
        fs.writeFileSync(mdPath, rawMd.replace(/^tags:/m, "# keep-comment\ncustom_owner: team-a\ntags:"), "utf8")
      }
      const bodyFile = path.join(root, "edit-body.md")
      fs.writeFileSync(
        bodyFile,
        "## 结论\n\n从文件读入正文并脱敏密钥 ghp_1234567890abcdef1234567890abcdef123456。\n",
        "utf8",
      )
      runCli(root, ["edit", id, "--body-file", bodyFile, "--redact", "--append-log", "文件导入正文"])
      const editedFromFile = JSON.parse(runCli(root, ["get", id, "--json"]).stdout)
      assert.match(editedFromFile.body, /从文件读入正文并脱敏密钥 \{env:REDACTED\}/)
      assert.equal(editedFromFile.body.includes("ghp_1234567890abcdef1234567890abcdef123456"), false)
      assert.match(editedFromFile.body, /文件导入正文/)
      if (storage === "markdown") {
        const afterMd = fs.readFileSync(path.join(memDir, `${id}.md`), "utf8")
        assert.match(afterMd, /# keep-comment/)
        assert.match(afterMd, /custom_owner: team-a/)
      }

      // get 不存在 id 失败
      runCli(root, ["get", "not-existing-id"], { expectFail: true })

      // 全库 check 零错误零警告
      const checked = checkMemory(root, { noGit: true })
      assert.equal(checked.errors.length, 0, `errors: ${checked.errors.join("; ")}`)
      assert.equal(checked.warnings.length, 0, `warnings: ${checked.warnings.join("; ")}`)

      // SQLite 下验证 checkMemory 低版本 Node 拦截与下划线路径精确前缀过滤
      if (storage === "sqlite") {
        const lowNodeCheck = checkMemory(root, { noGit: true, nodeVersion: "20.19.0" })
        assert.ok(lowNodeCheck.errors.some((e) => e.includes("22.5")))

        runCli(root, [
          "new",
          "--title",
          "下划线目录精确匹配规则",
          "--type",
          "convention",
          "--tags",
          "path,underscore",
          "--sources",
          "src/my_module",
          "--body",
          "## 结论\n\n只属于 my_module 目录。",
        ])
        const hitReal = searchEntries(root, "下划线目录", { file: "src/my_module/a.ts" })
        assert.equal(hitReal.total, 1)
        const missWildcard = searchEntries(root, "下划线目录", { file: "src/myXmodule/a.ts" })
        assert.equal(missWildcard.total, 0)
      }
    })
  }

  it("migrate 支持 markdown -> sqlite -> markdown 无损往返迁移、冲突保护与 Node < 22.5 拦截", { skip: !supportsSqlite() }, () => {
    const root = makeProject()
    const memDir = path.join(root, "docs", "memory")
    fs.mkdirSync(memDir, { recursive: true })

    // 1. 先在 Markdown 模式准备活跃(含 pinned)、草稿、替代关系与归档条目
    runCli(root, [
      "new",
      "--title",
      "订单金额用分存储",
      "--type",
      "domain",
      "--scope",
      "billing",
      "--tags",
      "money,bigint",
      "--confidence",
      "high",
      "--pinned",
      "--body",
      "## 结论\n\n金额一律用整数分，禁止浮点。\n\n## 变更记录\n\n- 2026-12-05: 创建\n",
    ])
    runCli(root, [
      "new",
      "--title",
      "待审核日志规范",
      "--type",
      "convention",
      "--tags",
      "log",
      "--draft",
      "--body",
      "## 结论\n\n结构化输出 JSON 日志。\n",
    ])
    const activeId = JSON.parse(runCli(root, ["search", "整数分", "--json"]).stdout).items[0].id
    const archiveDir = path.join(memDir, "archive", "2024-06")
    fs.mkdirSync(archiveDir, { recursive: true })
    fs.writeFileSync(
      path.join(archiveDir, "2024-06-01-old-float.md"),
      `---
id: "2024-06-01-old-float"
title: "旧版浮点金额方案"
type: domain
status: superseded
superseded_by: "${activeId}"
scope: "billing"
tags: ["money", "float"]
created: 2024-06-01
updated: 2024-06-01
confidence: medium
sources: []
---

# 旧版浮点金额方案

## 结论

已废弃的浮点方案。
`,
      "utf8",
    )
    runCli(root, ["index"])

    // 低版本 Node 拦截迁移到 sqlite（零副作用）
    assert.throws(
      () => migrateStorage(root, { to: "sqlite", nodeVersion: "20.19.0" }),
      (err) => err.message.includes("22.5"),
    )
    assert.equal(loadConfig(root).config.storage, "markdown")

    // 重复迁移到相同后端被拒绝
    assert.throws(
      () => migrateStorage(root, { to: "markdown" }),
      (err) => err.message.includes("无需迁移"),
    )

    // 2. markdown -> sqlite（默认保留原 md 备份，并自动写 .gitignore）
    const toSqlite = JSON.parse(runCli(root, ["migrate", "--to", "sqlite", "--json"]).stdout)
    assert.equal(toSqlite.from, "markdown")
    assert.equal(toSqlite.to, "sqlite")
    assert.equal(toSqlite.activeCount, 2)
    assert.equal(toSqlite.archivedCount, 1)
    assert.equal(loadConfig(root).config.storage, "sqlite")
    assert.ok(fs.existsSync(path.join(memDir, "memory.db")))
    assert.match(fs.readFileSync(path.join(memDir, ".gitignore"), "utf8"), /memory\.db\*/)
    // 默认保留原 md 文件备份
    assert.ok(fs.existsSync(path.join(memDir, `${activeId}.md`)))

    // SQLite 校验与读取归档条目均正常
    const gotActive = JSON.parse(runCli(root, ["get", activeId, "--json"]).stdout)
    assert.equal(gotActive.pinned, true)
    assert.match(gotActive.body, /金额一律用整数分/)
    const gotArchived = JSON.parse(runCli(root, ["get", "2024-06-01-old-float", "--json"]).stdout)
    assert.equal(gotArchived.archived, true)
    assert.equal(gotArchived.archive_month, "2024-06")
    assert.equal(checkMemory(root, { noGit: true }).errors.length, 0)

    // 3. 目标已有 md 备份时，无 --force 的 sqlite -> markdown 拒绝覆盖
    const conflictOut = runCli(root, ["migrate", "--to", "markdown"], { expectFail: true })
    assert.match(conflictOut.stderr, /--force/)

    // 4. 带 --force --clean 迁回 markdown，验证数据无损、索引重建、memory.db 已清理且 check 零错误
    const toMd = JSON.parse(runCli(root, ["migrate", "--to", "markdown", "--force", "--clean", "--json"]).stdout)
    assert.equal(toMd.from, "sqlite")
    assert.equal(toMd.to, "markdown")
    assert.equal(toMd.activeCount, 2)
    assert.equal(toMd.archivedCount, 1)
    assert.deepEqual(toMd.checkErrors, [])
    assert.equal(loadConfig(root).config.storage, "markdown")
    assert.equal(fs.existsSync(path.join(memDir, "memory.db")), false)
    assert.ok(fs.existsSync(path.join(memDir, "INDEX.md")))
    assert.ok(fs.existsSync(path.join(memDir, "archive", "2024-06", "2024-06-01-old-float.md")))

    const backActive = JSON.parse(runCli(root, ["get", activeId, "--json"]).stdout)
    assert.equal(backActive.pinned, true)
    assert.match(backActive.body, /金额一律用整数分/)
    assert.equal(checkMemory(root, { noGit: true }).errors.length, 0)
  })

  it("clean 清理迁移后残留的非当前后端备份，支持 --dry-run 且具备防误删保护", { skip: !supportsSqlite() }, () => {
    const root = makeProject()
    const memDir = path.join(root, "docs", "memory")
    fs.mkdirSync(memDir, { recursive: true })
    fs.writeFileSync(path.join(memDir, "RULES.md"), "# rules\n", "utf8")

    runCli(root, [
      "new",
      "--title",
      "待清理备份验证规则",
      "--type",
      "convention",
      "--tags",
      "clean",
      "--body",
      "## 结论\n\n迁移后可通过 clean 清理老备份。",
    ])
    const archiveDir = path.join(memDir, "archive", "2024-01")
    fs.mkdirSync(archiveDir, { recursive: true })
    fs.writeFileSync(
      path.join(archiveDir, "2024-01-01-old.md"),
      `---
id: "2024-01-01-old"
title: "旧归档"
type: pitfall
status: stale
scope: general
tags: ["old"]
created: 2024-01-01
updated: 2024-01-01
confidence: low
sources: []
---

# 旧归档

## 结论

旧归档内容。
`,
      "utf8",
    )
    runCli(root, ["index"])
    const id = JSON.parse(runCli(root, ["search", "清理备份", "--json"]).stdout).items[0].id

    // 1. 先 migrate 到 sqlite（不带 --clean，保留老 md 备份）
    runCli(root, ["migrate", "--to", "sqlite"])
    // 再次跑 migrate --to sqlite --clean 时提示改用 clean
    const dupMigrate = runCli(root, ["migrate", "--to", "sqlite", "--clean"], { expectFail: true })
    assert.match(dupMigrate.stderr, /uni-memory clean/)

    // 2. clean --dry-run 仅预览不删除
    const dry = JSON.parse(runCli(root, ["clean", "--dry-run", "--json"]).stdout)
    assert.equal(dry.storage, "sqlite")
    assert.equal(dry.dryRun, true)
    assert.equal(dry.removed.length, 0)
    assert.ok(dry.targets.some((p) => p.endsWith(`${id}.md`)))
    assert.ok(dry.targets.includes("docs/memory/INDEX.md"))
    assert.ok(dry.targets.includes("docs/memory/archive"))
    assert.equal(fs.existsSync(path.join(memDir, `${id}.md`)), true)

    // 3. 正式 clean：删老 md / INDEX.md / archive，保留 RULES.md / config.json / .gitignore / memory.db
    const done = JSON.parse(runCli(root, ["clean", "--json"]).stdout)
    assert.equal(done.removed.length, dry.targets.length)
    assert.equal(fs.existsSync(path.join(memDir, `${id}.md`)), false)
    assert.equal(fs.existsSync(path.join(memDir, "INDEX.md")), false)
    assert.equal(fs.existsSync(path.join(memDir, "archive")), false)
    assert.equal(fs.existsSync(path.join(memDir, "RULES.md")), true)
    assert.equal(fs.existsSync(path.join(memDir, "config.json")), true)
    assert.equal(fs.existsSync(path.join(memDir, ".gitignore")), true)
    assert.equal(fs.existsSync(path.join(memDir, "memory.db")), true)
    assert.equal(checkMemory(root, { noGit: true }).errors.length, 0)

    // 再次 clean 幂等
    const again = JSON.parse(runCli(root, ["clean", "--json"]).stdout)
    assert.equal(again.targets.length, 0)

    // 4. 迁回 markdown（不带 --clean 保留 memory.db），再用 clean 清理 memory.db
    runCli(root, ["migrate", "--to", "markdown"])
    assert.equal(fs.existsSync(path.join(memDir, "memory.db")), true)
    const cleanDb = JSON.parse(runCli(root, ["clean", "--json"]).stdout)
    assert.deepEqual(cleanDb.removed, ["docs/memory/memory.db"])
    assert.equal(fs.existsSync(path.join(memDir, "memory.db")), false)
    assert.equal(fs.existsSync(path.join(memDir, `${id}.md`)), true)

    // 5. 防误删保护：sqlite 模式下缺 memory.db 时拒绝清理 .md；markdown 模式下无 .md 但有非空 db 时拒绝删 db
    const unsafeRoot = makeProject()
    const unsafeDir = path.join(unsafeRoot, "docs", "memory")
    fs.mkdirSync(unsafeDir, { recursive: true })
    fs.writeFileSync(path.join(unsafeDir, "config.json"), JSON.stringify({ storage: "sqlite" }), "utf8")
    fs.writeFileSync(path.join(unsafeDir, "2026-01-01-keep.md"), "# keep\n", "utf8")
    assert.throws(
      () => cleanUnusedStorage(unsafeRoot),
      (err) => err.message.includes("memory.db"),
    )
    assert.equal(fs.existsSync(path.join(unsafeDir, "2026-01-01-keep.md")), true)

    // markdown 模式但目录里只有非空 memory.db 无任何 md 时拒绝删 db
    const unsafeMdRoot = makeProject()
    const unsafeMdDir = path.join(unsafeMdRoot, "docs", "memory")
    fs.mkdirSync(unsafeMdDir, { recursive: true })
    fs.writeFileSync(path.join(unsafeMdDir, "config.json"), JSON.stringify({ storage: "sqlite" }), "utf8")
    runCli(unsafeMdRoot, ["new", "--title", "仅存db中的记忆", "--type", "pitfall", "--tags", "t", "--body", "## 结论\n\n仅在库里。"])
    fs.writeFileSync(path.join(unsafeMdDir, "config.json"), JSON.stringify({ storage: "markdown" }), "utf8")
    assert.throws(
      () => cleanUnusedStorage(unsafeMdRoot),
      (err) => err.message.includes("--force"),
    )
    assert.equal(fs.existsSync(path.join(unsafeMdDir, "memory.db")), true)
  })

  it("SQLite 模式下 check 拦截未入库的孤立 .md 文件，并放行已入库的旧 .md 备份", { skip: !supportsSqlite() }, () => {
    const root = makeProject()
    const memDir = path.join(root, "docs", "memory")
    fs.mkdirSync(memDir, { recursive: true })
    fs.writeFileSync(path.join(memDir, "config.json"), JSON.stringify({ storage: "sqlite" }), "utf8")
    fs.writeFileSync(path.join(memDir, "RULES.md"), "# rules\n", "utf8")

    const newOut = runCli(root, [
      "new",
      "--title",
      "SQLite 正常入库条目",
      "--type",
      "decision",
      "--tags",
      "sqlite",
      "--body",
      "## 结论\n\n通过 CLI 写入 memory.db。",
    ])
    assert.match(newOut.stdout, /docs\/memory\/memory\.db/)
    const id = JSON.parse(runCli(root, ["search", "正常入库", "--json"]).stdout).items[0].id

    // 1. 与数据库同 ID 的旧 .md 备份（如 migrate 遗留）不应报错
    fs.writeFileSync(path.join(memDir, `${id}.md`), "# backup\n", "utf8")
    assert.equal(checkMemory(root, { noGit: true }).errors.length, 0)

    // 2. 绕过 CLI 直接手写的未入库 .md 文件必须被 check 报错拦截
    const orphanFile = path.join(memDir, "2026-12-08-handwritten-orphan.md")
    fs.writeFileSync(orphanFile, "# 手写未入库\n\n## 结论\n\n绕过了 CLI。\n", "utf8")
    const badCheck = checkMemory(root, { noGit: true })
    assert.ok(badCheck.errors.some((e) => e.includes("未入库的 .md") && e.includes("2026-12-08-handwritten-orphan.md")))
    const cliCheck = runCli(root, ["check", "--no-git"], { expectFail: true })
    assert.match(cliCheck.stderr, /未入库的 \.md/)

    // 3. 删除孤立 .md 后恢复通过
    fs.unlinkSync(orphanFile)
    assert.equal(checkMemory(root, { noGit: true }).errors.length, 0)
  })

  it("非 Git 目录移动后可通过 bindGlobalProject 前缀重绑并保留原记忆，unbind 不删数据", () => {
    const tmp = makeProject()
    const env = resolveEnv({ homeDir: path.join(tmp, "home") })
    const oldDir = path.join(tmp, "old-workspace")
    const movedDir = path.join(tmp, "moved-workspace")
    fs.mkdirSync(oldDir, { recursive: true })
    fs.mkdirSync(movedDir, { recursive: true })

    const created = createGlobalProject({ name: "plain-app", paths: [oldDir] }, env)
    updateProjectConfig(oldDir, { storage: "markdown" }, { storeDir: created.dir })
    fs.writeFileSync(
      path.join(created.dir, "2026-12-11-keep-me.md"),
      `---\nid: "2026-12-11-keep-me"\ntitle: "移动目录不丢记忆"\ntype: decision\nstatus: active\nscope: general\ntags: ["move"]\nsources: []\ncreated: 2026-12-11\nupdated: 2026-12-11\nconfidence: high\n---\n\n# 移动目录不丢记忆\n\n## 结论\n\n通过 UUID 重绑继续使用。\n`,
      "utf8",
    )

    assert.equal(getMemoryStatus(movedDir, { env }).initialized, false)
    const bound = bindGlobalProject(movedDir, created.uuid.slice(0, 8), { env })
    assert.equal(bound.uuid, created.uuid)
    assert.equal(getMemoryStatus(movedDir, { env }).scope, "global")
    assert.equal(searchEntries(movedDir, "移动目录不丢记忆", { env }).total, 1)

    const listed = listGlobalProjects({ env })
    assert.equal(listed.total, 1)
    assert.equal(listed.projects[0].activeCount, 1)

    unbindGlobalProject(movedDir, { env })
    assert.equal(getMemoryStatus(movedDir, { env }).initialized, false)
    assert.equal(fs.existsSync(path.join(created.dir, "2026-12-11-keep-me.md")), true)
  })
})

describe("项目根判定：家目录不能凭 opencode 配置算成项目根", () => {
  it("hasProjectMarkers 支持显式 homeDir，findRoot 从家目录子目录往上时不会停在家目录", () => {
    const home = makeProject()
    fs.mkdirSync(path.join(home, ".opencode"), { recursive: true })
    const sub = path.join(home, "scratch")
    fs.mkdirSync(sub, { recursive: true })

    // 普通目录：.opencode / opencode.json 都算项目标记
    assert.equal(hasProjectMarkers(home), true)
    // 显式认定它是家目录：只剩 .git / docs/memory 这类强标记
    assert.equal(hasProjectMarkers(home, { homeDir: home }), false)
    // findRoot 也不会把它当项目根，而是原样返回起点
    assert.equal(findRoot(sub, { homeDir: home }), sub)
  })
})
