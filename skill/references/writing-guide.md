# 记忆写作指南

这份文档解决一个问题：怎样把一次开发过程里的“真知识”写成未来还能用、并且值得信任的记忆。

## 1. 一条好记忆的标准

一条记忆至少要满足下面四条，缺一条就不要写：

1. **可复用**：下次遇到同类场景，照着做能少走弯路。
2. **非显而易见**：不是读一遍代码或官方文档就能立刻知道的事。
3. **有证据**：文件、符号、报错原文、版本号、命令输出，至少能拿出一样。
4. **有边界**：写清楚什么情况下适用，什么情况下不适用。

一条记忆只回答一个问题。如果写完发现里面有两条互不依赖的结论，拆成两条独立记忆。

## 2. 记忆 ID、元数据与双后端存储

`uni-memory` 支持 `markdown`（默认，由 CLI 写入 `docs/memory/YYYY-MM-DD-<slug>.md`）与 `sqlite`（单文件 `docs/memory/memory.db`，需 Node.js >= 22.5）两种存储后端。**无论项目采用哪种模式，一律通过 `uni-memory new --body` / `edit` / `get` 读写，严禁直接手写 `docs/memory/*.md`**（SQLite 模式下手写 `.md` 不会入库且会被 `uni-memory check` 拦截）。

`<slug>` 用能看懂主题的词，小写，空格换成 `-`。中文标题也可以直接生成中文 slug。同一天同名会自动加 `-2`、`-3`。

元数据固定字段（Markdown 模式由 CLI 自动写成 frontmatter；SQLite 模式存在 `memory.db` 同名列，无需手动编写）：

```yaml
---
id: "2026-11-12-redis-cache-ttl"
title: "Redis 缓存必须在写操作后主动失效，不能只依赖 TTL"
type: pitfall
status: active
scope: backend
tags: ["cache", "redis", "consistency"]
created: 2026-11-12
updated: 2026-11-12
confidence: high
sources: ["src/cache/redis.ts", "src/user/service.ts"]
---
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 默认等于文件名去掉 `.md`；不要随意改，`superseded_by` 会引用它 |
| `title` | 是 | 一句话结论，不要写“关于……的记录” |
| `type` | 是 | `decision` / `pitfall` / `convention` / `command` / `integration` / `domain` |
| `status` | 是 | `active` / `stale` / `superseded` |
| `scope` | 是 | `frontend` / `backend` / `infra` / `data` / `testing` / `product` / `general` 等 |
| `tags` | 是 | 2–6 个检索词，中英文都行 |
| `created` | 是 | 创建日期，`YYYY-MM-DD` |
| `updated` | 是 | 最后修改日期 |
| `confidence` | 是 | `high`（验证过）/ `medium`（观察到一次）/ `low`（假设，需标注验证缺口） |
| `sources` | 建议 | 相关文件、目录、链接；不要写密钥 |
| `superseded_by` | 条件 | 被替代时填新记忆的 `id` |

## 3. 正文模板

只保留有内容的章节，空章节删掉。建议总长度 40–120 行。

```markdown
# 标题（和 frontmatter 的 title 一致）

## 结论

一句话说清：以后遇到同类问题，应该怎么做，或者应该怎么判断。

## 背景

什么场景会触发这个问题；为什么值得记下来。

## 关键事实 / 根因

报错原文、版本号、文件路径、符号名、数据不变量。至少一项可复核证据。

## 做法

具体步骤、命令、代码位置。不要贴大段代码，用 `文件路径 + 符号名` 指代。

## 边界与验证

适用范围、不适用场景、怎么验证有效、什么情况下会失效。

## 相关位置

相关文件、PR、Issue、外部文档链接。

## 变更记录

- 2026-11-12: 创建
- 2026-11-20: 补充 Redis Cluster 下的注意事项
```

如果某条记忆很短，只写“结论 / 关键事实 / 做法 / 边界”也够。不要为了凑模板写空话。

## 4. 各类型的写法

### `pitfall`：踩坑与难查的缺陷

必须写清楚：**现象 → 根因 → 修复 → 如何避免**。

- 现象要写用户/开发者能看到的表现，不要只写“报错了”。
- 根因要写到具体机制，不要写“缓存问题”“并发问题”这种结论。
- 修复要给可执行的做法。
- 如何避免要给检查点，例如测试、断言、lint、代码位置。

好例子：

```markdown
## 结论
更新用户资料后必须调用 `invalidateUserCache(id)`；只依赖 TTL 会造成最长 10 分钟的脏读。

## 关键事实 / 根因
`updateUser()` 只写数据库，没有失效 `user:{id}` 缓存；读路径优先读缓存，TTL 为 600 秒。

## 做法
在 `src/user/service.ts` 的 `updateUser()` 事务提交后调用 `invalidateUserCache(id)`。
写操作失败时不要失效缓存，避免把旧数据重新加载进来。

## 边界与验证
适用于所有写用户表的路径；批量导入任务走 `bulkUpdateUsers()`，需要单独失效。
验证：更新昵称后立即读接口，返回新值；Redis 中 `user:{id}` 不存在。
```

坏例子：

```markdown
今天调了缓存，改了好几个地方，最后好了。以后注意缓存。
```

问题：没有结论、没有证据、没有边界，下次没法用。

### `decision`：技术选型与架构取舍

必须写清楚：**选了什么 → 为什么 → 放弃了什么 → 代价是什么**。

好例子：

```markdown
## 结论
后台任务用 BullMQ + Redis，不用 `setTimeout` 或进程内队列。

