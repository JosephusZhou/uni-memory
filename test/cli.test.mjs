import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { createGlobalProject } from "../src/global-store.mjs"
import { detectInstallMode, resolveEnv } from "../src/paths.mjs"
import { supportsSqlite } from "../src/storage-sqlite.mjs"
import { upgradeCli } from "../src/upgrade.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CLI_BIN = path.join(REPO_ROOT, "bin", "uni-memory.mjs")
const INSTALL_SH = path.join(REPO_ROOT, "install.sh")
const INSTALL_PS1 = path.join(REPO_ROOT, "install.ps1")
const temps = []

function makeTempDir(prefix = "um-cli-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function runBin(args, { cwd = REPO_ROOT, homeDir, expectFail = false, extraEnv = {} } = {}) {
  const env = {
    ...process.env,
    ...(homeDir
      ? {
          HOME: homeDir,
          USERPROFILE: homeDir,
          UNI_MEMORY_TEST_HOME: homeDir,
          UNI_MEMORY_TEST_CLIS: "claude,pi",
          UNI_MEMORY_STORE_DIR: "",
          UNI_MEMORY_HOME: path.join(homeDir, ".local", "share", "uni-memory"),
          UNI_MEMORY_BIN_DIR: path.join(homeDir, ".local", "bin"),
        }
      : {}),
    ...extraEnv,
  }
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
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

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop(), { recursive: true, force: true })
  }
})

