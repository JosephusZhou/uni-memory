import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { resolveEnv } from "./paths.mjs"

export const GLOBAL_PROJECTS_DIR_NAME = "projects"
export const REGISTRY_FILE_NAME = "registry.json"
export const META_FILE_NAME = "meta.json"
export const BACKUP_PROJECT_DIR_NAME = "backup-project-memory"
export const GLOBAL_STORE_VERSION = 1

export function getGlobalStoreDir(env) {
  if (typeof env === "string" && env) return path.resolve(env)
  if (env && typeof env === "object" && env.globalStoreDir) return path.resolve(env.globalStoreDir)
  return resolveEnv(env || {}).globalStoreDir
}

export function globalProjectsDir(env) {
  return path.join(getGlobalStoreDir(env), GLOBAL_PROJECTS_DIR_NAME)
}

export function globalRegistryPath(env) {
  return path.join(getGlobalStoreDir(env), REGISTRY_FILE_NAME)
}

export function globalProjectDir(uuid, env) {
  return path.join(globalProjectsDir(env), uuid)
}

export function globalProjectMetaPath(uuid, env) {
  return path.join(globalProjectDir(uuid, env), META_FILE_NAME)
}

const RETRYABLE_WIN_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"])
const SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null

export function syncSleepMs(ms) {
  if (!ms || ms <= 0) return
  if (SLEEP_BUF) {
    try {
      Atomics.wait(SLEEP_BUF, 0, 0, ms)
      return
    } catch {
      // ignore if Atomics.wait is disallowed on main thread in exotic runtimes
    }
  }
  const end = Date.now() + ms
  while (Date.now() < end) {
    // short fallback wait
  }
}

export function normalizeComparePath(inputPath, { platform = process.platform } = {}) {
  if (!inputPath) return ""
  const raw = String(inputPath).trim()
  if (!raw) return ""
  const slashNorm = raw.replaceAll("\\", "/")

  // 保护跨平台同步过来的异平台绝对路径，避免被本机 path.resolve 错拼成相对路径或强加盘符
  const isWinDrivePath = /^[A-Za-z]:(?:\/|$)/.test(slashNorm)
  const isUncPath = /^\/\/[^/]+\/[^/]+/.test(slashNorm)
  const isPosixAbsPath = /^\/(?!\/)/.test(slashNorm)

  let canonical
  if (process.platform !== "win32" && (isWinDrivePath || isUncPath)) {
    canonical = slashNorm
  } else if (process.platform === "win32" && isPosixAbsPath) {
    canonical = slashNorm
  } else if (platform === "win32" && isPosixAbsPath) {
    canonical = slashNorm
  } else {
    const resolved = path.resolve(raw)
    canonical = resolved
    try {
      canonical = fs.realpathSync(resolved)
    } catch {
      canonical = resolved
    }
  }

  let posix = canonical.replaceAll("\\", "/")
  if (/^[A-Za-z]:\/+$/.test(posix) || /^[A-Za-z]:$/.test(posix)) {
    posix = `${posix.slice(0, 2)}/`
  } else {
    posix = posix.replace(/\/+$/, "") || "/"
  }
  const isWinStyle = isWinDrivePath || isUncPath || (platform === "win32" && !isPosixAbsPath)
  return isWinStyle ? posix.toLowerCase() : posix
}

export function dedupeStringList(values = [], normalizer = (v) => String(v || "").trim()) {
  const out = []
  const seen = new Set()
  for (const item of values) {
    const normalized = normalizer(item)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpName = `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`
  const tmpPath = path.join(dir, tmpName)
  try {
    fs.writeFileSync(tmpPath, content, "utf8")
    // Windows 下目标文件被杀毒/编辑器/并发工作树短暂占读句柄时 renameSync 会抛 EPERM/EACCES/EBUSY
    let renamed = false
    let lastError = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath)
        renamed = true
        break
      } catch (err) {
        lastError = err
        if (!err || !RETRYABLE_WIN_FS_CODES.has(err.code)) {
          throw err
        }
        syncSleepMs(20 * (attempt + 1))
      }
    }
    if (!renamed) {
      try {
        fs.writeFileSync(filePath, content, "utf8")
      } catch {
        throw lastError
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // ignore cleanup failure
    }
  }
}

