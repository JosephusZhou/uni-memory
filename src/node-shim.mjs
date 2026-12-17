/**
 * Node 版本兜底：SQLite 后端依赖 Node >= 22.5，但 Agent（Claude Code / Codex / GUI 启动的客户端）
 * 往往不是交互式 shell，PATH 里只有系统 node（18/20），导致「记忆明明有、却一条都查不出来」。
 * 这里只做一件事：当前 Node 不够时，在本机已装的 Node 里挑一个够用的重新执行自己。
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const NODE_MIN = { major: 22, minor: 5 }

export function parseNodeVersion(raw) {
  const match = String(raw || "")
    .trim()
    .replace(/^v/i, "")
    .match(/^(\d+)\.(\d+)/)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]) }
}

export function meetsNodeMin(version, min = NODE_MIN) {
  const parsed = typeof version === "string" ? parseNodeVersion(version) : version
  if (!parsed) return false
  if (parsed.major !== min.major) return parsed.major > min.major
  return parsed.minor >= min.minor
}

function compareVersionsDesc(a, b) {
  if (a.major !== b.major) return b.major - a.major
  return b.minor - a.minor
}

function nodeBinaryName(platform) {
  return platform === "win32" ? "node.exe" : "node"
}

function nvmCandidates(homeDir, platform) {
  return versionedNodeCandidates(path.join(homeDir, ".nvm", "versions", "node"), platform)
}

/**
 * 读一个「按版本号命名子目录」的目录（nvm / nvm-windows 的布局），
 * 只保留版本达标的，按版本从高到低返回可执行文件路径。
 */
function versionedNodeCandidates(root, platform) {
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return []
  }
  const segments = platform === "win32" ? [nodeBinaryName(platform)] : ["bin", nodeBinaryName(platform)]
  return names
    .map((name) => ({ name, version: parseNodeVersion(name) }))
    .filter((item) => item.version && meetsNodeMin(item.version))
    .sort((a, b) => compareVersionsDesc(a.version, b.version))
    .map((item) => path.join(root, item.name, ...segments))
}

/**
 * Windows 上没有 nvm-for-unix 的 ~/.nvm 布局：nvm-windows 把版本装在 %NVM_HOME%（默认 %APPDATA%\nvm），
 * 官方安装包在 Program Files\nodejs，Volta 在 %LOCALAPPDATA%\Volta\bin。少了这些就只剩 UNI_MEMORY_NODE 一个候选。
 */
function windowsCandidates(env) {
  const out = []
  const roots = [env.NVM_HOME, env.APPDATA ? path.join(env.APPDATA, "nvm") : ""].filter(Boolean)
  for (const root of roots) {
    for (const bin of versionedNodeCandidates(root, "win32")) {
      if (!out.includes(bin)) out.push(bin)
    }
  }
  const push = (base, ...rest) => {
    if (!base) return
    const bin = path.join(base, ...rest)
    if (!out.includes(bin)) out.push(bin)
  }
  push(env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe")
  push(env["ProgramFiles(x86)"], "nodejs", "node.exe")
  push(env.LOCALAPPDATA, "Volta", "bin", "node.exe")
  return out
}

/**
 * 按优先级给出候选 node 可执行文件：显式指定 > nvm 最新 > volta/fnm > Homebrew 常见路径（Windows 走系统/Volta 布局）。
 */
export function listNodeCandidates({ env = process.env, platform = process.platform, homeDir } = {}) {
  const home = homeDir || env.HOME || env.USERPROFILE || os.homedir()
  const out = []
  const push = (bin) => {
    if (bin && !out.includes(bin)) out.push(bin)
  }

  push(env.UNI_MEMORY_NODE)
  for (const bin of nvmCandidates(home, platform)) push(bin)

  if (platform === "win32") {
    for (const bin of windowsCandidates(env)) push(bin)
  } else {
    push(path.join(home, ".volta", "bin", "node"))
    push(path.join(home, ".local", "share", "fnm", "aliases", "default", "bin", "node"))
    push("/opt/homebrew/bin/node")
    push("/opt/homebrew/opt/node@24/bin/node")
    push("/opt/homebrew/opt/node@22/bin/node")
    push("/usr/local/bin/node")
  }

  return out
}

function probeVersion(bin) {
  try {
    return execFileSync(bin, ["-v"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim()
  } catch {
    return null
  }
}

/**
 * 从候选里挑第一个「文件存在 + 版本达标」的 node。找不到返回 null（调用方保持原进程继续跑）。
 */
export function findUsableNode(candidates, { min = NODE_MIN, probe = probeVersion } = {}) {
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue
    } catch {
      continue
    }
    const version = probe(candidate)
    if (version && meetsNodeMin(version, min)) return { path: candidate, version }
  }
  return null
}