describe("Group 6: CLI 分发、install.sh 引导安装与 upgrade 自升级", () => {
  it("bin/uni-memory.mjs 支持 --version / --help / 未知命令报错，并串联全生命周期子命令", () => {
    const home = makeTempDir("um-e2e-home-")
    const proj = makeTempDir("um-e2e-proj-")
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true })
    fs.mkdirSync(path.join(home, ".pi"), { recursive: true })

    assert.match(runBin(["--version"], { homeDir: home }).stdout.trim(), /^\d+\.\d+\.\d+$/)
    const helpOut = runBin(["--help"], { homeDir: home }).stdout
    assert.match(helpOut, /uni-memory/)
    assert.match(helpOut, /\bget\b/)
    assert.match(helpOut, /\bedit\b/)
    assert.match(helpOut, /\bclean\b/)

    const bad = runBin(["no-such-cmd"], { homeDir: home, expectFail: true })
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /未知命令/)

    // 1. agents --json
    const agentsBefore = JSON.parse(runBin(["agents", "--json"], { homeDir: home }).stdout)
    assert.deepEqual(new Set(agentsBefore.detectedAgentIds), new Set(["claude-code", "pi"]))

    // 2. install -g --yes
    runBin(["install", "-g", "--yes"], { homeDir: home })
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "uni-memory", "SKILL.md")), true)
    assert.equal(fs.lstatSync(path.join(home, ".claude", "skills", "uni-memory")).isSymbolicLink(), true)
    assert.equal(fs.existsSync(path.join(home, ".pi", "agent", "AGENTS.md")), true)

    // 3. doctor -g 通过
    runBin(["doctor", "-g"], { homeDir: home })

    // 4. init + new + context + search + check + doctor（项目级）
    runBin(["init", "--target", proj], { cwd: proj, homeDir: home })
    runBin(
      [
        "new",
        "--title",
        "测试 CLI 全局安装后直接写记忆",
        "--type",
        "pitfall",
        "--tags",
        "cli,global",
        "--sources",
        "src/app.ts",
        "--root",
        proj,
      ],
      { cwd: proj, homeDir: home },
    )
    const searchOut = runBin(["search", "全局安装", "--brief", "--root", proj], { cwd: proj, homeDir: home }).stdout
    assert.match(searchOut, /测试 CLI 全局安装后直接写记忆/)
    const ctxOut = runBin(["context", "src/app.ts", "--root", proj], { cwd: proj, homeDir: home }).stdout
    assert.match(ctxOut, /测试 CLI 全局安装后直接写记忆/)
    // 源文件路径不存在会产生 check 警告但不产生错误
    runBin(["doctor", "--target", proj], { cwd: proj, homeDir: home })

    // 5. uninstall（项目级）与 uninstall -g（全局级）
    runBin(["uninstall", "--target", proj, "--yes"], { cwd: proj, homeDir: home })
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory")), true)
    runBin(["uninstall", "-g", "--yes"], { homeDir: home })
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "uni-memory")), false)
  })

  it("install.sh 本地默认复制到 UNI_MEMORY_HOME，--link 指向源码，PATH 缺失时打印提示", () => {
    const home = makeTempDir("um-sh-home-")
    const installHome = path.join(home, ".local", "share", "uni-memory")
    const binDir = path.join(home, ".local", "bin")
    const out = execFileSync("bash", [INSTALL_SH], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: home,
        UNI_MEMORY_HOME: installHome,
        UNI_MEMORY_BIN_DIR: binDir,
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    })
    assert.match(out, /已安装/)
    assert.match(out, /PATH 未包含/)
    assert.match(out, /下一步：/)
    assert.match(out, /uni-memory install -g/)
    assert.doesNotMatch(out, /update -g/)
    const installedBin = path.join(binDir, "uni-memory")
    assert.equal(fs.lstatSync(installedBin).isSymbolicLink(), true)
    assert.equal(fs.realpathSync(installedBin), fs.realpathSync(path.join(installHome, "bin", "uni-memory.mjs")))
    assert.equal(fs.existsSync(path.join(installHome, ".git")), false, "默认本地安装不复制 .git 垃圾")
    const ver = execFileSync(installedBin, ["--version"], { encoding: "utf8" }).trim()
    assert.match(ver, /^\d+\.\d+\.\d+$/)

    // --link 开发模式直接指向本地源码目录
    execFileSync("bash", [INSTALL_SH, "--link"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: home,
        UNI_MEMORY_HOME: installHome,
        UNI_MEMORY_BIN_DIR: binDir,
      },
      encoding: "utf8",
    })
    assert.equal(fs.realpathSync(installedBin), fs.realpathSync(CLI_BIN))

    // 已接入过全局 Agent 的再次安装 = 升级：提示 update -g，不再让人重跑 install -g
    fs.mkdirSync(path.join(home, ".agents", "skills", "uni-memory"), { recursive: true })
    const upgradeOut = execFileSync("bash", [INSTALL_SH], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: home,
        UNI_MEMORY_HOME: installHome,
        UNI_MEMORY_BIN_DIR: binDir,
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    })
    assert.match(upgradeOut, /已重新安装（版本未变）|已更新/)
    assert.match(upgradeOut, /下一步（升级）：/)
    assert.match(upgradeOut, /uni-memory update -g/)
    assert.doesNotMatch(upgradeOut, /运行 `uni-memory install -g`/)
  })

  it("upgrade 拒绝脏工作区；工作区干净时从 bare 仓库拉取更新并自动刷新全局 Skill", () => {
    const tmp = makeTempDir("um-upg-")
    const home = path.join(tmp, "home")
    const bare = path.join(tmp, "origin.git")
    const work = path.join(tmp, "work")
    const installedRepo = path.join(home, ".local", "share", "uni-memory")
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(bare, { recursive: true })

    // 1. 初始化 bare 仓库与初始提交（包含最小可运行的当前 CLI 代码）
    git(bare, ["init", "--bare"])
    git(tmp, ["clone", bare, work])
    git(work, ["config", "user.email", "test@example.com"])
    git(work, ["config", "user.name", "Test"])

    for (const rel of ["package.json", "bin", "src", "skill", "assets"]) {
      fs.cpSync(path.join(REPO_ROOT, rel), path.join(work, rel), { recursive: true })
    }
    git(work, ["add", "."])
    git(work, ["commit", "-m", "v1"])
    const branch = git(work, ["rev-parse", "--abbrev-ref", "HEAD"])
    git(work, ["push", "origin", branch])

    // 2. 克隆到 installedRepo 并先执行全局安装
    fs.mkdirSync(path.dirname(installedRepo), { recursive: true })
    git(tmp, ["clone", bare, installedRepo])
    const env = resolveEnv({ homeDir: home, cliHome: installedRepo })
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true })
    execFileSync(process.execPath, [path.join(installedRepo, "bin", "uni-memory.mjs"), "install", "-g", "--agents", "claude-code", "--yes"], {
      cwd: installedRepo,
      env: { ...process.env, HOME: home, UNI_MEMORY_TEST_HOME: home },
      encoding: "utf8",
    })

    // 3. 向远端推送一次更新（改动 skill/SKILL.md）
    fs.appendFileSync(path.join(work, "skill", "SKILL.md"), "\n<!-- UPGRADE_MARKER_V201 -->\n", "utf8")
    git(work, ["add", "skill/SKILL.md"])
    git(work, ["commit", "-m", "v201"])
    git(work, ["push", "origin", branch])

    // 4. 脏工作区应中止升级
    const dirtyFile = path.join(installedRepo, "dirty.tmp")
    fs.writeFileSync(dirtyFile, "uncommitted", "utf8")
    assert.throws(() => upgradeCli({ repoDir: installedRepo, env }), /未提交改动/)
    fs.unlinkSync(dirtyFile)

    // 5. 清理后升级：拉取最新提交并自动刷新 ~/.agents/skills/uni-memory/SKILL.md
    const res = upgradeCli({ repoDir: installedRepo, env })
    assert.equal(res.pulled, true)
    assert.equal(res.refreshed, true)
    assert.notEqual(res.beforeRev, res.afterRev)
    const syncedSkill = fs.readFileSync(path.join(home, ".agents", "skills", "uni-memory", "SKILL.md"), "utf8")
    assert.match(syncedSkill, /UPGRADE_MARKER_V201/)

    // 6. 非 git 目录升级应优雅返回升级指引而不报错
    const nonGitDir = makeTempDir("um-nongit-")
    const nonGitRes = upgradeCli({ repoDir: nonGitDir, env })
    assert.equal(nonGitRes.isGitRepo, false)
    assert.ok(nonGitRes.messages.some((m) => m.includes("npm install -g")))
  })

  it("update -g 与 install -g --refresh 不自动新增未接入 Agent，非交互卸载缺 --yes 时拒绝执行", () => {
    const home = makeTempDir("um-guard-home-")
    const proj = makeTempDir("um-guard-proj-")
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true })
    fs.mkdirSync(path.join(home, ".pi"), { recursive: true })

    // 仅接入 claude-code，不接入 pi
    runBin(["install", "-g", "--agents", "claude-code", "--yes"], { homeDir: home })
    assert.equal(fs.existsSync(path.join(home, ".pi", "agent", "AGENTS.md")), false)

    // update -g 与 install -g --refresh 均不得擅自接入未选的 pi
    runBin(["update", "-g"], { homeDir: home })
    assert.equal(fs.existsSync(path.join(home, ".pi", "agent", "AGENTS.md")), false)
    runBin(["install", "-g", "--refresh", "--yes"], { homeDir: home })
    assert.equal(fs.existsSync(path.join(home, ".pi", "agent", "AGENTS.md")), false)

    // 非交互模式不传 --yes 时，全局/项目卸载都必须拒绝执行并保留原文件
    const gRefused = runBin(["uninstall", "-g"], { homeDir: home, expectFail: true })
    assert.equal(gRefused.code, 1)
    assert.match(gRefused.stderr, /--yes/)
    assert.equal(fs.existsSync(path.join(home, ".agents", "skills", "uni-memory", "SKILL.md")), true)

    runBin(["install", "--target", proj, "--agents", "claude-code", "--yes"], { cwd: proj, homeDir: home })
    const pRefused = runBin(["uninstall", "--target", proj], { cwd: proj, homeDir: home, expectFail: true })
    assert.equal(pRefused.code, 1)
    assert.match(pRefused.stderr, /--yes/)
    assert.equal(fs.existsSync(path.join(proj, "AGENTS.md")), true)
  })

  it("install.sh 远程模式克隆 git 仓库安装，且缺少 node 时以非零码退出", () => {
    const tmp = makeTempDir("um-sh-remote-")
    const home = path.join(tmp, "home")
    const bare = path.join(tmp, "origin.git")
    const work = path.join(tmp, "work")
    const installHome = path.join(home, ".local", "share", "uni-memory")
    const binDir = path.join(home, ".local", "bin")
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(bare, { recursive: true })

    git(bare, ["init", "--bare"])
    git(tmp, ["clone", bare, work])
    git(work, ["config", "user.email", "test@example.com"])
    git(work, ["config", "user.name", "Test"])
    for (const rel of ["package.json", "bin", "src", "skill", "assets", "install.sh"]) {
      fs.cpSync(path.join(REPO_ROOT, rel), path.join(work, rel), { recursive: true })
    }
    git(work, ["add", "."])
    git(work, ["commit", "-m", "init"])
    const branch = git(work, ["rev-parse", "--abbrev-ref", "HEAD"])
    git(work, ["push", "origin", branch])

    const out = execFileSync("bash", [INSTALL_SH], {
      cwd: tmp,
      env: {
        ...process.env,
        HOME: home,
        UNI_MEMORY_REMOTE: "1",
        UNI_MEMORY_REPO: bare,
        UNI_MEMORY_REF: branch,
        UNI_MEMORY_HOME: installHome,
        UNI_MEMORY_BIN_DIR: binDir,
      },
      encoding: "utf8",
    })
    assert.match(out, /uni-memory install -g/)
    assert.equal(fs.existsSync(path.join(installHome, ".git")), true)
    assert.equal(fs.lstatSync(path.join(binDir, "uni-memory")).isSymbolicLink(), true)

    // 缺少 node 时报错退出
    assert.throws(
      () =>
        execFileSync("/bin/bash", [INSTALL_SH], {
          cwd: REPO_ROOT,
          env: { HOME: home, PATH: "/nonexistent" },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      (err) => err.status !== 0 && /Node\.js >= 18/.test(String(err.stderr)),
    )

    // 远程浅克隆后新增分支并切换到新分支（验证 --no-single-branch 与 upgrade --ref）
    git(work, ["checkout", "-b", "dev"])
    fs.appendFileSync(path.join(work, "skill", "SKILL.md"), "\n<!-- DEV_BRANCH_MARKER -->\n", "utf8")
    git(work, ["add", "skill/SKILL.md"])
    git(work, ["commit", "-m", "dev branch commit"])
    git(work, ["push", "origin", "dev"])

    const env = resolveEnv({ homeDir: home, cliHome: installHome, binDir })
    const upgDev = upgradeCli({ repoDir: installHome, env, ref: "dev" })
    assert.equal(upgDev.pulled, true)
    assert.match(fs.readFileSync(path.join(installHome, "skill", "SKILL.md"), "utf8"), /DEV_BRANCH_MARKER/)

    // install.sh 默认本地复制：目标与源码同目录时绝不删光自己
    const sameDirCopy = execFileSync("bash", [path.join(installHome, "install.sh")], {
      cwd: installHome,
      env: {
        ...process.env,
        HOME: home,
        UNI_MEMORY_HOME: installHome,
        UNI_MEMORY_BIN_DIR: binDir,
      },
      encoding: "utf8",
    })
    assert.match(sameDirCopy, /跳过复制/)
    assert.equal(fs.existsSync(path.join(installHome, "bin", "uni-memory.mjs")), true)
  })

  it("install.ps1 满足 PS 5.1/7+ 静态约束：纯 ASCII 无 BOM、默认仓库与必需参数齐全", () => {
    const raw = fs.readFileSync(INSTALL_PS1)
    assert.equal(raw.length > 0, true)
    // 无 UTF-8 BOM (EF BB BF)，避免 irm ... | iex 管道执行失败
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false)
    // 纯 ASCII，避免 Windows PowerShell 5.1 按系统 ANSI 代码页解析乱码
    for (let i = 0; i < raw.length; i += 1) {
      assert.ok(raw[i] <= 0x7f, `install.ps1 第 ${i} 字节包含非 ASCII 字符: 0x${raw[i].toString(16)}`)
    }

    const text = raw.toString("utf8")
    assert.match(text, /https:\/\/github\.com\/JosephusZhou\/uni-memory\.git/)
    // 升级场景必须提示 update -g，而不是让用户重跑 install -g
    assert.match(text, /uni-memory update -g/)
    assert.match(text, /previousVersion/)
    assert.doesNotMatch(text, /zhousenfeng\/uni-memory/)
    for (const token of [
      "--link",
      "--add-to-path",
      "--help",
      "UNI_MEMORY_REPO",
      "UNI_MEMORY_REF",
      "UNI_MEMORY_HOME",
      "UNI_MEMORY_BIN_DIR",
      "UNI_MEMORY_REMOTE",
      "uni-memory.cmd",
    ]) {
      assert.ok(text.includes(token), `install.ps1 缺少关键声明或参数: ${token}`)
    }
  })

  it("未知选项与缺值选项立即报错拦截，避免静默误执行", () => {
    const home = makeTempDir("um-flags-home-")
    const proj = makeTempDir("um-flags-proj-")

    const badDryRun = runBin(["uninstall", "-g", "--dryrun", "--yes"], { homeDir: home, expectFail: true })
    assert.match(badDryRun.stderr, /未知选项/)

    const missingAgents = runBin(["install", "-g", "--agents", "--yes"], { homeDir: home, expectFail: true })
    assert.match(missingAgents.stderr, /缺少参数值/)

    const missingTarget = runBin(["init", "--target", "--dry-run"], { cwd: proj, homeDir: home, expectFail: true })
    assert.match(missingTarget.stderr, /缺少目录参数/)
    assert.equal(fs.existsSync(path.join(proj, "--dry-run")), false)

    const badUpgrade = runBin(["upgrade", "--bogus"], { homeDir: home, expectFail: true })
    assert.match(badUpgrade.stderr, /未知选项/)

    const badStorage = runBin(["init", "--target", proj, "--storage", "mysql"], { cwd: proj, homeDir: home, expectFail: true })
    assert.match(badStorage.stderr, /--storage/)
  })

  it("init --storage sqlite 端到端闭环（init -> new --body -> get -> edit -> search -> check -> doctor）", { skip: !supportsSqlite() }, () => {
    const home = makeTempDir("um-e2e-sqlite-home-")
    const proj = makeTempDir("um-e2e-sqlite-proj-")
    fs.mkdirSync(path.join(home, ".pi"), { recursive: true })
    runBin(["install", "-g", "--yes"], { homeDir: home })

    const initOut = runBin(["init", "--target", proj, "--storage", "sqlite"], { cwd: proj, homeDir: home })
    assert.match(initOut.stdout, /sqlite/)
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory", "memory.db")), true)
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory", ".gitignore")), true)

    const newOut = runBin(
      [
        "new",
        "--root",
        proj,
        "--title",
        "SQLite 端到端缓存约定",
        "--type",
        "convention",
        "--tags",
        "sqlite,cache",
        "--body",
        "## 结论\n\n通过 CLI 一步写入并校验。",
      ],
      { cwd: proj, homeDir: home },
    )
    assert.match(newOut.stdout, /docs\/memory\/memory\.db/)
    const searchJson = JSON.parse(runBin(["search", "--root", proj, "缓存", "--json"], { cwd: proj, homeDir: home }).stdout)
    assert.equal(searchJson.total, 1)
    const id = searchJson.items[0].id

    const got = JSON.parse(runBin(["get", "--root", proj, id, "--json"], { cwd: proj, homeDir: home }).stdout)
    assert.match(got.body, /通过 CLI 一步写入/)

    const editOut = runBin(["edit", "--root", proj, id, "--append-log", "端到端补充记录"], { cwd: proj, homeDir: home })
    assert.match(editOut.stdout, /docs\/memory\/memory\.db/)
    runBin(["check", "--root", proj], { cwd: proj, homeDir: home })
    runBin(["doctor", "--target", proj], { cwd: proj, homeDir: home })
  })

  it("自动识别 5 种安装形式（git-clone / local-copy / local-link / npm-global / npm-link）并分流 upgrade 行为", () => {
    const tmp = makeTempDir("um-modes-")
    const home = path.join(tmp, "home")
    const env = resolveEnv({ homeDir: home })
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(env.binDir, { recursive: true })

    // 1. local-copy：cliHome 内无 .git
    fs.mkdirSync(path.join(env.cliHome, "bin"), { recursive: true })
    fs.writeFileSync(path.join(env.cliHome, "bin", "uni-memory.mjs"), "#!/usr/bin/env node\n", "utf8")
    const copyMode = detectInstallMode({ repoDir: env.cliHome, env, entryScript: env.cliBinPath })
    assert.equal(copyMode.mode, "local-copy")
    const copyRes = upgradeCli({ repoDir: env.cliHome, env, entryScript: env.cliBinPath })
    assert.equal(copyRes.mode, "local-copy")
    assert.equal(copyRes.pulled, false)
    assert.ok(copyRes.messages.some((m) => m.includes("install.sh")))

    // 2. git-clone：cliHome 内有 .git
    fs.mkdirSync(path.join(env.cliHome, ".git"), { recursive: true })
    const gitCloneMode = detectInstallMode({ repoDir: env.cliHome, env, entryScript: env.cliBinPath })
    assert.equal(gitCloneMode.mode, "git-clone")

    // 3. npm-global：位于 node_modules/uni-memory 下
    const npmGlobalDir = path.join(tmp, "npm-prefix", "lib", "node_modules", "uni-memory")
    fs.mkdirSync(path.join(npmGlobalDir, "bin"), { recursive: true })
    fs.writeFileSync(path.join(npmGlobalDir, "bin", "uni-memory.mjs"), "#!/usr/bin/env node\n", "utf8")
    const npmGlobalMode = detectInstallMode({
      repoDir: npmGlobalDir,
      env,
      entryScript: path.join(npmGlobalDir, "bin", "uni-memory.mjs"),
    })
    assert.equal(npmGlobalMode.mode, "npm-global")
    const npmGlobalRes = upgradeCli({
      repoDir: npmGlobalDir,
      env,
      entryScript: path.join(npmGlobalDir, "bin", "uni-memory.mjs"),
    })
    assert.equal(npmGlobalRes.mode, "npm-global")
    assert.equal(npmGlobalRes.pulled, false)
    assert.ok(npmGlobalRes.messages.some((m) => m.includes("npm install -g uni-memory@latest")))
    assert.ok(npmGlobalRes.messages.some((m) => m.includes("git+https://github.com/JosephusZhou/uni-memory.git")))

    // 4. local-link：~/.local/bin/uni-memory 软链到独立开发源码目录
    const devRepo = path.join(tmp, "dev-repo")
    fs.mkdirSync(path.join(devRepo, "bin"), { recursive: true })
    fs.mkdirSync(path.join(devRepo, ".git"), { recursive: true })
    const devEntry = path.join(devRepo, "bin", "uni-memory.mjs")
    fs.writeFileSync(devEntry, "#!/usr/bin/env node\n", "utf8")
    fs.symlinkSync(devEntry, env.cliBinPath)
    const localLinkMode = detectInstallMode({ repoDir: devRepo, env, entryScript: env.cliBinPath })
    assert.equal(localLinkMode.mode, "local-link")
    const localLinkRes = upgradeCli({ repoDir: devRepo, env, entryScript: env.cliBinPath })
    assert.equal(localLinkRes.mode, "local-link")
    assert.equal(localLinkRes.pulled, false)
    assert.ok(localLinkRes.messages.some((m) => m.includes("跳过自动 git pull")))
    assert.throws(() => upgradeCli({ repoDir: devRepo, env, entryScript: env.cliBinPath, ref: "main" }), /不支持通过 --ref/)

    // 4b. Windows install.ps1 --link 相对路径 shim 也能识别为 local-link
    fs.unlinkSync(env.cliBinPath)
    const relWinEntry = path.relative(env.binDir, devEntry).replaceAll("/", "\\")
    fs.writeFileSync(path.join(env.binDir, "uni-memory.cmd"), `@echo off\r\nnode "%~dp0${relWinEntry}" %*\r\n`, "utf8")
    const relShimMode = detectInstallMode({ repoDir: devRepo, env, entryScript: devEntry })
    assert.equal(relShimMode.mode, "local-link")

    // 5. npm-link：npm prefix/bin/uni-memory 软链到独立开发源码目录
    const npmBin = path.join(tmp, "npm-prefix", "bin", "uni-memory")
    fs.mkdirSync(path.dirname(npmBin), { recursive: true })
    fs.symlinkSync(devEntry, npmBin)
    const npmLinkMode = detectInstallMode({ repoDir: devRepo, env, entryScript: npmBin })
    assert.equal(npmLinkMode.mode, "npm-link")
    const npmLinkRes = upgradeCli({ repoDir: devRepo, env, entryScript: npmBin })
    assert.equal(npmLinkRes.mode, "npm-link")
    assert.equal(npmLinkRes.pulled, false)
    assert.ok(npmLinkRes.messages.some((m) => m.includes("npm uninstall -g uni-memory")))
  })

  it("status / projects / bind / unbind 端到端闭环（含快速探针、模糊前缀、防串台与解绑不删数据）", () => {
    const tmp = makeTempDir("um-cli-global-")
    const homeDir = path.join(tmp, "home")
    const env = resolveEnv({ homeDir })

    // 1. 未初始化目录：status 退出 0 且提示未初始化；status --check 输出 no-project 并以 2 退出；不建目录
    const repoA = path.join(tmp, "repo-a")
    fs.mkdirSync(repoA, { recursive: true })
    const plainStatus = runBin(["status"], { cwd: repoA, homeDir })
    assert.match(plainStatus.stdout, /不在任何项目内/)
    const checkFail = runBin(["status", "--check"], { cwd: repoA, homeDir, expectFail: true })
    assert.equal(checkFail.code, 2)
    assert.match(checkFail.stdout, /no-project/)
    assert.match(checkFail.stderr, /--root/)
    assert.equal(fs.existsSync(path.join(repoA, "docs", "memory")), false)

    // 1b. 在 git 仓库内但未启用记忆：应区分成 uninitialized 并以 1 退出（不得与 no-project 混淆）
    const repoNoMemory = path.join(tmp, "repo-no-memory")
    fs.mkdirSync(repoNoMemory, { recursive: true })
    git(repoNoMemory, ["init", "-q"])
    const repoCheck = runBin(["status", "--check"], { cwd: repoNoMemory, homeDir, expectFail: true })
    assert.equal(repoCheck.code, 1)
    assert.match(repoCheck.stdout, /uninitialized/)

    // 2. 创建两个同前缀全局项目用于验证模糊前缀与唯一前缀匹配
    const p1 = createGlobalProject({ uuid: "aaab1111-0000-4000-8000-000000000001", name: "alpha-app" }, env)
    const p2 = createGlobalProject({ uuid: "aaab2222-0000-4000-8000-000000000002", name: "beta-app" }, env)

    // projects --json 展示两个项目
    const projJson = JSON.parse(runBin(["projects", "--json"], { cwd: repoA, homeDir }).stdout)
    assert.equal(projJson.total, 2)
    assert.ok(projJson.projects.some((p) => p.uuid === p1.uuid && p.name === "alpha-app"))
    assert.ok(projJson.projects.some((p) => p.uuid === p2.uuid && p.name === "beta-app"))
    const projText = runBin(["projects"], { cwd: repoA, homeDir }).stdout
    assert.match(projText, /alpha-app/)
    assert.match(projText, /beta-app/)

    // 3. bind 模糊前缀报错并列出候选
    const ambig = runBin(["bind", "aaab"], { cwd: repoA, homeDir, expectFail: true })
    assert.match(ambig.stderr, /多个全局项目/)
    assert.match(ambig.stderr, /aaab1111/)
    assert.match(ambig.stderr, /aaab2222/)

    // 4. bind 唯一前缀成功，随后 status --check 返回 0 且写入记忆落在 p1 目录
    const bind1 = runBin(["bind", "aaab1111"], { cwd: repoA, homeDir })
    assert.match(bind1.stdout, /aaab1111/)
    const checkOk = runBin(["status", "--check"], { cwd: repoA, homeDir })
    assert.match(checkOk.stdout, /global:markdown:aaab1111/)
    // 4b. 在仓库外（此处为 tmp）用 --root 指回仓库：探针同样返回 0，避免 Agent 因 cwd 不对而误报未初始化
    const checkFromOutside = runBin(["status", "--check", "--root", repoA], { cwd: tmp, homeDir })
    assert.match(checkFromOutside.stdout, /global:markdown:aaab1111/)
    runBin(
      ["new", "--title", "全局绑定后写入测试", "--type", "decision", "--tags", "bind", "--body", "## 结论\n\n绑定生效。"],
      { cwd: repoA, homeDir },
    )
    const projAfterWrite = JSON.parse(runBin(["projects", "--json"], { cwd: repoA, homeDir }).stdout)
    assert.equal(projAfterWrite.projects.find((p) => p.uuid === p1.uuid).activeCount, 1)

    // 5. rename 修改当前全局项目名、幂等修改、以及 --uuid 前缀跨目录修改与模糊前缀拦截
    const renamed = runBin(["rename", "Alpha Renamed"], { cwd: repoA, homeDir })
    assert.match(renamed.stdout, /alpha-app -> Alpha Renamed/)
    assert.equal(JSON.parse(runBin(["status", "--json"], { cwd: repoA, homeDir }).stdout).name, "Alpha Renamed")
    const renamedSame = runBin(["rename", "Alpha Renamed"], { cwd: repoA, homeDir })
    assert.match(renamedSame.stdout, /未变化/)

    const renamedByUuid = runBin(["rename", "Beta Renamed", "--uuid", "aaab2222"], { cwd: tmp, homeDir })
    assert.match(renamedByUuid.stdout, /beta-app -> Beta Renamed/)
    const projAfterRename = JSON.parse(runBin(["projects", "--json"], { cwd: tmp, homeDir }).stdout)
    assert.equal(projAfterRename.projects.find((p) => p.uuid === p1.uuid).name, "Alpha Renamed")
    assert.equal(projAfterRename.projects.find((p) => p.uuid === p2.uuid).name, "Beta Renamed")

    const renameAmbig = runBin(["rename", "BadName", "--uuid", "aaab"], { cwd: tmp, homeDir, expectFail: true })
    assert.match(renameAmbig.stderr, /多个全局项目/)
    runBin(["rename"], { cwd: repoA, homeDir, expectFail: true })
    runBin(["rename", "NoBind"], { cwd: tmp, homeDir, expectFail: true })

    // 6. 防串台：已绑定 p1 时不带 --force 拒绝改绑 p2；带 --force 允许改绑
    const conflict = runBin(["bind", "aaab2222"], { cwd: repoA, homeDir, expectFail: true })
    assert.match(conflict.stderr, /已绑定到全局项目/)
    const forced = runBin(["bind", "aaab2222", "--force"], { cwd: repoA, homeDir })
    assert.match(forced.stdout, /已同时解除原绑定/)
    const statusP2 = JSON.parse(runBin(["status", "--json"], { cwd: repoA, homeDir }).stdout)
    assert.equal(statusP2.uuid, p2.uuid)

    // 7. docs/memory/ 存在时项目级优先，status 报告 shadowedGlobal 警告，且不带 --force 拒绝 bind，rename 拒绝修改项目级目录
    fs.mkdirSync(path.join(repoA, "docs", "memory"), { recursive: true })
    const dualStatus = JSON.parse(runBin(["status", "--json"], { cwd: repoA, homeDir }).stdout)
    assert.equal(dualStatus.scope, "project")
    assert.equal(dualStatus.shadowedGlobal?.uuid, p2.uuid)
    const blockByProject = runBin(["bind", "aaab1111"], { cwd: repoA, homeDir, expectFail: true })
    assert.match(blockByProject.stderr, /docs\/memory\//)
    const renameProjectErr = runBin(["rename", "ShouldFail"], { cwd: repoA, homeDir, expectFail: true })
    assert.match(renameProjectErr.stderr, /仅全局记忆项目支持修改项目名/)

    // 7. 移除 docs/memory/ 后执行 unbind：解除绑定，status --check 失败，但 p2 目录与 p1 记忆数据完好无损
    fs.rmSync(path.join(repoA, "docs"), { recursive: true, force: true })
    const unbound = runBin(["unbind"], { cwd: repoA, homeDir })
    assert.match(unbound.stdout, /已解除/)
    runBin(["status", "--check"], { cwd: repoA, homeDir, expectFail: true })
    assert.equal(fs.existsSync(p1.dir), true)
    assert.equal(fs.existsSync(p2.dir), true)
    assert.equal(
      fs.readdirSync(p1.dir).some((f) => f.endsWith(".md") && f !== "INDEX.md"),
      true,
    )
  })

  it("status --check 四态探针：已启用 / uninitialized / no-project / unavailable 各自独立，退出码与 token 一致", () => {
    const tmp = makeTempDir("um-probe-")
    const homeDir = path.join(tmp, "home")
    const env = resolveEnv({ homeDir })

    // 已启用（全局 sqlite）的仓库
    const repo = path.join(tmp, "repo")
    fs.mkdirSync(repo, { recursive: true })
    git(repo, ["init", "-q"])
    const proj = createGlobalProject({ uuid: "bbbb1111-0000-4000-8000-000000000001", name: "probe" }, env)
    fs.writeFileSync(path.join(proj.dir, "config.json"), JSON.stringify({ storage: "sqlite" }, null, 2))
    runBin(["bind", "bbbb1111"], { cwd: repo, homeDir })

    if (supportsSqlite()) {
      const okProbe = runBin(["status", "--check"], { cwd: repo, homeDir })
      assert.equal(okProbe.code, 0)
      assert.match(okProbe.stdout, /global:sqlite:bbbb1111/)
      const okJson = JSON.parse(runBin(["status", "--json", "--check"], { cwd: repo, homeDir }).stdout)
      assert.equal(okJson.reason, "ok")
      assert.equal(okJson.usable, true)
    } else {
      // 已启用但当前 Node 读不了 SQLite：必须报 unavailable(3)，不能伪装成未初始化(1)
      const blocked = runBin(["status", "--check"], { cwd: repo, homeDir, expectFail: true })
      assert.equal(blocked.code, 3)
      assert.match(blocked.stdout, /unavailable:sqlite:node-/)
      assert.match(blocked.stderr, /22\.5/)
      const blockedJson = JSON.parse(
        runBin(["status", "--json", "--check"], { cwd: repo, homeDir, expectFail: true }).stdout,
      )
      assert.equal(blockedJson.reason, "unavailable")
      assert.equal(blockedJson.usable, false)
    }

    // 仓库内未启用：uninitialized(1)
    const plainRepo = path.join(tmp, "plain-repo")
    fs.mkdirSync(plainRepo, { recursive: true })
    git(plainRepo, ["init", "-q"])
    const uninit = runBin(["status", "--check"], { cwd: path.join(plainRepo), homeDir, expectFail: true })
    assert.equal(uninit.code, 1)
    assert.match(uninit.stdout, /^uninitialized$/m)

    // 仓库外（cwd 未落在任何项目内）：no-project(2)
    // 同时放入 ~/.opencode（opencode 的全局配置目录），验证家目录不会因此被当成项目根
    fs.mkdirSync(path.join(homeDir, ".opencode"), { recursive: true })
    const outside = path.join(homeDir, "scratch")
    fs.mkdirSync(outside, { recursive: true })
    const noProject = runBin(["status", "--check"], { cwd: outside, homeDir, expectFail: true })
    assert.equal(noProject.code, 2)
    assert.match(noProject.stdout, /^no-project$/m)
    assert.match(noProject.stderr, /--root/)

    // HOME 与 UNI_MEMORY_TEST_HOME 不一致时，家目录判定必须跟 CLI 的 home 解析走同一套优先级：
    // 假家目录里放了 ~/.opencode，从它下面的子目录探针仍应是 no-project(2)，不能被误判成“未初始化”(1)
    const realHome = path.join(tmp, "real-home")
    const fakeHome = path.join(tmp, "fake-home")
    fs.mkdirSync(realHome, { recursive: true })
    fs.mkdirSync(path.join(fakeHome, ".opencode"), { recursive: true })
    const fakeOutside = path.join(fakeHome, "scratch")
    fs.mkdirSync(fakeOutside, { recursive: true })
    const mismatchedHome = runBin(["status", "--check"], {
      cwd: fakeOutside,
      homeDir: realHome,
      expectFail: true,
      extraEnv: { UNI_MEMORY_TEST_HOME: fakeHome },
    })
    assert.equal(mismatchedHome.code, 2)
    assert.match(mismatchedHome.stdout, /^no-project$/m)
  })
})
