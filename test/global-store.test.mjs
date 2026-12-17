import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveEnv } from "../src/paths.mjs"
import {
  checkGlobalStoreHealth,
  createGlobalProject,
  findRegisteredRoot,
  getProjectIdentity,
  globalProjectDir,
  globalProjectMetaPath,
  globalRegistryPath,
  normalizeComparePath,
  normalizeProjectMeta,
  normalizeRemoteUrl,
  readProjectMeta,
  readRegistry,
  resolveMemoryStore,
  saveProjectMetaAndSyncRegistry,
} from "../src/global-store.mjs"
import {
  checkMemory,
  collectStats,
  migrateStorage,
  moveDirectorySafe,
  unbindGlobalProject,
  updateProjectConfig,
} from "../src/memory.mjs"
import { initProject, runInitCommand } from "../src/init.mjs"
import { initSqliteDb, supportsSqlite } from "../src/storage-sqlite.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_BIN = path.resolve(__dirname, "..", "bin", "uni-memory.mjs")

function withEnv(patch, fn) {
  const prev = {}
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test("1.1 resolveEnv 解析 globalStoreDir 默认路径、UNI_MEMORY_STORE_DIR 与 UNI_MEMORY_TEST_HOME 隔离", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-paths-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const customStore = path.join(tmp, "custom-store")

    withEnv({ UNI_MEMORY_TEST_HOME: fakeHome, UNI_MEMORY_STORE_DIR: undefined }, () => {
      const env = resolveEnv()
      assert.equal(env.homeDir, path.resolve(fakeHome))
      assert.equal(env.globalStoreDir, path.join(path.resolve(fakeHome), ".uni-memory"))
    })

    withEnv({ UNI_MEMORY_TEST_HOME: fakeHome, UNI_MEMORY_STORE_DIR: customStore }, () => {
      const env = resolveEnv()
      assert.equal(env.globalStoreDir, path.resolve(customStore))
    })

    withEnv({ UNI_MEMORY_TEST_HOME: fakeHome, UNI_MEMORY_STORE_DIR: customStore }, () => {
      const explicitStore = path.join(tmp, "explicit-store")
      const env = resolveEnv({ globalStoreDir: explicitStore })
      assert.equal(env.globalStoreDir, path.resolve(explicitStore))
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("1.2 UUID 项目目录布局、原子写入与 registry.json 损坏自动重建", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-gs-"))
  try {
    const env = resolveEnv({ homeDir: path.join(tmp, "home") })
    const regPath = globalRegistryPath(env)

    // 初始状态下读取 registry 不会创建 ~/.uni-memory 目录
    const emptyRead = readRegistry(env)
    assert.equal(emptyRead.exists, false)
    assert.equal(emptyRead.rebuilt, false)
    assert.equal(fs.existsSync(env.globalStoreDir), false)

    // 创建全局项目
    const created = createGlobalProject(
      {
        name: "demo-app",
        gitCommonDirs: [path.join(tmp, "repo", ".git")],
        remoteUrls: ["github.com/acme/demo-app"],
        paths: [path.join(tmp, "repo")],
      },
      env,
    )
    assert.match(created.uuid, /^[0-9a-f-]{36}$/i)
    assert.equal(fs.existsSync(globalProjectMetaPath(created.uuid, env)), true)
    assert.equal(fs.existsSync(regPath), true)

    // 确认没有遗留原子写入临时文件
    const dirEntries = fs.readdirSync(env.globalStoreDir)
    assert.equal(dirEntries.some((f) => f.includes(".tmp-")), false)

    // 更新 meta 并同步 registry
    const updated = saveProjectMetaAndSyncRegistry(
      { ...created.meta, name: "demo-app-renamed", paths: [...created.meta.paths, path.join(tmp, "repo-wt")] },
      env,
    )
    assert.equal(updated.name, "demo-app-renamed")
    assert.equal(readProjectMeta(created.uuid, env).paths.length, 2)
    assert.equal(checkGlobalStoreHealth(env).errors.length, 0)

    // 删除 registry.json 后自动重建
    fs.unlinkSync(regPath)
    const afterMissing = readRegistry(env)
    assert.equal(afterMissing.rebuilt, true)
    assert.equal(afterMissing.registry.projects[created.uuid].name, "demo-app-renamed")
    assert.equal(fs.existsSync(regPath), true)

    // 破坏 registry.json 后自动重建
    fs.writeFileSync(regPath, "{broken json", "utf8")
    assert.ok(checkGlobalStoreHealth(env).errors.length > 0)
    const afterCorrupt = readRegistry(env)
    assert.equal(afterCorrupt.rebuilt, true)
    assert.equal(afterCorrupt.registry.projects[created.uuid].uuid, created.uuid)
    assert.equal(checkGlobalStoreHealth(env).errors.length, 0)

    // registry 指向不存在的项目目录时 health 检测报错
    const badReg = JSON.parse(fs.readFileSync(regPath, "utf8"))
    badReg.projects["00000000-0000-4000-8000-000000000000"] = { uuid: "00000000-0000-4000-8000-000000000000" }
    fs.writeFileSync(regPath, JSON.stringify(badReg), "utf8")
    assert.equal(fs.existsSync(globalProjectDir("00000000-0000-4000-8000-000000000000", env)), false)
    assert.ok(checkGlobalStoreHealth(env).errors.some((e) => e.includes("不存在的项目目录")))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

test("1.3 normalizeRemoteUrl 将 SSH/HTTPS/带凭据/不同后缀远程地址归一化一致", () => {
  const expected = "github.com/acme/demo-repo"
  assert.equal(normalizeRemoteUrl("git@github.com:Acme/Demo-Repo.git"), expected)
  assert.equal(normalizeRemoteUrl("https://github.com/acme/demo-repo.git"), expected)
  assert.equal(normalizeRemoteUrl("https://user:secret_token@github.com/Acme/Demo-Repo/"), expected)
  assert.equal(normalizeRemoteUrl("ssh://git@github.com:22/acme/demo-repo.git"), expected)
  assert.equal(normalizeRemoteUrl("git://github.com/acme/demo-repo"), expected)
  assert.equal(normalizeRemoteUrl("ssh://git@gitlab.internal:2222/Team/App.git"), "gitlab.internal:2222/team/app")
})

test("1.3 双键识别覆盖多 git worktree、SSH/HTTPS 重 clone、非 Git 子目录与项目级优先", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-ident-"))
  try {
    const env = resolveEnv({ homeDir: path.join(tmp, "home") })

    // 1. 初始化真实 Git 仓库 + linked worktree
    const mainRepo = path.join(tmp, "main-repo")
    fs.mkdirSync(mainRepo, { recursive: true })
    git(mainRepo, ["init", "-b", "main"])
    git(mainRepo, ["config", "user.name", "Tester"])
    git(mainRepo, ["config", "user.email", "tester@example.com"])
    fs.writeFileSync(path.join(mainRepo, "README.md"), "hello\n", "utf8")
    git(mainRepo, ["add", "."])
    git(mainRepo, ["commit", "-m", "init"])
    git(mainRepo, ["remote", "add", "origin", "git@github.com:Acme/WorktreeApp.git"])

    const wtRepo = path.join(tmp, "wt-feat")
    git(mainRepo, ["worktree", "add", "-b", "feat", wtRepo])

    const mainId = getProjectIdentity(mainRepo)
    const wtId = getProjectIdentity(wtRepo)
    assert.equal(mainId.isGit, true)
    assert.equal(wtId.isGit, true)
    assert.equal(mainId.gitCommonDir, wtId.gitCommonDir)
    assert.equal(wtId.defaultName, "main-repo")

    const created = createGlobalProject(
      {
        name: mainId.defaultName,
        gitCommonDirs: [mainId.gitCommonDir],
        remoteUrls: [mainId.remoteUrl],
        paths: [mainId.rootPath],
      },
      env,
    )

    // linked worktree 经由 gitCommonDir 命中同一 UUID，并自动补充路径
    const wtResolved = resolveMemoryStore(wtRepo, { env })
    assert.equal(wtResolved.scope, "global")
    assert.equal(wtResolved.uuid, created.uuid)
    assert.equal(wtResolved.matchedBy, "gitCommonDir")
    assert.equal(readProjectMeta(created.uuid, env).paths.includes(wtId.rootPath), true)

    // 2. 新建独立 clone，仅 remote URL 相同（使用 HTTPS 格式），命中同一 UUID 并自动补全 gitCommonDir
    const reclonedRepo = path.join(tmp, "recloned-repo")
    fs.mkdirSync(reclonedRepo, { recursive: true })
    git(reclonedRepo, ["init", "-b", "main"])
    git(reclonedRepo, ["remote", "add", "origin", "https://github.com/acme/worktreeapp"])

    const recloneResolved = resolveMemoryStore(reclonedRepo, { env })
    assert.equal(recloneResolved.scope, "global")
    assert.equal(recloneResolved.uuid, created.uuid)
    assert.equal(recloneResolved.matchedBy, "remoteUrl")
    const recloneId = getProjectIdentity(reclonedRepo)
    assert.equal(readProjectMeta(created.uuid, env).gitCommonDirs.includes(recloneId.gitCommonDir), true)

    // 3. 项目级 docs/memory/ 优先并暴露 shadowedGlobal
    fs.mkdirSync(path.join(mainRepo, "docs", "memory"), { recursive: true })
    const dualResolved = resolveMemoryStore(mainRepo, { env })
    assert.equal(dualResolved.scope, "project")
    assert.equal(dualResolved.storeDir, path.join(mainRepo, "docs", "memory"))
    assert.equal(dualResolved.shadowedGlobal?.uuid, created.uuid)

    // 4. 非 Git 目录与深层子目录通过已注册路径解析
    const nonGitRoot = path.join(tmp, "plain-project")
    const nonGitSub = path.join(nonGitRoot, "packages", "web", "src")
    fs.mkdirSync(nonGitSub, { recursive: true })
    const nonGitId = getProjectIdentity(nonGitRoot)
    assert.equal(nonGitId.isGit, false)
    const plainGlobal = createGlobalProject(
      {
        name: "plain-project",
        paths: [nonGitId.rootPath],
      },
      env,
    )
    assert.equal(findRegisteredRoot(nonGitSub, env), fs.realpathSync(nonGitRoot))
    const subResolved = resolveMemoryStore(nonGitSub, { env })
    assert.equal(subResolved.scope, "global")
    assert.equal(subResolved.uuid, plainGlobal.uuid)

    // 未初始化目录返回 scope: none
    const emptyDir = path.join(tmp, "uninitialized")
    fs.mkdirSync(emptyDir, { recursive: true })
    assert.equal(resolveMemoryStore(emptyDir, { env }).scope, "none")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

function runBin(cwd, args, { homeDir, expectFail = false } = {}) {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      UNI_MEMORY_TEST_HOME: homeDir,
      UNI_MEMORY_STORE_DIR: "",
    },
  })
  if (expectFail) {
    assert.notEqual(res.status, 0, `expected failure for ${args.join(" ")}, got stdout=${res.stdout}`)
  } else {
    assert.equal(res.status, 0, `unexpected failure for ${args.join(" ")}: stderr=${res.stderr}\nstdout=${res.stdout}`)
  }
  return res
}

test("2.2 scope===none 时 context/search 优雅提示未初始化且不创建任何目录", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-none-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const repo = path.join(tmp, "fresh-repo")
    fs.mkdirSync(repo, { recursive: true })
    git(repo, ["init", "-b", "main"])

    const ctxOut = runBin(repo, ["context", "src/app.ts"], { homeDir: fakeHome })
    assert.match(ctxOut.stdout, /未初始化/)
    const ctxJson = JSON.parse(runBin(repo, ["context", "src/app.ts", "--json"], { homeDir: fakeHome }).stdout)
    assert.equal(ctxJson.initialized, false)
    assert.equal(ctxJson.scope, "none")

    const searchOut = runBin(repo, ["search", "缓存"], { homeDir: fakeHome })
    assert.match(searchOut.stdout, /未初始化/)
    const searchJson = JSON.parse(runBin(repo, ["search", "缓存", "--json"], { homeDir: fakeHome }).stdout)
    assert.equal(searchJson.initialized, false)

    assert.equal(fs.existsSync(path.join(repo, "docs", "memory")), false)
    assert.equal(fs.existsSync(path.join(fakeHome, ".uni-memory")), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

for (const backend of ["markdown", "sqlite"]) {
  test(
    `2.2 全局 ${backend} 后端全命令等价性、零仓库污染与跨分支 worktree check 提示`,
    { skip: backend === "sqlite" && !supportsSqlite() },
    () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `um-g-${backend}-`))
    try {
      const fakeHome = path.join(tmp, "home")
      const env = resolveEnv({ homeDir: fakeHome })
      const mainRepo = path.join(tmp, "repo-main")
      fs.mkdirSync(path.join(mainRepo, "src"), { recursive: true })
      fs.writeFileSync(path.join(mainRepo, "src", "core.mjs"), "export const v = 1\n", "utf8")
      git(mainRepo, ["init", "-b", "main"])
      git(mainRepo, ["config", "user.name", "Tester"])
      git(mainRepo, ["config", "user.email", "tester@example.com"])
      git(mainRepo, ["add", "."])
      git(mainRepo, ["commit", "-m", "init"])

      // 创建 linked worktree 并在 feat 分支新增分支专属文件
      const wtRepo = path.join(tmp, "repo-wt")
      git(mainRepo, ["worktree", "add", "-b", "feat-branch", wtRepo])
      fs.writeFileSync(path.join(wtRepo, "src", "feat-only.mjs"), "export const f = 2\n", "utf8")

      // 预设全局存储
      const id = getProjectIdentity(mainRepo)
      const created = createGlobalProject(
        {
          name: id.defaultName,
          gitCommonDirs: [id.gitCommonDir],
          paths: [id.rootPath],
        },
        env,
      )
      updateProjectConfig(mainRepo, { storage: backend }, { storeDir: created.dir })
      if (backend === "sqlite") {
        initSqliteDb({ storeDir: created.dir, scope: "global" })
      }

      // 在 worktree 中创建记忆（引用仅存在于 feat 分支的 src/feat-only.mjs）
      runBin(
        wtRepo,
        [
          "new",
          "--title",
          "全局缓存写入规范",
          "--type",
          "decision",
          "--scope",
          "cache",
          "--tags",
          "cache,global",
          "--sources",
          "src/core.mjs,src/feat-only.mjs",
          "--body",
          "## 结论\n\n全局模式下所有工作树共享同一份记忆库。",
        ],
        { homeDir: fakeHome },
      )

      // 在主仓库立即检索到 worktree 刚写的记忆
      const searchRes = JSON.parse(runBin(mainRepo, ["search", "全局缓存", "--json"], { homeDir: fakeHome }).stdout)
      assert.equal(searchRes.total, 1)
      const memId = searchRes.items[0].id

      const ctxRes = JSON.parse(runBin(mainRepo, ["context", "src/core.mjs", "--json"], { homeDir: fakeHome }).stdout)
      assert.equal(ctxRes.items.length, 1)
      assert.equal(ctxRes.items[0].id, memId)

      // edit / get / pin / unpin / stats / check 均正常工作
      runBin(mainRepo, ["edit", memId, "--append-log", "主仓库补充复核"], { homeDir: fakeHome })
      const got = JSON.parse(runBin(mainRepo, ["get", memId, "--json"], { homeDir: fakeHome }).stdout)
      assert.match(got.body, /主仓库补充复核/)

      runBin(mainRepo, ["pin", memId], { homeDir: fakeHome })
      const stats = collectStats(mainRepo, { noGit: true, env })
      assert.equal(stats.scope, "global")
      assert.equal(stats.uuid, created.uuid)
      assert.equal(stats.storage, backend)
      assert.equal(stats.pinnedCount, 1)
      runBin(mainRepo, ["unpin", memId], { homeDir: fakeHome })

      // 跨分支 check 提示：main 分支没有 src/feat-only.mjs，警告应说明全局多工作树可能位于其他分支
      const checkedMain = checkMemory(mainRepo, { noGit: true, env })
      assert.equal(checkedMain.errors.length, 0)
      assert.ok(
        checkedMain.warnings.some(
          (w) => w.includes("src/feat-only.mjs") && w.includes("全局多工作树模式下可能位于其他分支"),
        ),
        `expected cross-branch hint in warnings, got: ${JSON.stringify(checkedMain.warnings)}`,
      )

      // 仓库目录零污染
      assert.equal(fs.existsSync(path.join(mainRepo, "docs", "memory")), false)
      assert.equal(fs.existsSync(path.join(wtRepo, "docs", "memory")), false)

      // clean 在全局模式不删除 meta.json
      runBin(mainRepo, ["clean"], { homeDir: fakeHome })
      assert.equal(fs.existsSync(globalProjectMetaPath(created.uuid, env)), true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
}

test("4.1 init 两步交互、完整参数、多 worktree 重复 init 与双存储并存提醒", { skip: !supportsSqlite() }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-init-global-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const env = resolveEnv({ homeDir: fakeHome })

    // 1. init --help 包含完整参数说明
    const helpOut = runBin(tmp, ["init", "--help"], { homeDir: fakeHome }).stdout
    assert.match(helpOut, /--scope <project\|global>/)
    assert.match(helpOut, /-g, --global/)
    assert.match(helpOut, /--name <项目名>/)
    assert.match(helpOut, /--storage <markdown\|sqlite>/)

    // 2. 两步交互：先选 global，再选 sqlite -> 仓库零文件污染
    const repoInteractive = path.join(tmp, "repo-two-step")
    fs.mkdirSync(repoInteractive, { recursive: true })
    git(repoInteractive, ["init", "-b", "main"])
    git(repoInteractive, ["config", "user.name", "Tester"])
    git(repoInteractive, ["config", "user.email", "tester@example.com"])
    fs.writeFileSync(path.join(repoInteractive, "index.js"), "console.log(1)\n", "utf8")
    git(repoInteractive, ["add", "."])
    git(repoInteractive, ["commit", "-m", "init"])

    const steps = []
    await runInitCommand(["--target", repoInteractive, "--name", "MyGlobalApp"], {
      env,
      isTTY: true,
      selectScope: async ({ items }) => {
        steps.push(["scope", items.map((i) => i.id)])
        return "global"
      },
      selectStorage: async ({ items }) => {
        steps.push(["storage", items.map((i) => i.id)])
        return "sqlite"
      },
    })
    assert.deepEqual(steps, [
      ["scope", ["project", "global"]],
      ["storage", ["markdown", "sqlite"]],
    ])
    assert.equal(fs.existsSync(path.join(repoInteractive, "docs", "memory")), false)
    assert.equal(git(repoInteractive, ["status", "--short"]), "")

    const resolved1 = resolveMemoryStore(repoInteractive, { env })
    assert.equal(resolved1.scope, "global")
    assert.equal(resolved1.meta.name, "MyGlobalApp")
    assert.equal(fs.existsSync(path.join(resolved1.storeDir, "memory.db")), true)

    // 3. 在 linked worktree 中重复 init：不弹窗、不重复创建 UUID，直接复用已有全局记录
    const wtDir = path.join(tmp, "repo-two-step-wt")
    git(repoInteractive, ["worktree", "add", "-b", "dev", wtDir])
    let reprompted = false
    await runInitCommand(["--target", wtDir], {
      env,
      isTTY: true,
      selectScope: async () => {
        reprompted = true
        return "global"
      },
      selectStorage: async () => {
        reprompted = true
        return "markdown"
      },
    })
    assert.equal(reprompted, false)
    const repeatRes = initProject({ projectRoot: wtDir, env })
    assert.equal(repeatRes.scope, "global")
    assert.equal(repeatRes.alreadyExists, true)
    assert.equal(repeatRes.uuid, resolved1.uuid)
    assert.equal(Object.keys(readRegistry(env).registry.projects).length, 1)

    // 4. 显式 --scope project 在已有全局记录的仓库初始化 docs/memory/：发出双存储遮蔽警告
    const dualRes = initProject({ projectRoot: repoInteractive, env, scope: "project", storage: "markdown" })
    assert.equal(dualRes.scope, "project")
    assert.equal(fs.existsSync(path.join(repoInteractive, "docs", "memory", "RULES.md")), true)
    assert.ok(dualRes.warnings.some((w) => w.includes(resolved1.uuid) && w.includes("优先")))

    // 5. Node < 22.5 两步交互选 global 时跳过第 2 步直接建全局 Markdown
    const repoLowNode = path.join(tmp, "repo-low-node")
    fs.mkdirSync(repoLowNode, { recursive: true })
    let storagePrompted = false
    await runInitCommand(["--target", repoLowNode], {
      env,
      isTTY: true,
      nodeVersion: "20.19.0",
      selectScope: async () => "global",
      selectStorage: async () => {
        storagePrompted = true
        return "sqlite"
      },
    })
    assert.equal(storagePrompted, false)
    const lowResolved = resolveMemoryStore(repoLowNode, { env })
    assert.equal(lowResolved.scope, "global")
    assert.equal(fs.existsSync(path.join(lowResolved.storeDir, "INDEX.md")), true)
    assert.equal(fs.existsSync(path.join(lowResolved.storeDir, "memory.db")), false)

    // 6. 非交互 --yes 默认 project + markdown；CLI -g --storage sqlite --yes 正常工作
    const repoDefault = path.join(tmp, "repo-default")
    fs.mkdirSync(repoDefault, { recursive: true })
    runBin(repoDefault, ["init", "--yes"], { homeDir: fakeHome })
    assert.equal(fs.existsSync(path.join(repoDefault, "docs", "memory", "INDEX.md")), true)

    const repoGlobalFlag = path.join(tmp, "repo-g-flag")
    fs.mkdirSync(repoGlobalFlag, { recursive: true })
    runBin(repoGlobalFlag, ["init", "-g", "--storage", "sqlite", "--name", "CliGlobal", "--yes"], {
      homeDir: fakeHome,
    })
    assert.equal(fs.existsSync(path.join(repoGlobalFlag, "docs", "memory")), false)
    const gFlagStatus = JSON.parse(runBin(repoGlobalFlag, ["status", "--json"], { homeDir: fakeHome }).stdout)
    assert.equal(gFlagStatus.scope, "global")
    assert.equal(gFlagStatus.storage, "sqlite")
    assert.equal(gFlagStatus.name, "CliGlobal")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("4.2 跨作用域与跨格式组合迁移（backup/keep-source/clean/冲突拦截/校验失败回滚/剥离本机路径）", { skip: !supportsSqlite() }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-mig-scope-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const env = resolveEnv({ homeDir: fakeHome })
    const repo = path.join(tmp, "repo")
    fs.mkdirSync(repo, { recursive: true })
    git(repo, ["init", "-b", "main"])
    git(repo, ["config", "user.name", "Tester"])
    git(repo, ["config", "user.email", "tester@example.com"])

    // 初始化 project + markdown，并写入 active、draft、archived 与自定义配置
    initProject({ projectRoot: repo, env, scope: "project", storage: "markdown" })
    updateProjectConfig(repo, { storage: "markdown", writeMode: "by-type" })

    runBin(
      repo,
      [
        "new",
        "--title",
        "核心鉴权决策",
        "--type",
        "decision",
        "--tags",
        "auth,jwt",
        "--active",
        "--pinned",
        "--body",
        "## 结论\n\n统一使用短期 JWT 令牌。",
      ],
      { homeDir: fakeHome },
    )
    runBin(
      repo,
      [
        "new",
        "--title",
        "草稿缓存规范",
        "--type",
        "convention",
        "--tags",
        "cache",
        "--draft",
        "--body",
        "## 结论\n\n草稿内容待审核。",
      ],
      { homeDir: fakeHome },
    )
    const archDir = path.join(repo, "docs", "memory", "archive", "2024-06")
    fs.mkdirSync(archDir, { recursive: true })
    fs.writeFileSync(
      path.join(archDir, "2024-06-01-legacy.md"),
      `---\nid: "2024-06-01-legacy"\ntitle: "旧版历史归档"\ntype: pitfall\nstatus: stale\nscope: general\ntags: ["old"]\nsources: []\ncreated: 2024-06-01\nupdated: 2024-06-01\nconfidence: low\n---\n\n# 旧版历史归档\n\n## 结论\n\n已归档。\n`,
      "utf8",
    )

    // 将 docs/memory 纳入 Git 追踪，验证迁出时触发 Git 删除提醒
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "track docs/memory"])

    // 1. project/markdown -> global/sqlite（一步跨作用域+跨格式迁移）
    const p2gOut = runBin(repo, ["migrate", "--scope", "global", "--to", "sqlite"], { homeDir: fakeHome })
    assert.match(p2gOut.stdout, /project\/markdown -> global\/sqlite/)
    assert.match(p2gOut.stdout, /backup-project-memory/)
    assert.match(p2gOut.stderr, /Git 追踪文件/)

    // 原 docs/memory 已移走，全局存储立即生效
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory")), false)
    const statusAfterP2G = JSON.parse(runBin(repo, ["status", "--json"], { homeDir: fakeHome }).stdout)
    assert.equal(statusAfterP2G.scope, "global")
    assert.equal(statusAfterP2G.storage, "sqlite")
    assert.equal(fs.existsSync(path.join(statusAfterP2G.storeDir, "backup-project-memory", "RULES.md")), true)

    // 配置与全部记忆完整保留
    const globalCfg = JSON.parse(fs.readFileSync(path.join(statusAfterP2G.storeDir, "config.json"), "utf8"))
    assert.equal(globalCfg.writeMode, "by-type")
    const statsGlobal = collectStats(repo, { noGit: true, env })
    assert.equal(statsGlobal.total, 2)
    assert.equal(statsGlobal.archivedCount, 1)
    assert.equal(statsGlobal.pinnedCount, 1)

    // 2. global/sqlite -> project/markdown（迁回项目级，剥离本机路径，生成 RULES.md，默认保留全局备份）
    const g2pOut = runBin(repo, ["migrate", "--scope", "project", "--to", "markdown"], { homeDir: fakeHome })
    assert.match(g2pOut.stdout, /global\/sqlite -> project\/markdown/)
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory", "RULES.md")), true)
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory", "INDEX.md")), true)
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory", "archive", "2024-06", "2024-06-01-legacy.md")), true)

    const projCfg = JSON.parse(fs.readFileSync(path.join(repo, "docs", "memory", "config.json"), "utf8"))
    assert.equal(projCfg.storage, "markdown")
    assert.equal(projCfg.writeMode, "by-type")
    assert.equal(projCfg.uuid, undefined)
    assert.equal(projCfg.paths, undefined)
    assert.equal(projCfg.gitCommonDirs, undefined)
    assert.equal(projCfg.remoteUrls, undefined)
    // 原全局备份默认保留
    assert.equal(fs.existsSync(statusAfterP2G.storeDir), true)

    // 3. 目标冲突保护：已存在匹配的全局 UUID，未传 --force 拒绝 migrate --scope global
    assert.throws(
      () => migrateStorage(repo, { scope: "global", env }),
      (err) => err.message.includes("--force"),
    )

    // 4. --keep-source + --force 迁移到全局时保留原 docs/memory/
    const keepRes = migrateStorage(repo, { scope: "global", keepSource: true, force: true, env })
    assert.equal(keepRes.sourceAction, "kept")
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory")), true)

    // 5. 移除 docs/memory 后，测试 global -> project --clean 彻底清理全局目录并注销 registry
    fs.rmSync(path.join(repo, "docs", "memory"), { recursive: true, force: true })
    const cleanBack = migrateStorage(repo, { scope: "project", to: "sqlite", clean: true, env })
    assert.equal(cleanBack.sourceAction, "deleted")
    assert.equal(fs.existsSync(statusAfterP2G.storeDir), false)
    assert.equal(readRegistry(env).registry.projects[statusAfterP2G.uuid], undefined)
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory", "memory.db")), true)
    assert.equal(fs.existsSync(path.join(repo, "docs", "memory", ".gitignore")), true)

    // 6. 校验失败回滚测试：在 project/markdown 放入含密钥的非法条目，迁到 global 必须中止并清理临时目录，原 docs/memory 完好
    const badRepo = path.join(tmp, "bad-repo")
    fs.mkdirSync(badRepo, { recursive: true })
    initProject({ projectRoot: badRepo, env, scope: "project", storage: "markdown" })
    fs.writeFileSync(
      path.join(badRepo, "docs", "memory", "2026-12-11-secret.md"),
      `---\nid: "2026-12-11-secret"\ntitle: "泄露密钥"\ntype: pitfall\nstatus: active\nscope: general\ntags: ["sec"]\nsources: []\ncreated: 2026-12-11\nupdated: 2026-12-11\nconfidence: high\n---\n\n# 泄露密钥\n\nAKIAQ9W8E7R6T5Y4U3I2\n`,
      "utf8",
    )
    assert.throws(
      () => migrateStorage(badRepo, { scope: "global", env }),
      (err) => err.message.includes("回滚"),
    )
    assert.equal(fs.existsSync(path.join(badRepo, "docs", "memory", "2026-12-11-secret.md")), true)
    assert.equal(resolveMemoryStore(badRepo, { env }).scope, "project")

    // 7. moveDirectorySafe 基本移动能力验证
    const mvSrc = path.join(tmp, "mv-src")
    const mvDest = path.join(tmp, "mv-dest")
    fs.mkdirSync(mvSrc, { recursive: true })
    fs.writeFileSync(path.join(mvSrc, "a.txt"), "ok", "utf8")
    moveDirectorySafe(mvSrc, mvDest)
    assert.equal(fs.existsSync(mvSrc), false)
    assert.equal(fs.readFileSync(path.join(mvDest, "a.txt"), "utf8"), "ok")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("Windows 跨平台路径归一化、盘符根保护与 file:///C%3A/ 远程 URL 解析", () => {
  // 1. 跨平台同步的 Windows 路径在 POSIX 主机读取不被篡改
  assert.equal(normalizeComparePath("C:\\Users\\Alice\\MyRepo\\", { platform: "darwin" }), "c:/users/alice/myrepo")
  assert.equal(normalizeComparePath("C:\\", { platform: "darwin" }), "c:/")
  assert.equal(normalizeComparePath("\\\\Server\\Share\\Repo\\", { platform: "darwin" }), "//server/share/repo")

  // 2. POSIX 路径在 Windows 主机读取不被强加盘符且保留原大小写
  assert.equal(normalizeComparePath("/Users/alice/repo/", { platform: "win32" }), "/Users/alice/repo")

  // 3. meta.json 混合 macOS 与 Windows 路径反序列化保持原样
  const meta = normalizeProjectMeta({
    uuid: "11111111-1111-4111-8111-111111111111",
    name: "sync-app",
    paths: ["C:\\Users\\Alice\\App", "/Users/alice/app"],
    gitCommonDirs: ["C:/Users/Alice/App/.git", "/Users/alice/app/.git"],
  })
  assert.ok(meta.paths.includes("c:/users/alice/app"))
  assert.ok(meta.gitCommonDirs.includes("c:/users/alice/app/.git"))

  // 4. Windows 本地 file://（含 %3A 编码）与盘符路径归一化一致
  const expectedWin = "c:/users/alice/bare"
  assert.equal(normalizeRemoteUrl("file:///C:/Users/Alice/bare.git", { platform: "win32" }), expectedWin)
  assert.equal(normalizeRemoteUrl("file:///C%3A/Users/Alice/bare.git", { platform: "win32" }), expectedWin)
  assert.equal(normalizeRemoteUrl("C:\\Users\\Alice\\bare.git", { platform: "win32" }), expectedWin)
  assert.equal(normalizeRemoteUrl("C:/Users/Alice/bare.git", { platform: "win32" }), expectedWin)
})

test("P1 回归：并发创建全局项目不丢 registry 登记、隐藏临时目录不误报、两阶段交换失败自动回滚", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-p1-reg-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const env = resolveEnv({ homeDir: fakeHome })
    const moduleUrl = new URL("../src/global-store.mjs", import.meta.url).href

    // 1. 6 个子进程并发调用 createGlobalProject，验证 registry.json 不丢任何一个项目
    const workerCount = 6
    await Promise.all(
      Array.from({ length: workerCount }, (_, idx) => {
        const script = `
          import { createGlobalProject } from ${JSON.stringify(moduleUrl)};
          createGlobalProject({ name: "app-${idx}", paths: [${JSON.stringify(path.join(tmp, `app-${idx}`))}] }, { globalStoreDir: ${JSON.stringify(env.globalStoreDir)} });
        `
        return new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            stdio: ["ignore", "pipe", "pipe"],
          })
          let err = ""
          child.stderr.on("data", (d) => {
            err += d.toString()
          })
          child.on("close", (code) => {
            if (code === 0) resolve()
            else reject(new Error(`worker ${idx} exited ${code}: ${err}`))
          })
        })
      }),
    )

    const reg = readRegistry(env, { autoRebuild: false }).registry
    assert.equal(Object.keys(reg.projects).length, workerCount)
    assert.equal(checkGlobalStoreHealth(env).errors.length, 0)

    // 2. 残留的隐藏临时目录不会让 checkGlobalStoreHealth 误报
    fs.mkdirSync(path.join(env.globalStoreDir, "projects", ".orphan.migrate-tmp-999"), { recursive: true })
    assert.equal(checkGlobalStoreHealth(env).errors.length, 0)

    // 3. moveDirectorySafe 两阶段交换：若 src 不存在导致搬运失败，原 dest 必须自动恢复
    const existingDest = path.join(tmp, "dest-keep")
    fs.mkdirSync(existingDest, { recursive: true })
    fs.writeFileSync(path.join(existingDest, "keep.txt"), "precious", "utf8")
    assert.throws(() => moveDirectorySafe(path.join(tmp, "non-existent-src"), existingDest))
    assert.equal(fs.readFileSync(path.join(existingDest, "keep.txt"), "utf8"), "precious")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("P1 回归：多 worktree 解绑后不被其他 worktree 自动复活，非 Git 子目录可精准解绑", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-p1-unbind-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const env = resolveEnv({ homeDir: fakeHome })

    // 1. 主仓库 + linked worktree 均绑定同一全局项目
    const mainRepo = path.join(tmp, "main-repo")
    fs.mkdirSync(mainRepo, { recursive: true })
    git(mainRepo, ["init", "-b", "main"])
    git(mainRepo, ["config", "user.name", "Tester"])
    git(mainRepo, ["config", "user.email", "tester@example.com"])
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "1\n", "utf8")
    git(mainRepo, ["add", "."])
    git(mainRepo, ["commit", "-m", "init"])
    git(mainRepo, ["remote", "add", "origin", "https://github.com/acme/wt-unbind.git"])

    const wtRepo = path.join(tmp, "wt-repo")
    git(mainRepo, ["worktree", "add", "-b", "feat", wtRepo])

    initProject({ projectRoot: mainRepo, env, scope: "global", storage: "markdown" })
    // 触发 worktree 自动补全绑定（把 wtRepo 路径写入 meta.paths）
    const wtBefore = resolveMemoryStore(wtRepo, { env })
    assert.equal(wtBefore.scope, "global")

    // 在主仓库解绑后，worktree 也不再匹配且不会把主仓库自动“复活”写回
    unbindGlobalProject(mainRepo, { env })
    assert.equal(resolveMemoryStore(wtRepo, { env }).scope, "none")
    assert.equal(resolveMemoryStore(mainRepo, { env }).scope, "none")

    // 2. 非 Git 项目从子目录直接 unbind，精准移除已注册祖先路径
    const plainRoot = path.join(tmp, "plain-root")
    const plainSub = path.join(plainRoot, "packages", "sub")
    fs.mkdirSync(plainSub, { recursive: true })
    initProject({ projectRoot: plainRoot, env, scope: "global", storage: "markdown" })
    assert.equal(resolveMemoryStore(plainSub, { env }).scope, "global")

    unbindGlobalProject(plainSub, { env })
    assert.equal(resolveMemoryStore(plainSub, { env }).scope, "none")
    assert.equal(resolveMemoryStore(plainRoot, { env }).scope, "none")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("P2 回归：migrate 漏传 --scope/--to 参数值报错拦截，global->project 校验失败回滚不残留空 docs 目录", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "um-p2-mig-"))
  try {
    const fakeHome = path.join(tmp, "home")
    const env = resolveEnv({ homeDir: fakeHome })
    const repo = path.join(tmp, "repo")
    fs.mkdirSync(repo, { recursive: true })

    const initRes = initProject({ projectRoot: repo, env, scope: "global", storage: "markdown" })

    // 1. --scope 漏传值（即使带了 --to sqlite）必须报错拦截，不能静默执行同作用域迁移
    const missScope = runBin(repo, ["migrate", "--to", "sqlite", "--scope"], {
      homeDir: fakeHome,
      expectFail: true,
    })
    assert.match(missScope.stderr, /--scope 缺少作用域参数/)
    const missTo = runBin(repo, ["migrate", "--scope", "project", "--to"], {
      homeDir: fakeHome,
      expectFail: true,
    })
    assert.match(missTo.stderr, /--to 缺少目标后端参数/)

    // 2. global -> project 遇到非法条目校验失败回滚后，不得在干净仓库残留空 docs/ 目录
    fs.writeFileSync(
      path.join(initRes.storeDir, "2026-12-12-secret.md"),
      `---\nid: "2026-12-12-secret"\ntitle: "含密钥测试"\ntype: pitfall\nstatus: active\nscope: general\ntags: ["sec"]\nsources: []\ncreated: 2026-12-12\nupdated: 2026-12-12\nconfidence: high\n---\n\n# 含密钥测试\n\nAKIAQ9W8E7R6T5Y4U3I2\n`,
      "utf8",
    )
    assert.throws(() => migrateStorage(repo, { scope: "project", env }), /回滚/)
    assert.equal(fs.existsSync(path.join(repo, "docs")), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
