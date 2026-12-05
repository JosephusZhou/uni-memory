import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"

import { contextEntries, rebuildIndex, searchEntries } from "../src/memory.mjs"
import { initSqliteDb, sqliteArchiveEntries, sqliteUpsertMany, supportsSqlite } from "../src/storage-sqlite.mjs"

let root = ""
let sqliteRoot = ""

const FIXTURES = [
  {
    id: "2026-01-10-redis-session-cache",
    title: "修改用户角色后必须主动删除 Redis 中的 Session 缓存",
    type: "pitfall",
    status: "active",
    scope: "auth",
    tags: ["auth", "redis", "cache", "rbac"],
    confidence: "high",
    sources: ["src/auth/session.ts", "src/rbac/roles.ts"],
    conclusion: "更新角色后必须调用 sessionStore.del(userId)，否则旧权限缓存会残留 24 小时。",
  },
  {
    id: "2026-01-12-order-amount-cents",
    title: "订单金额一律用整数分存储和计算，禁止浮点数",
    type: "domain",
    status: "active",
    scope: "billing",
    tags: ["order", "money", "bigint", "billing"],
    confidence: "high",
    pinned: true,
    sources: ["src/billing/order.ts", "src/billing/refund.ts"],
    conclusion: "数据库使用 BIGINT 存分，计算路径禁用 toFixed 和浮点加法。",
  },
  {
    id: "2025-11-01-order-amount-float-old",
    title: "旧版订单金额按元存储并保留两位小数",
    type: "domain",
    status: "superseded",
    superseded_by: "2026-01-12-order-amount-cents",
    scope: "billing",
    tags: ["order", "money", "float"],
    confidence: "high",
    sources: ["src/billing/order.ts"],
    conclusion: "已废弃方案：曾使用浮点元导致对账误差。",
  },
  {
    id: "2026-01-15-stripe-raw-body",
    title: "Stripe Webhook 验签必须使用原始请求体 Buffer",
    type: "integration",
    status: "active",
    scope: "billing",
    tags: ["stripe", "webhook", "hmac"],
    confidence: "high",
    sources: ["src/billing/webhook.ts"],
    conclusion: "路由必须挂载 express.raw，不能先 JSON.parse 再 JSON.stringify。",
  },
  {
    id: "2026-01-18-bullmq-queue-decision",
    title: "异步延迟邮件统一走 BullMQ + Redis 队列",
    type: "decision",
    status: "active",
    scope: "worker",
    tags: ["bullmq", "redis", "queue", "email"],
    confidence: "high",
    sources: ["src/worker/email-queue.ts"],
    conclusion: "多实例部署禁止使用进程内 setTimeout，改由 BullMQ 独立 worker 消费。",
  },
  {
    id: "2026-01-20-api-error-convention",
    title: "所有业务 API 错误统一抛 AppError，禁止 handler 直接 res.status",
    type: "convention",
    status: "active",
    scope: "api",
    tags: ["error", "middleware", "http"],
    confidence: "high",
    pinned: true,
    sources: ["src/errors/AppError.ts", "src/middleware/error-handler.ts"],
    conclusion: "新增错误码先登记在 src/errors/codes.ts，再通过 throw new AppError 抛出。",
  },
  {
    id: "2026-01-22-integration-test-redis",
    title: "本地运行集成测试必须先启动 testcontainers Redis",
    type: "command",
    status: "active",
    scope: "testing",
    tags: ["test", "redis", "docker", "integration"],
    confidence: "high",
    sources: ["docker-compose.test.yml"],
    conclusion: "先跑 docker compose -f docker-compose.test.yml up -d redis，再跑 pnpm test:integration。",
  },
  {
    id: "2026-01-25-v2-api-json-only",
    title: "v2 新接口统一返回 JSON，v1 旧接口保持 XML 兼容",
    type: "decision",
    status: "active",
    scope: "api",
    tags: ["api", "v2", "json", "compat"],
    confidence: "high",
    sources: ["src/api/v2/router.ts", "src/api/v1/router.ts"],
    conclusion: "仅 v2 路由强制 JSON 响应；v1 仍有老客户端依赖 XML，禁止顺手改造。",
  },
  {
    id: "2026-01-28-v2-api-draft-wrong",
    title: "所有接口统一返回 JSON 草稿",
    type: "decision",
    status: "draft",
    scope: "api",
    tags: ["api", "v2", "json"],
    confidence: "low",
    sources: ["src/api/v2/router.ts"],
    conclusion: "待审核草稿：把所有接口都改成 JSON（范围过宽，未确认）。",
  },
  {
    id: "2026-02-01-pg-connection-pool",
    title: "PostgreSQL 连接池上限固定为 20，防止 Serverless 连接数打满",
    type: "pitfall",
    status: "active",
    scope: "database",
    tags: ["postgres", "pool", "prisma"],
    confidence: "high",
    sources: ["src/db/client.ts"],
    conclusion: "生产环境必须通过 ?connection_limit=20 限制单实例连接数。",
  },
  {
    id: "2026-02-03-eslint-flat-config",
    title: "ESLint 9 迁移后忽略规则必须写在独立对象里才生效",
    type: "pitfall",
    status: "active",
    scope: "tooling",
    tags: ["eslint", "lint", "config"],
    confidence: "medium",
    sources: ["eslint.config.mjs"],
    conclusion: "flat config 中 ignores 和 files 放同一对象只做局部忽略，全局忽略必须单独对象。",
  },
  {
    id: "2026-02-05-i18n-timezone-utc",
    title: "数据库与接口日志时间一律使用 UTC ISO-8601 字符串",
    type: "convention",
    status: "active",
    scope: "backend",
    tags: ["time", "utc", "i18n", "date"],
    confidence: "high",
    sources: ["src/utils/time.ts"],
    conclusion: "服务端禁止依赖系统本地时区 new Date().toLocaleString()，统一在前端按用户时区格式化。",
  },
  {
    id: "2026-02-07-s3-presigned-cors",
    title: "S3 预签名直传必须在桶策略中暴露 ETag 响应头",
    type: "integration",
    status: "active",
    scope: "storage",
    tags: ["s3", "upload", "cors", "etag"],
    confidence: "high",
    sources: ["src/storage/s3.ts"],
    conclusion: "分片上传合并需要前端读取 ETag，桶 CORS 必须配置 ExposeHeaders: ['ETag']。",
  },
  {
    id: "2026-02-09-nextjs-cache-revalidate",
    title: "商品详情页改价后必须调用 revalidateTag 刷新缓存",
    type: "pitfall",
    status: "active",
    scope: "frontend",
    tags: ["nextjs", "cache", "revalidate", "product"],
    confidence: "high",
    sources: ["src/web/product/actions.ts"],
    conclusion: "仅更新数据库不会刷新 Next.js Data Cache，必须在 Server Action 中调用 revalidateTag('product')。",
  },
  {
    id: "2026-02-11-vite-wasm-optimize",
    title: "Vite 构建包含 WASM 的依赖需加入 optimizeDeps.exclude",
    type: "integration",
    status: "active",
    scope: "frontend",
    tags: ["vite", "wasm", "build"],
    confidence: "medium",
    sources: ["vite.config.ts"],
    conclusion: "esbuild 预打包会破坏 wasm 相对路径定位，必须在 exclude 里排除该包。",
  },
  {
    id: "2026-02-14-jwt-refresh-rotation",
    title: "Refresh Token 启用一次性轮换，重放旧令牌立即吊销整条令牌链",
    type: "decision",
    status: "active",
    scope: "auth",
    tags: ["jwt", "refresh", "security", "auth"],
    confidence: "high",
    sources: ["src/auth/refresh.ts"],
    conclusion: "每次刷新签发新 refresh token 并作废旧值，检测到重放立刻清空该用户的令牌家族。",
  },
  {
    id: "2026-02-16-migration-lock-timeout",
    title: "大表 DDL 迁移必须设置 lock_timeout=3s 防止锁表拖垮线上",
    type: "command",
    status: "active",
    scope: "database",
    tags: ["migration", "postgres", "ddl", "lock"],
    confidence: "high",
    sources: ["scripts/migrate.sh"],
    conclusion: "所有在线加索引使用 CONCURRENTLY，脚本开头强制 SET lock_timeout = '3s'。",
  },
  {
    id: "2026-02-18-graphql-dataloader",
    title: "GraphQL resolver 关联查询必须走请求级 DataLoader 避免 N+1",
    type: "convention",
    status: "active",
    scope: "api",
    tags: ["graphql", "dataloader", "performance"],
    confidence: "high",
    sources: ["src/graphql/context.ts"],
    conclusion: "DataLoader 实例必须在每个请求创建，禁止做成进程级单例防止跨用户串数据。",
  },
  {
    id: "2026-02-20-wechat-pay-v3-cert",
    title: "微信支付 v3 回调验签需自动轮换平台证书，不可硬编码证书序列号",
    type: "integration",
    status: "active",
    scope: "billing",
    tags: ["wechat", "pay", "cert", "signature"],
    confidence: "high",
    sources: ["src/billing/wechat.ts"],
    conclusion: "按 Wechatpay-Serial 头动态查找并定时拉取平台证书，过期前 24 小时预热。",
  },
  {
    id: "2026-02-22-old-eslint-stale",
    title: "旧版 eslintrc 配置说明",
    type: "convention",
    status: "stale",
    scope: "tooling",
    tags: ["eslint", "legacy"],
    confidence: "low",
    sources: [".eslintrc.json"],
    conclusion: "旧版 eslint 8 配置规则，项目已升级到 eslint 9。",
  },
  {
    id: "2026-02-24-grpc-deadline-propagation",
    title: "微服务 gRPC 调用必须透传上游 deadline 并默认 5 秒超时",
    type: "convention",
    status: "active",
    scope: "rpc",
    tags: ["grpc", "timeout", "deadline"],
    confidence: "high",
    sources: ["src/rpc/client.ts"],
    conclusion: "不传 deadline 会导致下游雪崩时连接无限挂起，统一通过 interceptor 注入超时。",
  },
  {
    id: "2026-02-26-k8s-graceful-shutdown",
    title: "Kubernetes Pod 收到 SIGTERM 后先停接新流量并等待 15 秒排空",
    type: "pitfall",
    status: "active",
    scope: "infra",
    tags: ["k8s", "sigterm", "shutdown", "http"],
    confidence: "high",
    sources: ["src/server.ts"],
    conclusion: "收到 SIGTERM 立即将 /healthz 置为 503，等待 5 秒等负载均衡摘除再 close server。",
  },
  {
    id: "2026-02-28-csv-export-bom",
    title: "面向国内财务的 CSV 导出必须带 UTF-8 BOM 防止 Excel 乱码",
    type: "domain",
    status: "active",
    scope: "billing",
    tags: ["csv", "excel", "utf8", "export"],
    confidence: "medium",
    sources: ["src/billing/export-csv.ts"],
    conclusion: "在流开头写入 \\uFEFF，避免 Windows Excel 打开中文表头乱码。",
  },
  {
    id: "2026-03-01-ci-pnpm-frozen",
    title: "CI 安装依赖必须使用 pnpm install --frozen-lockfile",
    type: "command",
    status: "active",
    scope: "infra",
    tags: ["ci", "pnpm", "lockfile"],
    confidence: "high",
    sources: [".github/workflows/ci.yml"],
    conclusion: "防止 CI 偷偷升级次版本导致构建漂移。",
  },
  {
    id: "2026-03-03-rate-limit-sliding-window",
    title: "开放 API 限流采用 Redis Lua 滑动窗口而非固定时间桶",
    type: "decision",
    status: "active",
    scope: "api",
    tags: ["ratelimit", "redis", "lua", "api"],
    confidence: "high",
    sources: ["src/middleware/rate-limit.ts"],
    conclusion: "固定时间桶在分钟边界有 2 倍突刺问题，统一调用 rateLimit.lua 执行原子滑动窗口计数。",
  },
]

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "um-eval-"))
  const dir = path.join(root, "docs", "memory")
  fs.mkdirSync(dir, { recursive: true })
  for (const item of FIXTURES) {
    const fm = [
      `id: ${JSON.stringify(item.id)}`,
      `title: ${JSON.stringify(item.title)}`,
      `type: ${item.type}`,
      `status: ${item.status}`,
      `scope: ${JSON.stringify(item.scope)}`,
      `tags: ${JSON.stringify(item.tags)}`,
      `created: ${item.id.slice(0, 10)}`,
      `updated: ${item.id.slice(0, 10)}`,
      `confidence: ${item.confidence}`,
      `sources: ${JSON.stringify(item.sources)}`,
    ]
    if (item.superseded_by) fm.push(`superseded_by: ${JSON.stringify(item.superseded_by)}`)
    if (item.pinned) fm.push("pinned: true")
    const md = `---\n${fm.join("\n")}\n---\n\n# ${item.title}\n\n## 结论\n\n${item.conclusion}\n\n## 变更记录\n\n- ${item.id.slice(0, 10)}: 创建\n`
    fs.writeFileSync(path.join(dir, `${item.id}.md`), md, "utf8")
  }
  rebuildIndex(root, true)

  if (supportsSqlite()) {
    sqliteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "um-eval-sqlite-"))
    const sqliteDir = path.join(sqliteRoot, "docs", "memory")
    fs.mkdirSync(sqliteDir, { recursive: true })
    fs.writeFileSync(path.join(sqliteDir, "config.json"), JSON.stringify({ storage: "sqlite" }), "utf8")
    initSqliteDb(sqliteRoot)
    sqliteUpsertMany(
      sqliteRoot,
      FIXTURES.map((item) => ({
        id: item.id,
        title: item.title,
        type: item.type,
        status: item.status,
        scope: item.scope,
        tags: item.tags,
        sources: item.sources,
        created: item.id.slice(0, 10),
        updated: item.id.slice(0, 10),
        confidence: item.confidence,
        superseded_by: item.superseded_by || "",
        pinned: Boolean(item.pinned),
        body: `# ${item.title}\n\n## 结论\n\n${item.conclusion}\n\n## 变更记录\n\n- ${item.id.slice(0, 10)}: 创建\n`,
        conclusion: item.conclusion,
        boundary: "",
      })),
    )
    sqliteUpsertMany(sqliteRoot, [
      {
        id: "2024-05-01-archived-legacy-cache",
        title: "归档的旧版缓存淘汰说明",
        type: "pitfall",
        status: "stale",
        scope: "auth",
        tags: ["cache", "legacy"],
        sources: ["src/auth/legacy-cache.ts"],
        created: "2024-05-01",
        updated: "2024-05-01",
        confidence: "medium",
        body: "# 归档的旧版缓存淘汰说明\n\n## 结论\n\n仅用于归档检索验证。",
        conclusion: "仅用于归档检索验证。",
        archived: true,
        archive_month: "2024-05",
      },
    ])
  }
})

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true })
  if (sqliteRoot) fs.rmSync(sqliteRoot, { recursive: true, force: true })
})

