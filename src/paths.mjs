import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const PACKAGE_ROOT = path.resolve(__dirname, "..")
export const SKILL_SRC_DIR = path.join(PACKAGE_ROOT, "skill")
export const ASSETS_DIR = path.join(PACKAGE_ROOT, "assets")
export const SKILL_NAME = "uni-memory"

function realpathSafe(p) {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function lstatSafe(p) {
  try {
    return fs.lstatSync(p)
  } catch {
    return null
  }
}

function isWithinDir(targetPath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function isInsideNodeModules(p) {
  return path.resolve(p).split(path.sep).includes("node_modules")
}

export function findCommandsInPath(
  cmd,
  {
    platform = process.platform,
    pathEnv = process.env.PATH || "",
    pathExt = process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
    firstOnly = false,
  } = {},
) {
  if (!pathEnv || !cmd) return []
  const isWin = platform === "win32"
  const delimiter = isWin ? ";" : path.delimiter
  const names = [cmd]
  if (isWin && !path.extname(cmd)) {
    const seen = new Set(names)
    for (const rawExt of pathExt.split(";")) {
      const ext = rawExt.trim()
      if (!ext) continue
      for (const variant of [ext, ext.toLowerCase()]) {
        const name = `${cmd}${variant}`
        if (!seen.has(name)) {
          seen.add(name)
          names.push(name)
        }
      }
    }
  }
  const accessMode = isWin ? fs.constants.F_OK : fs.constants.X_OK
  const found = []
  const seenPaths = new Set()
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = isWin ? rawDir.trim().replace(/^"(.*)"$/, "$1") : rawDir
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (seenPaths.has(candidate)) continue
      try {
        fs.accessSync(candidate, accessMode)
        if (fs.statSync(candidate).isFile()) {
          seenPaths.add(candidate)
          found.push(candidate)
          if (firstOnly) return found
        }
      } catch {
        // ignore
      }
    }
  }
  return found
}

export function commandExistsInPath(cmd, options = {}) {
  return findCommandsInPath(cmd, { ...options, firstOnly: true }).length > 0
}

