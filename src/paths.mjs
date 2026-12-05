import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const PACKAGE_ROOT = path.resolve(__dirname, "..")
export const SKILL_SRC_DIR = path.join(PACKAGE_ROOT, "skill")
export const ASSETS_DIR = path.join(PACKAGE_ROOT, "assets")
export const SKILL_NAME = "uni-memory"

export function commandExistsInPath(
  cmd,
  {
    platform = process.platform,
    pathEnv = process.env.PATH || "",
    pathExt = process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
  } = {},
) {
  if (!pathEnv || !cmd) return false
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
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = isWin ? rawDir.trim().replace(/^"(.*)"$/, "$1") : rawDir
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      try {
        fs.accessSync(candidate, accessMode)
        if (fs.statSync(candidate).isFile()) return true
      } catch {
        // ignore
      }
    }
  }
  return false
}

export function resolveEnv(options = {}) {
  const homeDir = path.resolve(
    options.homeDir || process.env.UNI_MEMORY_TEST_HOME || process.env.HOME || os.homedir(),
  )
  const cliHome = path.resolve(
    options.cliHome || process.env.UNI_MEMORY_HOME || path.join(homeDir, ".local", "share", "uni-memory"),
  )
  const binDir = path.resolve(
    options.binDir || process.env.UNI_MEMORY_BIN_DIR || path.join(homeDir, ".local", "bin"),
  )
  const canonicalGlobalSkillsDir = path.join(homeDir, ".agents", "skills")
  const canonicalGlobalSkillDir = path.join(canonicalGlobalSkillsDir, SKILL_NAME)

  // Allow tests to disable host /Applications and PATH scanning
  const isolated = Boolean(options.homeDir || process.env.UNI_MEMORY_TEST_HOME)
  const applicationsDirs =
    options.applicationsDirs !== undefined
      ? options.applicationsDirs
      : isolated
        ? [path.join(homeDir, "Applications")]
        : ["/Applications", path.join(homeDir, "Applications")]

  const commandExists =
    options.commandExists !== undefined
      ? options.commandExists
      : isolated
        ? () => false
        : commandExistsInPath

  const cliBinPath = path.join(binDir, "uni-memory")

  return {
    homeDir,
    cliHome,
    binDir,
    cliBinPath,
    cliBinPaths: [cliBinPath, path.join(binDir, "uni-memory.cmd")],
    canonicalGlobalSkillsDir,
    canonicalGlobalSkillDir,
    applicationsDirs,
    commandExists,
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
