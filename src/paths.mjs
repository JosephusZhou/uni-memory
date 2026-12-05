import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const PACKAGE_ROOT = path.resolve(__dirname, "..")
export const SKILL_SRC_DIR = path.join(PACKAGE_ROOT, "skill")
export const ASSETS_DIR = path.join(PACKAGE_ROOT, "assets")
export const SKILL_NAME = "uni-memory"

function defaultCommandExists(cmd) {
  const pathEnv = process.env.PATH || ""
  if (!pathEnv) return false
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, cmd)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      const stat = fs.statSync(candidate)
      if (stat.isFile()) return true
    } catch {
      // ignore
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
        : defaultCommandExists

  return {
    homeDir,
    cliHome,
    binDir,
    cliBinPath: path.join(binDir, "uni-memory"),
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