## 背景
需要发送延迟邮件、重试失败任务，并且多实例部署。

## 关键事实 / 根因
进程内队列在重启后丢失；多实例下无法共享；`setTimeout` 没有持久化和重试。

## 做法
任务写入 `email` 队列，worker 独立进程消费；重试 3 次，指数退避；失败进入死信队列。

## 边界与验证
小脚本、单次定时任务仍可用 `setTimeout`；需要持久化或多实例时用 BullMQ。
```

不要写“因为 BullMQ 更流行”。要写这个项目里的具体约束。

### `convention`：项目约定

必须写清楚：**规则 → 例外 → 怎么检查**。

好例子：

```markdown
## 结论
所有 API 错误统一抛 `AppError`，由全局错误中间件转成响应；不要在 handler 里直接 `res.status()`。

## 做法
`throw new AppError("USER_NOT_FOUND", 404, "用户不存在")`。
新增错误码先加到 `src/errors/codes.ts`。

## 边界与验证
Webhook 验签失败也走 `AppError`；静态资源 404 由框架处理，不需要包。
检查：`rg "res\\.status\\(4" src/` 应该没有业务命中。
```

### `command`：命令与环境

必须写清楚：**前置条件 → 精确命令 → 预期输出 → 常见失败**。

好例子：

```markdown
## 结论
本地跑集成测试必须先启动 testcontainers 的 Redis，否则 12 个用例会超时。

## 做法
1. `docker compose -f docker-compose.test.yml up -d redis`
2. `pnpm test:integration`
3. 结束后 `docker compose -f docker-compose.test.yml down`

## 边界与验证
CI 里由 pipeline 自动启动；本地只跑单元测试不需要。
预期：`Test Files 18 passed`。
```

### `integration`：第三方行为

必须写清楚：**库/平台 + 版本 → 非显而易见的行为 → 绕法 → 升级注意**。

好例子：

```markdown
## 结论
Stripe webhook 验签必须用原始请求体，不能先用 JSON 中间件解析再 `JSON.stringify`。

## 关键事实 / 根因
`stripe.webhooks.constructEvent()` 对 body 做 HMAC；重新序列化会改变空格和字段顺序，导致签名不匹配。
版本：stripe-node 14.x。

## 做法
在路由上使用 `express.raw({ type: "application/json" })`，把 `req.body` 原样传给验签函数。
```

### `domain`：业务规则

必须写清楚：**规则原文 → 边界 → 影响面**。

好例子：

```markdown
## 结论
订单金额一律用整数分存储和计算，禁止用浮点数。

## 关键事实 / 根因
财务对账要求精确到分；浮点数在累加和退款分摊时会产生 0.01 误差。

## 边界与验证
展示层除以 100；第三方支付网关要求的分单位直接传。
检查：数据库 `orders.amount` 为 `BIGINT`；代码里搜索 `toFixed` 不应出现在金额计算路径。
```

## 5. 什么不要写

| 不要写 | 原因 | 应该怎么写 |
| --- | --- | --- |
| 一次任务的流水账 | 下次没人看，索引会被撑爆 | 提炼成一个可复用结论 |
| 大段代码 | 容易过期，且难审查 | 文件路径 + 符号名 + 关键行 |
| 通用知识 | 官方文档已经写了 | 只写这个项目的特殊之处 |
| 未验证的猜测 | 会误导后来的 Agent | 标 `confidence: low` 并写验证缺口，或先不写 |
| 密钥、Token、Cookie、个人数据 | 安全事故 | 用 `{env:NAME}` 或占位符 |
| 情绪化描述 | 没有信息量 | 写事实、证据、影响 |
| 复制粘贴的报错全文 | 太长 | 保留关键几行 + 完整报错的位置 |

## 6. 更新旧记忆

同一主题再次发生时，不要新建重复条目。按下面顺序处理：

1. 运行 `uni-memory get <id>` 查看旧记忆，确认结论是否还成立。
2. 成立 → 运行 `uni-memory edit <id> --body "..." --append-log "补充新场景/边界"`（自动刷新 `updated`、追加变更记录并同步索引）。
3. 不成立 → 用 `uni-memory edit <id>` 更新结论并注明变更原因，或新建一条并用 `uni-memory supersede <旧id> --by <新id>` 原子替代。
4. 被完全替代 → 运行 `uni-memory supersede <旧id> --by <新id> --reason "..."`，无需手改双向引用。

Markdown 模式下若手工改过 `.md` 文件，请补跑一次索引与校验：

```bash
uni-memory index
uni-memory check
```

## 7. 提交前自检

- [ ] 标题就是结论，不是“关于……的记录”。
- [ ] 开头一句话能独立看懂。
- [ ] 至少有一个可复核证据。
- [ ] 写了适用边界，没有把一次特殊情况说成通用规律。
- [ ] 没有秘密、没有大段代码、没有流水账。
- [ ] `type`、`status`、`confidence` 选对了。
- [ ] 没有和已有记忆重复；重复的已经合并。
- [ ] `check` 通过。
