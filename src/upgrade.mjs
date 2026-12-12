import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { PACKAGE_ROOT, detectInstallMode, resolveEnv } from "./paths.mjs"

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function parseUpgradeFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "-h" || token === "--help") flags.help = true
    else if (token === "--dry-run") flags.dryRun = true
    else if (token === "--refresh-only") flags.refreshOnly = true
    else if (token === "--ref") {
      const next = argv[i + 1]
      if (!next || next.startsWith("-")) {
        throw new Error("选项 --ref 缺少参数值（示例：--ref main）")
      }
      flags.ref = next
      i += 1
    } else if (token.startsWith("--ref=")) {
      const val = token.slice("--ref=".length)
      if (!val) throw new Error("选项 --ref 缺少参数值（示例：--ref main）")
      flags.ref = val
    } else {
      throw new Error(`未知选项：${token}。运行 uni-memory upgrade --help 查看可用选项`)
    }
  }
  return flags
}

export function upgradeCli({
  repoDir = PACKAGE_ROOT,
  env,
  entryScript = process.argv[1],
  ref = null,
  refreshOnly = false,
  dryRun = false,
} = {}) {
  const resolvedEnv = env || resolveEnv()
  const dir = path.resolve(repoDir)
  const installInfo = detectInstallMode({ repoDir: dir, env: resolvedEnv, entryScript })
  const isGitRepo = installInfo.isGitRepo
  let pulled = false
  let beforeRev = null
  let afterRev = null
  let refreshed = false
  const messages = []

  if (!refreshOnly) {
    if (installInfo.mode === "npm-global") {
      messages.push(`当前安装方式：${installInfo.label}（${installInfo.packageRoot}）。`)
      messages.push("为避免包管理器权限或平台文件锁问题，请手动执行以下升级命令：")
      messages.push("  npm install -g uni-memory@latest")
      messages.push("  （若通过 GitHub 仓库安装，请改用：npm install -g git+https://github.com/JosephusZhou/uni-memory.git）")
      messages.push("升级完成后请运行 `uni-memory update -g` 刷新全局技能与提示词。")
      return { ok: true, mode: installInfo.mode, isGitRepo: false, pulled: false, refreshed: false, messages }
    }

    if (installInfo.mode === "local-copy") {
      messages.push(`当前安装方式：${installInfo.label}（${installInfo.packageRoot}，无 .git 目录）。`)
      messages.push("请回到原源码目录拉取最新代码后重新运行 `bash install.sh`（Windows 运行 `install.ps1`），或改用远程安装后即可使用 `uni-memory upgrade`。")
      messages.push("如仅需刷新全局技能与提示词，请运行 `uni-memory update -g`。")
      return { ok: true, mode: installInfo.mode, isGitRepo: false, pulled: false, refreshed: false, messages }
    }

    if (installInfo.mode === "unknown" || !isGitRepo) {
      messages.push(`当前安装目录（${dir}）不是 Git 仓库（可能通过 npm 全局安装或压缩包安装）。`)
      messages.push("若通过 npm 安装，请运行 `npm install -g uni-memory@latest` 升级 CLI，然后运行 `uni-memory update -g` 刷新全局资产。")
      return { ok: true, mode: installInfo.mode, isGitRepo: false, pulled: false, refreshed: false, messages }
    }

    if (installInfo.mode === "npm-link" || installInfo.mode === "local-link") {
      if (ref) {
        throw new Error(
          `当前安装方式为${installInfo.label}，不支持通过 --ref ${ref} 切换分支；请在源码目录（${installInfo.packageRoot}）自行使用 git checkout。`,
        )
      }
      messages.push(`当前安装方式：${installInfo.label}（源码目录：${installInfo.packageRoot}）。`)
      messages.push("已跳过自动 git pull，避免覆盖本地开发分支；请自行在源码目录更新代码。")
      if (installInfo.mode === "npm-link") {
        messages.push("如需解除 npm 全局链接，可手动执行：")
        messages.push("  npm uninstall -g uni-memory")
      }
    } else {
      const dirty = git(dir, ["status", "--porcelain"])
      if (dirty) {
        throw new Error(
          `升级中止：安装目录 ${dir} 存在未提交改动。请先清理或暂存本地改动后再重试，或使用 --refresh-only 仅刷新全局资产。`,
        )
      }

      beforeRev = git(dir, ["rev-parse", "--short", "HEAD"])
      if (dryRun) {
        messages.push(`干跑：将在 ${dir} 执行 git fetch 与 pull${ref ? `（目标 ref：${ref}）` : ""}`)
      } else {
        git(dir, ["fetch", "--tags", "--prune", "origin"])
        if (ref) {
          // 兼容旧的 --single-branch 浅克隆：显式拉取目标 ref
          try {
            git(dir, ["fetch", "origin", ref])
          } catch {
            // 可能是本地已存在的 commit/tag，继续尝试 checkout
          }
          let hasRemoteBranch = false
          try {
            git(dir, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${ref}`])
            hasRemoteBranch = true
          } catch {
            hasRemoteBranch = false
          }
          if (hasRemoteBranch) {
            git(dir, ["checkout", "-B", ref, `origin/${ref}`])
          } else {
            git(dir, ["checkout", ref])
          }
          // 若目标是本地分支且存在对应远程分支，尝试 fast-forward 拉取
          try {
            git(dir, ["symbolic-ref", "-q", "HEAD"])
            git(dir, ["pull", "--ff-only", "origin", ref])
          } catch {
            // detached HEAD（如 tag 或 commit）无需 pull
          }
        } else {
          git(dir, ["pull", "--ff-only"])
        }
        afterRev = git(dir, ["rev-parse", "--short", "HEAD"])
        pulled = true
        messages.push(
          beforeRev === afterRev
            ? `CLI 已是最新版本（${afterRev}）`
            : `CLI 已更新：${beforeRev} -> ${afterRev}`,
        )
      }
    }
  }

  // 若全局 Skill 已安装，使用升级后的新版 bin/uni-memory.mjs 刷新全局资产
  const hasGlobalInstall = fs.existsSync(path.join(resolvedEnv.canonicalGlobalSkillDir, "SKILL.md"))
  if (hasGlobalInstall) {
    if (dryRun) {
      messages.push("干跑：随后将运行 `uni-memory update -g` 刷新全局 Skill 与已接入的全局提示词块")
    } else {
      const binEntry = path.join(dir, "bin", "uni-memory.mjs")
      const childEnv = {
        ...process.env,
        HOME: resolvedEnv.homeDir,
        USERPROFILE: resolvedEnv.homeDir,
        UNI_MEMORY_HOME: resolvedEnv.cliHome,
        UNI_MEMORY_BIN_DIR: resolvedEnv.binDir,
        UNI_MEMORY_STORE_DIR: resolvedEnv.globalStoreDir,
      }
      if (env || process.env.UNI_MEMORY_TEST_HOME) {
        childEnv.UNI_MEMORY_TEST_HOME = resolvedEnv.homeDir
      }
      try {
        execFileSync(process.execPath, [binEntry, "update", "-g"], {
          cwd: dir,
          env: childEnv,
          encoding: "utf8",
          stdio: "pipe",
        })
      } catch (err) {
        const detail = String(err?.stderr || err?.stdout || err?.message || err).trim()
        throw new Error(`CLI 代码已更新，但刷新全局资产失败：${detail}`)
      }
      refreshed = true
      messages.push("已自动刷新全局 Skill 与已接入 Agent 的全局提示词块")
    }
  } else {
    messages.push("未检测到全局安装，已跳过全局资产刷新（可运行 `uni-memory install -g` 接入 Agent）")
  }

  return {
    ok: true,
    mode: installInfo.mode,
    isGitRepo,
    pulled,
    beforeRev,
    afterRev,
    refreshed,
    messages,
  }
}

export async function runUpgradeCommand(rawArgs = [], options = {}) {
  const flags = parseUpgradeFlags(rawArgs)
  if (flags.help) {
    console.log(`uni-memory upgrade — 按安装方式升级 CLI（Git 自动拉取 / npm 输出命令）并刷新全局资产

用法：
  uni-memory upgrade [选项]

选项：
  --ref <branch|tag>    切换到指定分支或标签（仅 Git 克隆模式支持）
  --refresh-only        不拉取 Git，仅刷新全局资产
  --dry-run             仅预览将要执行的步骤
  -h, --help            显示帮助`)
    return
  }

  const res = upgradeCli({
    repoDir: options.repoDir || PACKAGE_ROOT,
    env: options.env || resolveEnv(),
    ref: flags.ref || null,
    refreshOnly: Boolean(flags.refreshOnly),
    dryRun: Boolean(flags.dryRun),
  })
  for (const msg of res.messages) {
    console.log(msg.startsWith("  ") ? msg : `✔ ${msg}`)
  }
}