describe("检索质量评测集（Eval）", () => {
  const EVAL_CASES = [
    { query: "修改权限后缓存不生效", expected: "2026-01-10-redis-session-cache" },
    { query: "订单金额浮点数对账误差", expected: "2026-01-12-order-amount-cents" },
    { query: "Stripe webhook HMAC 验签失败", expected: "2026-01-15-stripe-raw-body" },
    { query: "延迟邮件队列不用setTimeout", expected: "2026-01-18-bullmq-queue-decision" },
    { query: "AppError 全局错误处理", expected: "2026-01-20-api-error-convention" },
    { query: "集成测试 Redis 超时", expected: "2026-01-22-integration-test-redis" },
    { query: "v2接口JSON和旧接口兼容", expected: "2026-01-25-v2-api-json-only" },
    { query: "PostgreSQL Serverless 连接池打满", expected: "2026-02-01-pg-connection-pool" },
    { query: "ESLint 9 ignores 不生效", expected: "2026-02-03-eslint-flat-config" },
    { query: "S3 分片上传拿不到 ETag", expected: "2026-02-07-s3-presigned-cors" },
    { query: "Next.js 改价后页面缓存没刷新", expected: "2026-02-09-nextjs-cache-revalidate" },
    { query: "RefreshToken重放吊销", expected: "2026-02-14-jwt-refresh-rotation" },
    { query: "大表DDL锁表超时", expected: "2026-02-16-migration-lock-timeout" },
    { query: "GraphQL N+1 DataLoader", expected: "2026-02-18-graphql-dataloader" },
    { query: "微信支付平台证书轮换", expected: "2026-02-20-wechat-pay-v3-cert" },
    { query: "Excel打开CSV中文乱码", expected: "2026-02-28-csv-export-bom" },
    { query: "开放接口限流滑动窗口", expected: "2026-03-03-rate-limit-sliding-window" },
  ]

  it("典型中英文查询 Top-3 命中率 >= 90%，且默认搜索零非 active 泄漏", () => {
    let hitTop3 = 0
    for (const tc of EVAL_CASES) {
      const res = searchEntries(root, tc.query, { limit: 3 })
      // 零非 active 泄漏
      for (const item of res.items) {
        assert.equal(item.entry.status, "active", `查询 "${tc.query}" 泄漏了非 active 记忆: ${item.entry.id}`)
      }
      if (res.items.some((item) => item.entry.id === tc.expected)) {
        hitTop3 += 1
      }
    }
    const rate = hitTop3 / EVAL_CASES.length
    assert.ok(rate >= 0.9, `Top-3 命中率过低：${hitTop3}/${EVAL_CASES.length} (${(rate * 100).toFixed(1)}%)`)
  })

  it("--all 查询时新方案严格排在 superseded 旧方案之前，且 draft 绝不出现在默认召回和 context 中", () => {
    const res = searchEntries(root, "订单金额", { all: true, limit: 5 })
    const newIdx = res.items.findIndex((i) => i.entry.id === "2026-01-12-order-amount-cents")
    const oldIdx = res.items.findIndex((i) => i.entry.id === "2025-11-01-order-amount-float-old")
    assert.ok(newIdx !== -1 && oldIdx !== -1 && newIdx < oldIdx, "active 新方案必须排在 superseded 旧方案前面")

    const apiDefault = searchEntries(root, "v2 接口 JSON", { limit: 10 })
    assert.ok(apiDefault.items.every((i) => i.entry.status === "active"))
    assert.ok(!apiDefault.items.some((i) => i.entry.id === "2026-01-28-v2-api-draft-wrong"))

    const ctx = contextEntries(root, ["src/api/v2/router.ts"], { limit: 10 })
    assert.ok(ctx.items.some((i) => i.entry.id === "2026-01-25-v2-api-json-only"))
    assert.ok(!ctx.items.some((i) => i.entry.id === "2026-01-28-v2-api-draft-wrong"))
    // pinned 铁律应自动附带
    assert.ok(ctx.items.some((i) => i.entry.id === "2026-01-12-order-amount-cents"))
  })

  it("context 按预算 maxChars 裁剪生效", () => {
    const ctx = contextEntries(root, ["src/billing/order.ts", "src/api/v2/router.ts"], {
      limit: 10,
      maxChars: 260,
    })
    assert.ok(ctx.items.length >= 1)
    assert.equal(ctx.truncated, true)
  })

  it("SQLite FTS5 后端：中英文 Top-3 命中率 >= 90%、2 字中文词与关系过滤均达标", { skip: !supportsSqlite() }, () => {
    let hitTop3 = 0
    for (const tc of EVAL_CASES) {
      const res = searchEntries(sqliteRoot, tc.query, { limit: 3 })
      for (const item of res.items) {
        assert.equal(item.entry.status, "active", `SQLite 查询 "${tc.query}" 泄漏了非 active 记忆: ${item.entry.id}`)
      }
      if (res.items.some((item) => item.entry.id === tc.expected)) {
        hitTop3 += 1
      }
    }
    const rate = hitTop3 / EVAL_CASES.length
    assert.ok(rate >= 0.9, `SQLite Top-3 命中率过低：${hitTop3}/${EVAL_CASES.length} (${(rate * 100).toFixed(1)}%)`)

    // 2 字中文词检索
    const twoChar = searchEntries(sqliteRoot, "缓存", { limit: 10 })
    assert.ok(twoChar.items.some((i) => i.entry.id === "2026-01-10-redis-session-cache"))
    const rateLimit = searchEntries(sqliteRoot, "限流", { limit: 5 })
    assert.ok(rateLimit.items.some((i) => i.entry.id === "2026-03-03-rate-limit-sliding-window"))

    // 关系条件过滤（type / scope / tag / file / all / includeArchive）
    const byTag = searchEntries(sqliteRoot, "Redis", { tag: "queue", limit: 5 })
    assert.equal(byTag.items.length, 1)
    assert.equal(byTag.items[0].entry.id, "2026-01-18-bullmq-queue-decision")

    const byFile = searchEntries(sqliteRoot, "验签", { file: "src/billing/webhook.ts", limit: 5 })
    assert.equal(byFile.items.length, 1)
    assert.equal(byFile.items[0].entry.id, "2026-01-15-stripe-raw-body")

    const byTypeScope = searchEntries(sqliteRoot, "JSON", { type: "decision", scope: "api", limit: 5 })
    assert.equal(byTypeScope.items.length, 1)
    assert.equal(byTypeScope.items[0].entry.id, "2026-01-25-v2-api-json-only")

    // --all 新方案严格排在 superseded 之前
    const allOrders = searchEntries(sqliteRoot, "订单金额", { all: true, limit: 5 })
    const newIdx = allOrders.items.findIndex((i) => i.entry.id === "2026-01-12-order-amount-cents")
    const oldIdx = allOrders.items.findIndex((i) => i.entry.id === "2025-11-01-order-amount-float-old")
    assert.ok(newIdx !== -1 && oldIdx !== -1 && newIdx < oldIdx)

    // 归档隔离与 --include-archive 命中
    const noArchive = searchEntries(sqliteRoot, "归档 缓存", { all: true, limit: 10 })
    assert.ok(!noArchive.items.some((i) => i.entry.id === "2024-05-01-archived-legacy-cache"))
    const withArchive = searchEntries(sqliteRoot, "归档 缓存", { all: true, includeArchive: true, limit: 10 })
    assert.ok(withArchive.items.some((i) => i.entry.id === "2024-05-01-archived-legacy-cache"))

    // context 预取与预算裁剪
    const ctx = contextEntries(sqliteRoot, ["src/api/v2/router.ts"], { limit: 10 })
    assert.ok(ctx.items.some((i) => i.entry.id === "2026-01-25-v2-api-json-only"))
    assert.ok(!ctx.items.some((i) => i.entry.id === "2026-01-28-v2-api-draft-wrong"))
    assert.ok(ctx.items.some((i) => i.entry.id === "2026-01-12-order-amount-cents"))
  })
})