function defaultApplicationsDirs(platform, homeDir) {
  if (platform !== "win32") return ["/Applications", path.join(homeDir, "Applications")]
  // Windows 应用不落在统一目录：用户级安装目录、Program Files 与开始菜单快捷方式都要看
  const dirs = []
  const push = (base, ...rest) => {
    if (!base) return
    dirs.push(rest.length ? path.join(base, ...rest) : base)
  }
  push(process.env.LOCALAPPDATA, "Programs")
  push(process.env.PROGRAMFILES)
  push(process.env["PROGRAMFILES(X86)"])
  push(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs")
  push(process.env.PROGRAMDATA, "Microsoft", "Windows", "Start Menu", "Programs")
  return [...new Set(dirs)]
}

/**
 * 家目录的唯一解析入口（与 resolveEnv 同一套优先级），避免“CLI 认为的家”和
 * “os.homedir() 认为的家”不是同一个目录（测试/沙箱里 HOME 与 UNI_MEMORY_TEST_HOME 常常不一致）。
 */
export function resolveHomeDir(homeDir) {
  return path.resolve(homeDir || process.env.UNI_MEMORY_TEST_HOME || process.env.HOME || os.homedir())
}

export function resolveEnv(options = {}) {
  const homeDir = resolveHomeDir(options.homeDir)
  const cliHome = path.resolve(
    options.cliHome || process.env.UNI_MEMORY_HOME || path.join(homeDir, ".local", "share", "uni-memory"),
  )
  const binDir = path.resolve(
    options.binDir || process.env.UNI_MEMORY_BIN_DIR || path.join(homeDir, ".local", "bin"),
  )
  const globalStoreDir = path.resolve(
    options.globalStoreDir || process.env.UNI_MEMORY_STORE_DIR || path.join(homeDir, ".uni-memory"),
  )
  const canonicalGlobalSkillsDir = path.join(homeDir, ".agents", "skills")
  const canonicalGlobalSkillDir = path.join(canonicalGlobalSkillsDir, SKILL_NAME)

  const platform = options.platform || process.platform

  // Allow tests to disable host /Applications and PATH scanning
  const isolated = Boolean(options.homeDir || process.env.UNI_MEMORY_TEST_HOME)
  const testClis = new Set(
    String(process.env.UNI_MEMORY_TEST_CLIS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  )
  const applicationsDirs =
    options.applicationsDirs !== undefined
      ? options.applicationsDirs
      : isolated
        ? [path.join(homeDir, "Applications")]
        : defaultApplicationsDirs(platform, homeDir)

  const commandExists =
    options.commandExists !== undefined
      ? options.commandExists
      : isolated
        ? // 隔离模式下不扫真实 PATH；需要伪造已安装 CLI 的测试用 UNI_MEMORY_TEST_CLIS 指定
          (cmd) => testClis.has(cmd)
        : commandExistsInPath

  const findCommands =
    options.findCommands !== undefined
      ? options.findCommands
      : isolated
        ? () => []
        : findCommandsInPath

  const cliBinPath = path.join(binDir, "uni-memory")

  return {
    platform,
    homeDir,
    cliHome,
    binDir,
    globalStoreDir,
    cliBinPath,
    cliBinPaths: [cliBinPath, path.join(binDir, "uni-memory.cmd")],
    canonicalGlobalSkillsDir,
    canonicalGlobalSkillDir,
    applicationsDirs,
    commandExists,
    findCommands,
  }
}

function isCliBinLinkedTo(env, targetRealDir) {
  const expectedEntry = path.join(targetRealDir, "bin", "uni-memory.mjs")
  const normalizedAbs = expectedEntry.replaceAll("\\", "/")
  const caseInsensitive = process.platform === "win32" || /^[A-Za-z]:\//.test(normalizedAbs)
  const expectedNorm = caseInsensitive ? normalizedAbs.toLowerCase() : normalizedAbs
  const candidates = Array.isArray(env.cliBinPaths) && env.cliBinPaths.length ? env.cliBinPaths : [env.cliBinPath]
  for (const binPath of candidates) {
    if (!binPath) continue
    const st = lstatSafe(binPath)
    if (!st) continue
    if (st.isSymbolicLink()) {
      const target = realpathSafe(binPath)
      if (caseInsensitive ? target.toLowerCase() === expectedEntry.toLowerCase() : target === expectedEntry) {
        return true
      }
      continue
    }
    // Windows install.ps1 --link 会生成包含绝对或相对入口路径（%~dp0 / $(dirname "$0")）的文本 shim
    if (st.isFile() && st.size <= 4096) {
      try {
        const raw = fs.readFileSync(binPath, "utf8")
        const normalizedText = raw.replaceAll("%%", "%").replaceAll("'\\''", "'").replaceAll("\\", "/")
        const hay = caseInsensitive ? normalizedText.toLowerCase() : normalizedText
        if (hay.includes(expectedNorm)) return true
        const rel = path.relative(realpathSafe(path.dirname(binPath)), expectedEntry).replaceAll("\\", "/")
        if (rel) {
          const relNorm = caseInsensitive ? rel.toLowerCase() : rel
          if (hay.includes(`%~dp0${relNorm}`) || hay.includes(`/${relNorm}`)) return true
        }
      } catch {
        // ignore
      }
    }
  }
  return false
}

function isNpmLinkedEntry(entryScript, targetRealDir, env) {
  if (!entryScript) return false
  const entryAbs = path.resolve(entryScript)
  const entryReal = realpathSafe(entryAbs)
  const expectedEntry = path.join(targetRealDir, "bin", "uni-memory.mjs")
  if (entryReal !== expectedEntry || entryAbs === expectedEntry) return false
  if (isWithinDir(entryAbs, env.binDir) || isWithinDir(entryAbs, targetRealDir)) return false
  if (isInsideNodeModules(entryAbs)) return true
  return Boolean(lstatSafe(entryAbs)?.isSymbolicLink())
}

/**
 * 识别当前 CLI 的安装方式，供 upgrade / uninstall / doctor 分流处理。
 */
export function detectInstallMode({
  repoDir = PACKAGE_ROOT,
  env,
  entryScript = process.argv[1],
} = {}) {
  const resolvedEnv = env || resolveEnv()
  const dir = path.resolve(repoDir)
  const realDir = realpathSafe(dir)
  const cliHomeReal = realpathSafe(resolvedEnv.cliHome)
  const hasGit = fs.existsSync(path.join(realDir, ".git")) || fs.existsSync(path.join(dir, ".git"))
  const normalizedEntry = entryScript ? path.resolve(entryScript) : null

  let mode = "unknown"
  let label = "非 Git 目录"

  if (realDir === cliHomeReal) {
    if (hasGit) {
      mode = "git-clone"
      label = "Git 克隆安装（install.sh / install.ps1）"
    } else {
      mode = "local-copy"
      label = "本地源码拷贝安装（install.sh / install.ps1）"
    }
  } else if (isInsideNodeModules(realDir)) {
    mode = "npm-global"
    label = "npm 全局包安装"
  } else if (isNpmLinkedEntry(normalizedEntry, realDir, resolvedEnv)) {
    mode = "npm-link"
    label = "npm 本地链接模式（npm link）"
  } else if (isCliBinLinkedTo(resolvedEnv, realDir)) {
    mode = "local-link"
    label = "本地开发链接模式（install.sh --link / install.ps1 --link）"
  } else if (hasGit) {
    mode = "git-repo"
    label = "独立 Git 源码目录"
  }

  return {
    mode,
    label,
    packageRoot: realDir,
    isGitRepo: hasGit,
    entryScript: normalizedEntry,
  }
}

export function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"))
    return String(pkg.version || "0.0.0")
  } catch {
    return "0.0.0"
  }
}