export function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`)
}

export function normalizeProjectMeta(raw, fallbackUuid = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const uuid = String(raw.uuid || fallbackUuid || "").trim()
  if (!uuid) return null
  const now = new Date().toISOString()
  return {
    version: GLOBAL_STORE_VERSION,
    uuid,
    name: String(raw.name || "").trim() || "unnamed",
    gitCommonDirs: dedupeStringList(Array.isArray(raw.gitCommonDirs) ? raw.gitCommonDirs : [], (v) =>
      normalizeComparePath(v),
    ),
    remoteUrls: dedupeStringList(Array.isArray(raw.remoteUrls) ? raw.remoteUrls : [], (v) =>
      String(v || "").trim().toLowerCase(),
    ),
    paths: dedupeStringList(Array.isArray(raw.paths) ? raw.paths : [], (v) =>
      normalizeComparePath(v),
    ),
    createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : now,
  }
}

export function readProjectMeta(uuid, env) {
  const file = globalProjectMetaPath(uuid, env)
  if (!fs.existsSync(file)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    return normalizeProjectMeta(parsed, uuid)
  } catch {
    return null
  }
}

export function writeProjectMeta(uuid, meta, env) {
  const normalized = normalizeProjectMeta({ ...meta, uuid, updatedAt: new Date().toISOString() }, uuid)
  if (!normalized) throw new Error(`无效的全局项目元信息：${uuid}`)
  const file = globalProjectMetaPath(uuid, env)
  atomicWriteJson(file, normalized)
  return normalized
}

function isValidRegistryObject(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false
  if (parsed.version !== GLOBAL_STORE_VERSION) return false
  if (!parsed.projects || typeof parsed.projects !== "object" || Array.isArray(parsed.projects)) {
    return false
  }
  return true
}

export function rebuildRegistry(env, { write = true } = {}) {
  const projectsRoot = globalProjectsDir(env)
  const projects = {}
  const corrupted = []

  if (fs.existsSync(projectsRoot)) {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue
      const uuid = entry.name
      const metaFile = path.join(projectsRoot, uuid, META_FILE_NAME)
      if (!fs.existsSync(metaFile)) {
        corrupted.push({ uuid, reason: "missing-meta" })
        continue
      }
      const meta = readProjectMeta(uuid, env)
      if (!meta) {
        corrupted.push({ uuid, reason: "invalid-meta" })
        continue
      }
      projects[meta.uuid] = meta
    }
  }

  const registry = {
    version: GLOBAL_STORE_VERSION,
    updatedAt: new Date().toISOString(),
    projects,
  }

  if (write && (Object.keys(projects).length > 0 || fs.existsSync(projectsRoot) || fs.existsSync(globalRegistryPath(env)))) {
    atomicWriteJson(globalRegistryPath(env), registry)
  }

  return { registry, corrupted }
}

export function readRegistry(env, { autoRebuild = true } = {}) {
  const regPath = globalRegistryPath(env)
  const projectsRoot = globalProjectsDir(env)

  if (!fs.existsSync(regPath)) {
    if (!fs.existsSync(projectsRoot)) {
      return {
        registry: { version: GLOBAL_STORE_VERSION, updatedAt: null, projects: {} },
        exists: false,
        rebuilt: false,
      }
    }
    if (!autoRebuild) {
      return {
        registry: { version: GLOBAL_STORE_VERSION, updatedAt: null, projects: {} },
        exists: false,
        rebuilt: false,
      }
    }
    const { registry } = rebuildRegistry(env, { write: true })
    return { registry, exists: true, rebuilt: true }
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(regPath, "utf8"))
    if (isValidRegistryObject(parsed)) {
      return { registry: parsed, exists: true, rebuilt: false }
    }
  } catch {
    // fall through to rebuild
  }

  if (!autoRebuild) {
    return {
      registry: { version: GLOBAL_STORE_VERSION, updatedAt: null, projects: {} },
      exists: true,
      rebuilt: false,
      corrupt: true,
    }
  }
  const { registry } = rebuildRegistry(env, { write: true })
  return { registry, exists: true, rebuilt: true }
}

export function writeRegistry(registry, env) {
  const payload = {
    version: GLOBAL_STORE_VERSION,
    updatedAt: new Date().toISOString(),
    projects: registry.projects || {},
  }
  atomicWriteJson(globalRegistryPath(env), payload)
  return payload
}

export function saveProjectMetaAndSyncRegistry(meta, env) {
  const saved = writeProjectMeta(meta.uuid, meta, env)
  // 直接从磁盘 projects/*/meta.json 全量重建，避免并发写 registry.json 时后写覆盖先写导致项目丢登记
  rebuildRegistry(env, { write: true })
  return saved
}

export function createGlobalProject(
  { uuid = crypto.randomUUID(), name = "unnamed", gitCommonDirs = [], remoteUrls = [], paths = [] } = {},
  env,
) {
  const now = new Date().toISOString()
  const projectDir = globalProjectDir(uuid, env)
  fs.mkdirSync(projectDir, { recursive: true })
  const meta = saveProjectMetaAndSyncRegistry(
    {
      version: GLOBAL_STORE_VERSION,
      uuid,
      name,
      gitCommonDirs,
      remoteUrls,
      paths,
      createdAt: now,
      updatedAt: now,
    },
    env,
  )
  return { uuid: meta.uuid, dir: projectDir, meta }
}

export function removeGlobalProjectFromRegistry(uuid, env) {
  const regPath = globalRegistryPath(env)
  if (!fs.existsSync(regPath) && !fs.existsSync(globalProjectsDir(env))) return false
  if (!fs.existsSync(globalProjectDir(uuid, env))) {
    const prev = readRegistry(env, { autoRebuild: false })
    const existed = Boolean(prev.registry?.projects?.[uuid])
    rebuildRegistry(env, { write: true })
    return existed
  }
  const { registry } = readRegistry(env, { autoRebuild: true })
  if (!registry.projects[uuid]) return false
  delete registry.projects[uuid]
  writeRegistry(registry, env)
  return true
}

export function checkGlobalStoreHealth(env) {
  const storeDir = getGlobalStoreDir(env)
  const regPath = globalRegistryPath(env)
  const projectsRoot = globalProjectsDir(env)

  if (!fs.existsSync(storeDir) && !fs.existsSync(regPath) && !fs.existsSync(projectsRoot)) {
    return {
      exists: false,
      storeDir,
      projectCount: 0,
      errors: [],
      warnings: [],
    }
  }

  const errors = []
  const warnings = []
  let regProjects = {}
  let regValid = false

  if (!fs.existsSync(regPath)) {
    if (fs.existsSync(projectsRoot)) {
      errors.push(`全局注册表缺失：${regPath}（可运行任意 uni-memory 命令或 status 自动重建）`)
    }
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(regPath, "utf8"))
      if (!isValidRegistryObject(parsed)) {
        errors.push(`全局注册表格式损坏：${regPath}`)
      } else {
        regProjects = parsed.projects
        regValid = true
      }
    } catch (error) {
      errors.push(`全局注册表 JSON 解析失败：${error.message}`)
    }
  }

  const diskUuids = new Set()
  if (fs.existsSync(projectsRoot)) {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue
      const uuid = entry.name
      diskUuids.add(uuid)
      const meta = readProjectMeta(uuid, env)
      if (!meta) {
        errors.push(`全局项目 ${uuid} 缺少有效的 meta.json`)
        continue
      }
      if (regValid && !regProjects[uuid]) {
        errors.push(`全局项目 ${uuid} 未在 registry.json 中登记（与磁盘不一致）`)
      } else if (regValid && regProjects[uuid]) {
        const regEntry = normalizeProjectMeta(regProjects[uuid], uuid)
        const same =
          regEntry &&
          regEntry.name === meta.name &&
          JSON.stringify(regEntry.gitCommonDirs) === JSON.stringify(meta.gitCommonDirs) &&
          JSON.stringify(regEntry.remoteUrls) === JSON.stringify(meta.remoteUrls) &&
          JSON.stringify(regEntry.paths) === JSON.stringify(meta.paths)
        if (!same) {
          errors.push(`全局项目 ${uuid} 的 registry.json 缓存与 meta.json 不一致`)
        }
      }
    }
  }

  if (regValid) {
    for (const uuid of Object.keys(regProjects)) {
      if (!diskUuids.has(uuid)) {
        errors.push(`registry.json 引用了不存在的项目目录：${uuid}`)
      }
    }
  }

  return {
    exists: true,
    storeDir,
    projectCount: diskUuids.size,
    errors,
    warnings,
  }
}

export function normalizeRemoteUrl(rawUrl, { platform = process.platform } = {}) {
  const input = String(rawUrl || "").trim()
  if (!input) return ""

  // 本地 file:// URL 或本地文件系统路径（例如测试中的本地 bare 仓库）
  if (/^file:\/\//i.test(input)) {
    let localPath = input.replace(/^file:\/\//i, "")
    try {
      localPath = decodeURIComponent(localPath)
    } catch {
      // keep raw
    }
    if (/^\/[A-Za-z]:[\\/]/.test(localPath)) localPath = localPath.slice(1)
    return normalizeComparePath(localPath, { platform }).replace(/\.git$/i, "").replace(/\/+$/, "")
  }

  // 带协议的网络远程地址：https://, http://, ssh://, git://
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    try {
      const parsed = new URL(input)
      const host = parsed.hostname.toLowerCase()
      const defaultPorts = { "ssh:": "22", "https:": "443", "http:": "80", "git:": "9418" }
      const port = parsed.port && parsed.port !== defaultPorts[parsed.protocol] ? `:${parsed.port}` : ""
      const pathname = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase()
      if (!host) return ""
      return pathname ? `${host}${port}/${pathname}` : `${host}${port}`
    } catch {
      // fall through
    }
  }

  // SCP 风格：git@github.com:org/repo.git 或 host:org/repo.git（排除 Windows 盘符 C:\...）
  const scpMatch = input.match(/^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):([^\\].*)$/)
  if (scpMatch && !(scpMatch[1].length === 1 && /^[A-Za-z]$/.test(scpMatch[1]))) {
    const host = scpMatch[1].toLowerCase()
    const repoPath = scpMatch[2].replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase()
    return repoPath ? `${host}/${repoPath}` : host
  }

  // 纯本地路径（绝对或相对）
  return normalizeComparePath(input, { platform }).replace(/\.git$/i, "").replace(/\/+$/, "")
}

function runGitSilent(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return null
  }
}

export function listGitWorktreePaths(projectRoot, { platform = process.platform } = {}) {
  const raw = runGitSilent(path.resolve(projectRoot), ["worktree", "list", "--porcelain"])
  if (!raw) return []
  const out = []
  const seen = new Set()
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue
    const wtPath = line.slice("worktree ".length).trim()
    if (!wtPath) continue
    const norm = normalizeComparePath(wtPath, { platform })
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

export function getProjectIdentity(projectRoot, { platform = process.platform } = {}) {
  const absRoot = path.resolve(projectRoot)
  const rootPath = normalizeComparePath(absRoot, { platform })
  const rawCommonDir = runGitSilent(absRoot, ["rev-parse", "--git-common-dir"])

  if (!rawCommonDir) {
    return {
      isGit: false,
      rootPath,
      gitCommonDir: null,
      remoteUrl: null,
      defaultName: path.basename(absRoot) || "unnamed",
    }
  }

  const resolvedCommon = path.isAbsolute(rawCommonDir)
    ? rawCommonDir
    : path.resolve(absRoot, rawCommonDir)
  const gitCommonDir = normalizeComparePath(resolvedCommon, { platform })
  const rawRemote = runGitSilent(absRoot, ["remote", "get-url", "origin"])
  const remoteUrl = rawRemote ? normalizeRemoteUrl(rawRemote, { platform }) : null

  // 在 linked worktree 中优先使用主仓库目录名作为默认项目名
  const commonBase = path.basename(resolvedCommon)
  const defaultName =
    commonBase === ".git"
      ? path.basename(path.dirname(resolvedCommon)) || path.basename(absRoot) || "unnamed"
      : path.basename(absRoot) || "unnamed"

  return {
    isGit: true,
    rootPath,
    gitCommonDir,
    remoteUrl,
    defaultName,
  }
}

export function getRegisteredPathsSet(env) {
  const { registry } = readRegistry(env, { autoRebuild: true })
  const projects = Object.values(registry.projects || {})
  const registeredPaths = new Set()
  for (const meta of projects) {
    for (const p of meta.paths || []) {
      registeredPaths.add(normalizeComparePath(p))
    }
  }
  return registeredPaths
}

export function findRegisteredRoot(startDir, env) {
  const registeredPaths = getRegisteredPathsSet(env)
  if (registeredPaths.size === 0) return null

  let current = path.resolve(startDir)
  try {
    current = fs.realpathSync(current)
  } catch {
    // keep resolved
  }

  while (true) {
    if (registeredPaths.has(normalizeComparePath(current))) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function maybeAutoBind(meta, identity, env) {
  const currentMeta = readProjectMeta(meta.uuid, env) || meta
  let changed = false
  const next = {
    ...currentMeta,
    gitCommonDirs: [...(currentMeta.gitCommonDirs || [])],
    remoteUrls: [...(currentMeta.remoteUrls || [])],
    paths: [...(currentMeta.paths || [])],
  }

  if (identity.gitCommonDir && !next.gitCommonDirs.includes(identity.gitCommonDir)) {
    next.gitCommonDirs.push(identity.gitCommonDir)
    changed = true
  }
  if (identity.remoteUrl && !next.remoteUrls.includes(identity.remoteUrl)) {
    next.remoteUrls.push(identity.remoteUrl)
    changed = true
  }
  if (identity.rootPath && !next.paths.includes(identity.rootPath)) {
    next.paths.push(identity.rootPath)
    changed = true
  }

  if (!changed) return currentMeta
  return saveProjectMetaAndSyncRegistry(next, env)
}

export function lookupGlobalMatch(projectRoot, { env, autoBind = true, identity } = {}) {
  const { registry } = readRegistry(env, { autoRebuild: true })
  const rawProjects = Object.values(registry.projects || {})
  if (rawProjects.length === 0) return null

  const projects = rawProjects
    .map((item) => normalizeProjectMeta(item))
    .filter((item) => item && fs.existsSync(globalProjectDir(item.uuid, env)))
  if (projects.length === 0) return null

  const id = identity || getProjectIdentity(projectRoot)
  let matched = null
  let matchedBy = null
  let matchedPath = id.rootPath

  if (id.gitCommonDir) {
    matched = projects.find((m) => m.gitCommonDirs.includes(id.gitCommonDir)) || null
    if (matched) matchedBy = "gitCommonDir"
  }

  if (!matched && id.remoteUrl) {
    matched = projects.find((m) => m.remoteUrls.includes(id.remoteUrl)) || null
    if (matched) matchedBy = "remoteUrl"
  }

  if (!matched && id.rootPath) {
    matched = projects.find((m) => m.paths.includes(id.rootPath)) || null
    if (matched) matchedBy = "path"
  }

  // 非 Git 子目录直接调用时，也尝试匹配最近的已注册祖先路径
  if (!matched && !id.isGit) {
    let cur = path.resolve(projectRoot)
    try {
      cur = fs.realpathSync(cur)
    } catch {
      // ignore
    }
    while (true) {
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
      const norm = normalizeComparePath(cur)
      const hit = projects.find((m) => m.paths.includes(norm))
      if (hit) {
        matched = hit
        matchedBy = "ancestorPath"
        matchedPath = norm
        break
      }
    }
  }

  if (!matched) return null

  const finalMeta =
    autoBind && matchedBy !== "ancestorPath" ? maybeAutoBind(matched, id, env) : readProjectMeta(matched.uuid, env) || matched

  return {
    uuid: finalMeta.uuid,
    dir: globalProjectDir(finalMeta.uuid, env),
    meta: finalMeta,
    matchedBy,
    matchedPath,
    identity: id,
  }
}

export function resolveMemoryStore(projectRoot, { env, autoBind = true, checkShadowedGlobal = true } = {}) {
  const root = path.resolve(projectRoot)
  const projectMemoryDir = path.join(root, "docs", "memory")
  const hasProjectDir = fs.existsSync(projectMemoryDir) && fs.statSync(projectMemoryDir).isDirectory()

  if (hasProjectDir) {
    const shadowedGlobal = checkShadowedGlobal
      ? lookupGlobalMatch(root, { env, autoBind: false })
      : null
    return {
      scope: "project",
      projectRoot: root,
      storeDir: projectMemoryDir,
      uuid: null,
      meta: null,
      matchedBy: null,
      shadowedGlobal,
    }
  }

  const globalMatch = lookupGlobalMatch(root, { env, autoBind })
  if (globalMatch) {
    return {
      scope: "global",
      projectRoot: root,
      storeDir: globalMatch.dir,
      uuid: globalMatch.uuid,
      meta: globalMatch.meta,
      matchedBy: globalMatch.matchedBy,
      shadowedGlobal: null,
    }
  }

  return {
    scope: "none",
    projectRoot: root,
    storeDir: null,
    uuid: null,
    meta: null,
    matchedBy: null,
    shadowedGlobal: null,
  }
}

export function findGlobalProjectByPrefix(prefix, env) {
  const needle = String(prefix || "").trim().toLowerCase()
  if (!needle) return { match: null, candidates: [] }
  const { registry } = readRegistry(env, { autoRebuild: true })
  const candidates = Object.values(registry.projects || {})
    .map((m) => normalizeProjectMeta(m))
    .filter((m) => m && fs.existsSync(globalProjectDir(m.uuid, env)))
    .filter((m) => m.uuid.toLowerCase().startsWith(needle))
    .sort((a, b) => a.uuid.localeCompare(b.uuid))
  return {
    match: candidates.length === 1 ? candidates[0] : null,
    candidates,
  }
}
