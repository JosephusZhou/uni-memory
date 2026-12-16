import fs from "node:fs"
import path from "node:path"
import {
  AGENTS,
  LEGACY_GLOBAL_SKILL_DIRS,
  LEGACY_PROJECT_SKILL_DIRS,
  collectGlobalPromptTargets,
  detectHostAgents,
  detectProjectAgents,
  getAgent,
  globalPromptFilePath,
  globalSkillLinkPath,
  resolveAgentSelection,
} from "./agents.mjs"
import {
  checkGlobalStoreHealth,
  lookupGlobalMatch,
  resolveMemoryStore,
} from "./global-store.mjs"
import { checkMemory, collectStats, findRoot, loadConfig, projectMemoryDir } from "./memory.mjs"
import { initProject, resolveGitPreCommitHookPath } from "./init.mjs"
import {
  buildLegacyHookCleanupOps,
  detectLegacyHooks,
  isLegacyHookArtifactKind,
} from "./legacy-hooks.mjs"
import { ASSETS_DIR, SKILL_NAME, SKILL_SRC_DIR, detectInstallMode, readPackageVersion, resolveEnv } from "./paths.mjs"
import { assertSqliteSupported, supportsSqlite } from "./storage-sqlite.mjs"
import {
  BLOCK_VERSION,
  getManagedBlockVersion,
  getSidecarVersion,
  hasManagedBlock,
  isManagedSidecarFile,
  removeManagedBlock,
  renderSidecarFile,
  upsertManagedBlock,
} from "./prompt-block.mjs"
import { confirmAction, runMultiSelect } from "./tui.mjs"

const GIT_HOOK_BEGIN = "# uni-memory:hook:begin"
const GIT_HOOK_END = "# uni-memory:hook:end"
const LEGACY_GIT_HOOK_MARK = "# uni-memory:hook"
const CLAUDE_IMPORT = "@AGENTS.md"

// ---------- 通用文件与软链工具 ----------

function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function lstatSafe(target) {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function resolveSymlinkTarget(linkPath) {
  const raw = fs.readlinkSync(linkPath).replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "")
  return path.resolve(path.dirname(linkPath), raw)
}

function isManagedSymlinkTo(linkPath, expectedTarget) {
  const st = lstatSafe(linkPath)
  if (!st || !st.isSymbolicLink()) return false
  const resolved = resolveSymlinkTarget(linkPath)
  const normExpected = path.resolve(expectedTarget)
  if (resolved === normExpected) return true
  if (process.platform === "win32" && resolved.toLowerCase() === normExpected.toLowerCase()) {
    return true
  }
  try {
    if (fs.existsSync(resolved) && fs.existsSync(normExpected)) {
      return fs.realpathSync(resolved) === fs.realpathSync(normExpected)
    }
  } catch {
    // ignore broken symlink realpath errors
  }
  return false
}

function collectSkillFiles(dir, relBase = "") {
  const map = new Map()
  if (!fs.existsSync(dir)) return map
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      for (const [k, v] of collectSkillFiles(abs, rel)) map.set(k, v)
    } else if (entry.isFile()) {
      map.set(rel, fs.readFileSync(abs, "utf8"))
    }
  }
  return map
}

function isSkillDirInSync(destDir, srcFiles) {
  if (!fs.existsSync(destDir)) return false
  const destFiles = collectSkillFiles(destDir)
  if (destFiles.size !== srcFiles.size) return false
  for (const [rel, content] of srcFiles) {
    if (destFiles.get(rel) !== content) return false
  }
  return true
}

function syncSkillDir(destDir, srcFiles) {
  fs.mkdirSync(destDir, { recursive: true })
  // 清理目标目录中不再属于当前 payload 的多余文件/目录（例如旧版遗留的 scripts/）
  const expectedRel = new Set(srcFiles.keys())
  const cleanupDir = (dir, relBase = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const hasAny = [...expectedRel].some((f) => f.startsWith(`${rel}/`))
        if (!hasAny) {
          fs.rmSync(abs, { recursive: true, force: true })
        } else {
          cleanupDir(abs, rel)
        }
      } else if (!expectedRel.has(rel)) {
        fs.unlinkSync(abs)
      }
    }
  }
  cleanupDir(destDir)

  for (const [rel, content] of srcFiles) {
    const abs = path.join(destDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const cur = readTextIfExists(abs)
    if (cur !== content) {
      fs.writeFileSync(abs, content, "utf8")
    }
  }
}

function hasUniMemoryFrontmatterName(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!match) return false
  return /^name:\s*uni-memory\s*$/m.test(match[1])
}

/**
 * 只按文件清单校验技能副本的形态，一个字节内容都不读：
 * 仅允许 SKILL.md 与 references/** 下的普通文件（.DS_Store 忽略）。
 * 出现软链、设备文件或白名单外的条目一律判否，留给人工确认，避免把用户目录当副本删掉；
 * 目录读不了（权限、并发删除）也按“不可识别”处理，不让扫描把整个命令炸掉。
 */
function hasOnlySkillPayload(dir, relBase = "") {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (!hasOnlySkillPayload(path.join(dir, entry.name), rel)) return false
    } else if (!entry.isFile() || (rel !== "SKILL.md" && !rel.startsWith("references/"))) {
      return false
    }
  }
  return true
}

/**
 * 判定真实目录是否为 uni-memory 落下的技能副本：
 * 仅含 SKILL.md 与 references/**，且 SKILL.md frontmatter 声明 name: uni-memory。
 */
export function isRecognizedUniMemoryCopy(dir) {
  const st = lstatSafe(dir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false
  if (!hasOnlySkillPayload(dir)) return false
  // frontmatter 只可能在文件开头，读回来的内容也只匹配头部，不拿用户的大文件去做什么全文扫描
  const text = readTextIfExists(path.join(dir, "SKILL.md"))
  return text !== null && hasUniMemoryFrontmatterName(text.slice(0, 2048))
}

function classifySkillEntry(entryPath, canonicalTarget) {
  const st = lstatSafe(entryPath)
  if (!st) return null
  if (st.isSymbolicLink()) {
    return isManagedSymlinkTo(entryPath, canonicalTarget) ? "managed-link" : "unrecognized"
  }
  if (st.isDirectory()) {
    return isRecognizedUniMemoryCopy(entryPath) ? "recognized-copy" : "unrecognized"
  }
  return "unrecognized"
}

function collectLegacySkillFindings(baseDir, entries, canonicalTarget, { agentIds = null } = {}) {
  const findings = []
  for (const item of entries) {
    if (agentIds && !item.owners.some((id) => agentIds.has(id))) continue
    // 整目录软链（如 .trae/skills -> .agents/skills）不能按条目清理，否则会穿透删掉真源
    const parentDir = path.join(baseDir, item.dir)
    if (lstatSafe(parentDir)?.isSymbolicLink()) continue
    const entryPath = path.join(parentDir, SKILL_NAME)
    const kind = classifySkillEntry(entryPath, canonicalTarget)
    if (!kind) continue
    findings.push({
      path: entryPath,
      dir: item.dir,
      owners: [...item.owners],
      kind,
      // 收尾边界：只允许清到该 Agent 自己的私有目录（~/.trae-cn 或 <repo>/.trae），再往上不碰
      stopAt: path.join(baseDir, path.dirname(item.dir)),
    })
  }
  return findings
}

export function collectGlobalLegacySkillFindings(env, { agentIds = null } = {}) {
  return collectLegacySkillFindings(env.homeDir, LEGACY_GLOBAL_SKILL_DIRS, env.canonicalGlobalSkillDir, {
    agentIds,
  })
}

export function collectProjectLegacySkillFindings(root, { agentIds = null } = {}) {
  const canonical = path.join(root, ".agents", "skills", SKILL_NAME)
  return collectLegacySkillFindings(root, LEGACY_PROJECT_SKILL_DIRS, canonical, { agentIds })
}

function buildLegacySkillCleanupOps(findings, { stopAt = null } = {}) {
  const ops = []
  const warnings = []
  for (const finding of findings) {
    if (finding.kind === "managed-link" || finding.kind === "recognized-copy") {
      ops.push({
        op: "-",
        target: finding.path,
        label: `清理遗留技能${finding.kind === "managed-link" ? "软链" : "副本"}（${finding.dir}）`,
        apply: () => {
          if (finding.kind === "managed-link") removeLinkSafe(finding.path)
          else fs.rmSync(finding.path, { recursive: true, force: true })
          const boundary = finding.stopAt || stopAt
          if (boundary) removeEmptyParentIfSafe(path.dirname(finding.path), boundary)
        },
      })
    } else {
      warnings.push(`保留 ${finding.path}：未识别为 uni-memory 托管的技能条目（请手动确认后处理）`)
    }
  }
  return { ops, warnings }
}

function writeFileEnsureDir(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, "utf8")
}

function removeLinkSafe(linkPath) {
  // Windows 的目录软链与 NTFS junction 不能用 fs.unlinkSync 删除（会报 EPERM），需使用 rmSync
  fs.rmSync(linkPath, { recursive: true, force: true })
}

export function createDirLink(
  linkPath,
  targetDir,
  { platform = process.platform, symlinkFn = fs.symlinkSync } = {},
) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  const relTarget = path.relative(path.dirname(linkPath), targetDir)
  if (lstatSafe(linkPath)) removeLinkSafe(linkPath)
  try {
    symlinkFn(relTarget, linkPath, "dir")
  } catch (err) {
    // Windows 未开开发者模式且非管理员时 dir 软链会报 EPERM，回退为免提权的绝对路径 NTFS junction
    if (platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
      symlinkFn(path.resolve(targetDir), linkPath, "junction")
      return
    }
    throw err
  }
}

function getManagedCliBinPaths(env) {
  const list = Array.isArray(env.cliBinPaths) && env.cliBinPaths.length ? env.cliBinPaths : [env.cliBinPath]
  return [...new Set(list.filter(Boolean))]
}

function removeEmptyParentIfSafe(dir, stopAt) {
  let cur = path.resolve(dir)
  const boundary = path.resolve(stopAt)
  while (cur !== boundary && cur.startsWith(`${boundary}${path.sep}`)) {
    try {
      const items = fs.readdirSync(cur).filter((n) => n !== ".DS_Store")
      if (items.length > 0) break
      fs.rmSync(cur, { recursive: true, force: true })
      cur = path.dirname(cur)
    } catch {
      break
    }
  }
}

function loadGlobalPromptBody() {
  return fs.readFileSync(path.join(ASSETS_DIR, "global-prompt.md"), "utf8").trim()
}

function loadProjectPromptBody() {
  return fs.readFileSync(path.join(ASSETS_DIR, "project-prompt.md"), "utf8").trim()
}

// ---------- 全局状态检查 ----------

export function inspectGlobalState(env) {
  const srcFiles = collectSkillFiles(SKILL_SRC_DIR)
  const globalPromptBody = loadGlobalPromptBody()
  const canonicalExists = fs.existsSync(path.join(env.canonicalGlobalSkillDir, "SKILL.md"))
  const canonicalInSync = canonicalExists && isSkillDirInSync(env.canonicalGlobalSkillDir, srcFiles)
  const detectedIds = new Set(detectHostAgents(env))

  const agents = AGENTS.map((agent) => {
    const detected = detectedIds.has(agent.id)
    const linkPath = globalSkillLinkPath(agent, env)
    const promptPath = globalPromptFilePath(agent, env)

    let skillStatus = "none"
    if (agent.universalGlobalSkill) {
      skillStatus = canonicalExists ? "universal" : "missing"
    } else if (linkPath) {
      const st = lstatSafe(linkPath)
      if (!st) {
        skillStatus = "missing"
      } else if (st.isSymbolicLink()) {
        if (isManagedSymlinkTo(linkPath, env.canonicalGlobalSkillDir)) {
          skillStatus = fs.existsSync(path.join(linkPath, "SKILL.md")) ? "linked" : "broken"
        } else {
          skillStatus = "foreign-symlink"
        }
      } else {
        skillStatus = "conflict"
      }
    }

    let promptStatus = "unsupported"
    let promptVersion = null
    if (promptPath) {
      const text = readTextIfExists(promptPath)
      if (text !== null && hasManagedBlock(text)) {
        promptVersion = getManagedBlockVersion(text)
        let contentChanged = false
        try {
          contentChanged = upsertManagedBlock(text, globalPromptBody).changed
        } catch {
          contentChanged = true
        }
        promptStatus = promptVersion === BLOCK_VERSION && !contentChanged ? "current" : "outdated"
      } else {
        promptStatus = "missing"
      }
    }

    // 已接入 = 本机确实装了这款工具（CLI 或应用）且 uni-memory 资产已就位。
    // 原生 Agent 还要满足（无全局提示词文件 或 提示词块已存在），
    // 否则从未选过的 Agent 会被误判为已接入，进而被 update -g 写入提示词块
    const wired = agent.universalGlobalSkill
      ? canonicalExists && (!promptPath || promptStatus === "current" || promptStatus === "outdated")
      : skillStatus === "linked" || skillStatus === "broken"
    const installed = detected && wired

    return {
      id: agent.id,
      name: agent.name,
      // detected 表示本机已安装该工具（PATH 中的 CLI 或已安装应用），不代表已接入 uni-memory
      detected,
      // wired 只看「uni-memory 资产是否已就位」，不看能不能检测到工具。
      // 刷新链路（update -g / --refresh）一律用它，避免工具装在非常规路径时资产再也刷不新
      wired,
      installed,
      universalGlobalSkill: agent.universalGlobalSkill,
      linkPath,
      skillStatus,
      promptPath,
      promptStatus,
      promptVersion,
    }
  })

  return {
    canonicalSkillDir: env.canonicalGlobalSkillDir,
    canonicalExists,
    canonicalInSync,
    cliBinExists: getManagedCliBinPaths(env).some((p) => Boolean(lstatSafe(p))),
    cliHomeExists: fs.existsSync(env.cliHome),
    agents,
    installedAgentIds: agents.filter((a) => a.installed).map((a) => a.id),
    wiredAgentIds: agents.filter((a) => a.wired).map((a) => a.id),
    detectedAgentIds: agents.filter((a) => a.detected).map((a) => a.id),
  }
}

// ---------- 全局安装 / 刷新 / 卸载 / 体检 ----------

export function installGlobal({
  env,
  agentIds,
  removedAgentIds = [],
  dryRun = false,
  force = false,
} = {}) {
  const srcFiles = collectSkillFiles(SKILL_SRC_DIR)
  const promptBody = loadGlobalPromptBody()
  const state = inspectGlobalState(env)

  const ops = []
  const warnings = []
  const notes = []

  // 1. 同步全局 Skill 真源 ~/.agents/skills/uni-memory/
  const needSkillSync = !isSkillDirInSync(env.canonicalGlobalSkillDir, srcFiles)
  ops.push({
    op: needSkillSync ? (state.canonicalExists ? "~" : "+") : "=",
    target: env.canonicalGlobalSkillDir,
    label: needSkillSync ? "同步全局 Skill 真源" : "全局 Skill 真源已是最新",
    apply: () => {
      if (needSkillSync) syncSkillDir(env.canonicalGlobalSkillDir, srcFiles)
    },
  })

  // 2. 处理新增/保持选中的 Agent 单技能软链
  const selectedSet = new Set(agentIds)
  for (const id of agentIds) {
    const agent = getAgent(id)
    if (!agent) continue
    if (agent.universalGlobalSkill) {
      notes.push(`${agent.name} 原生扫描 ~/.agents/skills，无需单独建立软链`)
    } else {
      const linkPath = globalSkillLinkPath(agent, env)
      const st = lstatSafe(linkPath)
      if (!st) {
        ops.push({
          op: "+",
          target: linkPath,
          label: `${agent.name} 单技能软链`,
          apply: () => createDirLink(linkPath, env.canonicalGlobalSkillDir),
        })
      } else if (st.isSymbolicLink() && isManagedSymlinkTo(linkPath, env.canonicalGlobalSkillDir)) {
        const broken = !fs.existsSync(path.join(linkPath, "SKILL.md")) && !needSkillSync
        if (!broken) {
          ops.push({ op: "=", target: linkPath, label: `${agent.name} 单技能软链已就绪`, apply: () => {} })
        } else {
          ops.push({
            op: "~",
            target: linkPath,
            label: `${agent.name} 修复/规范化单技能软链`,
            apply: () => createDirLink(linkPath, env.canonicalGlobalSkillDir),
          })
        }
      } else if (force) {
        ops.push({
          op: "~",
          target: linkPath,
          label: `${agent.name} 强制替换为单技能软链`,
          apply: () => createDirLink(linkPath, env.canonicalGlobalSkillDir),
        })
      } else {
        warnings.push(`跳过 ${linkPath}：已存在非 uni-memory 托管的同名文件或目录（加 --force 可强制替换）`)
        ops.push({ op: "!", target: linkPath, label: `${agent.name} 跳过冲突目录`, apply: () => {} })
      }
    }

    if (!agent.globalPromptFile) {
      notes.push(`${agent.name} 无统一纯文本全局规则文件，仅安装全局 Skill；需要项目规则请在仓库内运行 uni-memory install`)
    }
  }

  // 3. 写入/刷新所选 Agent 的全局提示词块（按绝对路径去重）
  const activePromptTargets = collectGlobalPromptTargets(agentIds, env)
  for (const [promptPath, owners] of activePromptTargets) {
    const existing = readTextIfExists(promptPath) ?? ""
    const { changed, content } = upsertManagedBlock(existing, promptBody)
    ops.push({
      op: changed ? (existing ? "~" : "+") : "=",
      target: promptPath,
      label: changed
        ? `写入全局提示词块（${owners.join(", ")}）`
        : `全局提示词块已是最新（${owners.join(", ")}）`,
      apply: () => {
        if (changed) writeFileEnsureDir(promptPath, content)
      },
    })
  }

  // 4. 清理本次交互中被取消勾选的 Agent（软链 + 不再被任何保留 Agent 引用的提示词块）
  // 用 wiredAgentIds 而不是 installedAgentIds：判断“还有谁在用这个共用提示词文件”只看资产在不在，
  // 否则一个检测不到但确实接入过的 Agent 会被当成不存在，连带误删它和别人共用的提示词块
  const activeAgentsAfter = new Set([
    ...state.wiredAgentIds.filter((id) => !removedAgentIds.includes(id)),
    ...selectedSet,
  ])
  const stillReferencedPrompts = collectGlobalPromptTargets([...activeAgentsAfter], env)

  for (const id of removedAgentIds) {
    const agent = getAgent(id)
    if (!agent) continue
    const linkPath = globalSkillLinkPath(agent, env)
    if (linkPath && isManagedSymlinkTo(linkPath, env.canonicalGlobalSkillDir)) {
      ops.push({
        op: "-",
        target: linkPath,
        label: `移除 ${agent.name} 单技能软链`,
        apply: () => removeLinkSafe(linkPath),
      })
    }
    const promptPath = globalPromptFilePath(agent, env)
    if (promptPath && !stillReferencedPrompts.has(promptPath)) {
      const existing = readTextIfExists(promptPath)
      if (existing !== null && hasManagedBlock(existing)) {
        const { changed, content, isEmpty } = removeManagedBlock(existing)
        if (changed) {
          ops.push({
            op: "-",
            target: promptPath,
            label: `移除 ${agent.name} 全局提示词块`,
            apply: () => {
              if (isEmpty) fs.unlinkSync(promptPath)
              else fs.writeFileSync(promptPath, content, "utf8")
            },
          })
        }
      }
    }
  }

  // 5. 自动清理全局遗留的旧版 Claude Code Hook（避免在 v2 / SQLite 模式下触发 Stop hook 误报）
  const globalLegacyHooks = detectLegacyHooks(env.homeDir, { scope: "global" })
  if (globalLegacyHooks.length > 0) {
    const cleanup = buildLegacyHookCleanupOps(globalLegacyHooks, { rootDir: env.homeDir, scope: "global" })
    ops.push(...cleanup.ops)
    warnings.push(...cleanup.warnings)
  }

  // 6. 清理不再用于分发的私有技能目录（已改为原生读取公共目录的 Agent）
  const legacySkillCleanup = buildLegacySkillCleanupOps(collectGlobalLegacySkillFindings(env))
  ops.push(...legacySkillCleanup.ops)
  warnings.push(...legacySkillCleanup.warnings)

  let applied = 0
  if (!dryRun) {
    for (const item of ops) {
      if (item.op === "+" || item.op === "~" || item.op === "-") {
        item.apply()
        applied += 1
      }
    }
  }

  const changedCount = ops.filter((o) => o.op === "+" || o.op === "~" || o.op === "-").length
  return { ops, warnings, notes, changedCount, applied, dryRun }
}

export function uninstallGlobal({
  env,
  agentIds = null,
  purgeCli = false,
  dryRun = false,
  repoDir,
  entryScript,
} = {}) {
  const state = inspectGlobalState(env)
  const installInfo = detectInstallMode({ repoDir, env, entryScript })
  const fullUninstall = agentIds === null
  const targetIds = fullUninstall ? AGENTS.map((a) => a.id) : agentIds
  const targetSet = new Set(targetIds)

  const ops = []
  const warnings = []
  const notes = []

  // 计算卸载后仍然保留接入的 Agent，确保共用提示词文件（如 ~/.gemini/GEMINI.md）不被误删
  // 同样用 wiredAgentIds：资产的引用关系与“能不能检测到工具”无关
  const remainingIds = fullUninstall
    ? []
    : state.wiredAgentIds.filter((id) => !targetSet.has(id))
  const remainingPromptFiles = collectGlobalPromptTargets(remainingIds, env)

  // 1. 移除单技能软链（仅删除确认指向真源的软链）
  for (const id of targetIds) {
    const agent = getAgent(id)
    if (!agent) continue
    const linkPath = globalSkillLinkPath(agent, env)
    if (!linkPath) continue
    const st = lstatSafe(linkPath)
    if (!st) continue
    if (st.isSymbolicLink() && isManagedSymlinkTo(linkPath, env.canonicalGlobalSkillDir)) {
      ops.push({
        op: "-",
        target: linkPath,
        label: `移除 ${agent.name} 单技能软链`,
        apply: () => removeLinkSafe(linkPath),
      })
    } else {
      warnings.push(`保留 ${linkPath}：不是指向 ~/.agents/skills/uni-memory 的托管软链`)
    }
  }

  // 2. 移除不再被引用的全局提示词标记块
  const promptCandidates = collectGlobalPromptTargets(targetIds, env)
  for (const [promptPath, owners] of promptCandidates) {
    if (remainingPromptFiles.has(promptPath)) continue
    const existing = readTextIfExists(promptPath)
    if (existing === null || !hasManagedBlock(existing)) continue
    const { changed, content, isEmpty } = removeManagedBlock(existing)
    if (!changed) continue
    ops.push({
      op: "-",
      target: promptPath,
      label: `清理全局提示词块（${owners.join(", ")}）`,
      apply: () => {
        if (isEmpty) fs.unlinkSync(promptPath)
        else fs.writeFileSync(promptPath, content, "utf8")
      },
    })
  }

  // 2.5 清理不再用于分发的私有技能目录（全量卸载清全部，按 Agent 卸载只清目标 Agent 归属的目录）
  const legacySkillCleanup = buildLegacySkillCleanupOps(
    collectGlobalLegacySkillFindings(env, { agentIds: fullUninstall ? null : targetSet }),
  )
  ops.push(...legacySkillCleanup.ops)
  warnings.push(...legacySkillCleanup.warnings)

  // 3. 全量全局卸载时删除真源 ~/.agents/skills/uni-memory
  if (fullUninstall && lstatSafe(env.canonicalGlobalSkillDir)) {
    ops.push({
      op: "-",
      target: env.canonicalGlobalSkillDir,
      label: "删除全局 Skill 真源目录",
      apply: () => fs.rmSync(env.canonicalGlobalSkillDir, { recursive: true, force: true }),
    })
  }

  // 3.5 全量卸载或显式卸载 claude-code 时，一并清理全局遗留的旧版 Claude Hook
  if (fullUninstall || targetSet.has("claude-code")) {
    const globalLegacyHooks = detectLegacyHooks(env.homeDir, { scope: "global" })
    if (globalLegacyHooks.length > 0) {
      const cleanup = buildLegacyHookCleanupOps(globalLegacyHooks, { rootDir: env.homeDir, scope: "global" })
      ops.push(...cleanup.ops)
      warnings.push(...cleanup.warnings)
    }
  }

  // 4. 默认保留 CLI 本体，仅显式 --purge-cli 才删
  if (purgeCli) {
    let removedManaged = false
    for (const binPath of getManagedCliBinPaths(env)) {
      if (lstatSafe(binPath)) {
        removedManaged = true
        ops.push({
          op: "-",
          target: binPath,
          label: "删除本机 CLI 入口",
          apply: () => fs.unlinkSync(binPath),
        })
      }
    }
    if (fs.existsSync(env.cliHome)) {
      removedManaged = true
      ops.push({
        op: "-",
        target: env.cliHome,
        label: "删除本机 CLI 安装目录",
        apply: () => fs.rmSync(env.cliHome, { recursive: true, force: true }),
      })
    }

    if (installInfo.mode === "npm-global") {
      notes.push(
        `当前 CLI 通过 npm 全局安装（${installInfo.packageRoot}），未自动删除 npm 包；请手动执行：npm uninstall -g uni-memory`,
      )
    } else if (installInfo.mode === "npm-link") {
      notes.push(
        `当前 CLI 通过 npm link 链接到本地源码（${installInfo.packageRoot}），未自动解除 npm 链接；请手动执行：npm uninstall -g uni-memory（本地源码目录会保留）`,
      )
    } else if (installInfo.mode === "local-link" && removedManaged) {
      notes.push(
        dryRun
          ? `将清理受管 CLI 入口，本地源码目录会保留未动：${installInfo.packageRoot}`
          : `已清理受管 CLI 入口，本地源码目录保留未动：${installInfo.packageRoot}`,
      )
    }
  }

  if (fs.existsSync(env.globalStoreDir) || purgeCli) {
    notes.push(
      `已保留本机全局记忆数据（未删除）：${env.globalStoreDir}（如需清理请先手动备份再删除）`,
    )
  }

  let applied = 0
  if (!dryRun) {
    for (const item of ops) {
      if (item.op === "-") {
        item.apply()
        applied += 1
      }
    }
  }

  return { ops, warnings, notes, changedCount: ops.length, applied, dryRun, purgeCli, installMode: installInfo }
}

function collectGlobalLegacyHookWarnings(env, canonicalExists) {
  const warnings = []
  const fixHint = canonicalExists
    ? "运行 uni-memory update -g 自动清理"
    : "运行 uni-memory install -g 或 uni-memory uninstall -g --agents claude-code --yes 自动清理"
  for (const item of detectLegacyHooks(env.homeDir, { scope: "global" })) {
    const rel = `~/${path.relative(env.homeDir, item.path).replace(/\\/g, "/")}`
    if (item.parseError) {
      warnings.push(`发现全局旧版 uni-memory Hook 引用但 JSON 解析失败：${rel}（请手动移除其中的 ${SKILL_NAME}.mjs 条目）`)
    } else {
      warnings.push(
        `发现全局旧版 uni-memory Hook 遗留（可能导致 Claude Code 出现 Stop hook 误报）：${rel}（${fixHint}）`,
      )
    }
  }
  return warnings
}

export function doctorGlobal(env, { repoDir, entryScript, platform = process.platform } = {}) {
  const state = inspectGlobalState(env)
  const installInfo = detectInstallMode({ repoDir, env, entryScript })
  const problems = []
  const warnings = []
  const notes = []

  notes.push(`CLI 版本：v${readPackageVersion()}`)
  notes.push(`CLI 安装方式：${installInfo.label}（${installInfo.packageRoot}）`)
  notes.push(`全局 Skill 真源：${env.canonicalGlobalSkillDir}`)

  const pathCmds = typeof env.findCommands === "function" ? env.findCommands("uni-memory") : []
  if (pathCmds.length > 1) {
    const isWin = platform === "win32"
    const distinctTargets = new Set(
      pathCmds.map((p) => {
        const resolved = path.resolve(p)
        try {
          const st = fs.lstatSync(resolved)
          const real = fs.realpathSync(resolved)
          if (isWin) {
            // Windows 同目录下非软链的 uni-memory 与 uni-memory.cmd 属于同一套 shim，按无后缀基础路径归并
            const base = !st.isSymbolicLink()
              ? path.join(path.dirname(real), path.basename(real, path.extname(real)))
              : real
            return base.toLowerCase()
          }
          return real
        } catch {
          return isWin ? resolved.toLowerCase() : resolved
        }
      }),
    )
    if (distinctTargets.size > 1) {
      warnings.push(
        `检测到 PATH 中存在多个不同的 uni-memory 入口（当前优先：${pathCmds[0]}）：${pathCmds.join("、")}。建议清理多余安装避免版本混淆。`,
      )
    }
  }

  if (!state.canonicalExists) {
    problems.push(`全局 Skill 真源缺失：${env.canonicalGlobalSkillDir}（运行 uni-memory install -g 安装）`)
  } else if (!state.canonicalInSync) {
    problems.push("全局 Skill 真源与当前 CLI 版本不一致（运行 uni-memory update -g 刷新）")
  }

  for (const a of state.agents) {
    if (!a.detected) {
      // 工具已卸载：残留只报警不自动删，避免误删“只是装在非常规路径”的接入
      const residue = []
      if (a.linkPath && lstatSafe(a.linkPath)) residue.push(a.linkPath)
      if (a.promptPath) {
        const text = readTextIfExists(a.promptPath)
        if (text !== null && hasManagedBlock(text)) residue.push(a.promptPath)
      }
      if (!residue.length) continue
      if (a.promptStatus === "outdated") {
        // 检测不到工具不等于没接入：提示词块过旧仍然要修，不能把“该升级”误诊成“该删掉”
        const reason = a.promptVersion !== BLOCK_VERSION ? `版本过旧（v${a.promptVersion}）` : "内容已过旧"
        problems.push(
          `${a.name} 本机未检测到 CLI 或应用，但全局提示词块${reason}：${a.promptPath}（运行 uni-memory update -g 升级，或 uninstall -g --agents ${a.id} 清理）`,
        )
      } else {
        warnings.push(
          `${a.name} 本机未安装（未检测到 CLI 或应用），但存在 uni-memory 残留：${residue.join("、")}（确认已卸载后可运行 uni-memory uninstall -g --agents ${a.id} 清理）`,
        )
      }
      continue
    }

    if (a.skillStatus === "broken") {
      problems.push(`${a.name} 软链已断链：${a.linkPath}（运行 uni-memory install -g --refresh 修复）`)
    } else if (a.skillStatus === "conflict") {
      problems.push(`${a.name} 技能路径被非托管目录占用：${a.linkPath}`)
    } else if (a.skillStatus === "foreign-symlink") {
      problems.push(`${a.name} 软链指向非托管路径：${a.linkPath}`)
    }

    if (a.promptPath) {
      if (a.promptStatus === "outdated") {
        const reason = a.promptVersion !== BLOCK_VERSION ? `版本过旧（v${a.promptVersion}）` : "内容已过旧"
        problems.push(`${a.name} 全局提示词块${reason}：${a.promptPath}（运行 uni-memory update -g 升级）`)
      } else if (a.installed && a.promptStatus === "missing") {
        problems.push(`${a.name} 已接入但全局提示词缺少 uni-memory 块：${a.promptPath}`)
      }
    }
  }

  for (const finding of collectGlobalLegacySkillFindings(env)) {
    if (finding.kind === "unrecognized") {
      warnings.push(`发现遗留私有技能条目（需人工处理）：${finding.path}`)
    } else {
      warnings.push(`发现遗留私有技能条目（可自动清理）：${finding.path}（运行 uni-memory update -g 清理）`)
    }
  }

  warnings.push(...collectGlobalLegacyHookWarnings(env, state.canonicalExists))

  const globalStoreHealth = checkGlobalStoreHealth(env)
  if (globalStoreHealth.exists) {
    notes.push(`全局记忆存储：${globalStoreHealth.storeDir}（共 ${globalStoreHealth.projectCount} 个项目）`)
    problems.push(...globalStoreHealth.errors)
    warnings.push(...globalStoreHealth.warnings)
  } else {
    notes.push(`全局记忆存储：${globalStoreHealth.storeDir}（暂无全局项目）`)
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    notes,
    installMode: installInfo,
    globalStoreHealth,
    state,
  }
}

// ---------- 项目级安装 / 卸载 / 体检（Group 5 完整落地） ----------

function detectLegacyProjectArtifacts(projectRoot) {
  const findings = detectLegacyHooks(projectRoot, { scope: "project" })

  const localCanonicalSkill = path.join(projectRoot, ".agents", "skills", SKILL_NAME)
  if (lstatSafe(localCanonicalSkill)) {
    findings.push({ kind: "project-skill", path: localCanonicalSkill })
  }

  // 检查各 Agent 项目级 skills 目录下的 uni-memory 或指向 .agents/skills 的旧整目录软链
  // （现行布局仅 claude-code / workbuddy，其余来自不再用于分发的遗留目录清单）
  const seenSkillDirs = new Set()
  const legacySkillDirs = new Set(LEGACY_PROJECT_SKILL_DIRS.map((item) => item.dir))
  const skillDirs = [
    ...AGENTS.filter((a) => a.projectSkillsDir).map((a) => a.projectSkillsDir),
    ...LEGACY_PROJECT_SKILL_DIRS.map((item) => item.dir),
  ]
  for (const relDir of skillDirs) {
    if (seenSkillDirs.has(relDir)) continue
    seenSkillDirs.add(relDir)
    const dir = path.join(projectRoot, relDir)
    const st = lstatSafe(dir)
    if (!st) continue
    if (st.isSymbolicLink()) {
      const target = resolveSymlinkTarget(dir)
      if (target === path.resolve(projectRoot, ".agents", "skills")) {
        findings.push({ kind: "legacy-dir-symlink", path: dir })
      }
    } else if (st.isDirectory()) {
      const entry = path.join(dir, SKILL_NAME)
      if (lstatSafe(entry)) {
        // 标记来源：遗留目录的条目由遗留清理专用提示统一报告，避免同一路径两条互相矛盾的建议
        findings.push({ kind: "agent-project-skill", path: entry, fromLegacyDir: legacySkillDirs.has(relDir) })
      }
    }
  }

  return findings
}

function removeGitPreCommitHook(hookPath) {
  const existing = readTextIfExists(hookPath)
  if (!existing) return { changed: false, content: "", isEmpty: false }
  const norm = existing.replace(/\r\n/g, "\n")

  // 新版带起止标记的块
  const spanRe = new RegExp(`^${GIT_HOOK_BEGIN}\\n[\\s\\S]*?^${GIT_HOOK_END}\\n?`, "m")
  if (spanRe.test(norm)) {
    const next = norm.replace(spanRe, "").replace(/\n{3,}/g, "\n\n")
    const stripped = next.replace(/^#!\/usr\/bin\/env (?:ba)?sh\s*\n?/, "").replace(/^#!\/bin\/(?:ba)?sh\s*\n?/, "").trim()
    return { changed: true, content: next, isEmpty: stripped === "" }
  }

  // 旧版 v1 单行标记块（以 # uni-memory:hook 开头到文件末或下一个空行）
  if (norm.includes(LEGACY_GIT_HOOK_MARK)) {
    const lines = norm.split("\n")
    const out = []
    let skipping = false
    for (const line of lines) {
      if (line.trim() === LEGACY_GIT_HOOK_MARK) {
        skipping = true
        continue
      }
      if (skipping && line.trim() === "") {
        skipping = false
        continue
      }
      if (!skipping) out.push(line)
    }
    const next = `${out.join("\n").replace(/\n+$/, "")}\n`
    const stripped = next.replace(/^#!\/usr\/bin\/env (?:ba)?sh\s*\n?/, "").replace(/^#!\/bin\/(?:ba)?sh\s*\n?/, "").trim()
    return { changed: true, content: next, isEmpty: stripped === "" }
  }

  return { changed: false, content: norm, isEmpty: false }
}

export function installProject({
  projectRoot,
  env,
  agentIds,
  withSkill = false,
  dryRun = false,
  force = false,
} = {}) {
  const root = path.resolve(projectRoot)
  const globalSkillExists = fs.existsSync(path.join(env.canonicalGlobalSkillDir, "SKILL.md"))
  const shouldInstallLocalSkill = withSkill || !globalSkillExists
  const promptBody = loadProjectPromptBody()
  const srcFiles = collectSkillFiles(SKILL_SRC_DIR)

  const ops = []
  const warnings = []
  const notes = []

  if (!shouldInstallLocalSkill) {
    notes.push(`检测到全局 Skill（${env.canonicalGlobalSkillDir}），已跳过项目级 Skill 安装（如需强制落盘请加 --with-skill）`)
  } else {
    const localCanonical = path.join(root, ".agents", "skills", SKILL_NAME)
    const needSync = !isSkillDirInSync(localCanonical, srcFiles)
    ops.push({
      op: needSync ? (fs.existsSync(localCanonical) ? "~" : "+") : "=",
      target: localCanonical,
      label: needSync ? "同步项目级 Skill 真源" : "项目级 Skill 真源已是最新",
      apply: () => {
        if (needSync) syncSkillDir(localCanonical, srcFiles)
      },
    })

    const seenSkillDirs = new Set()
    const localCanonicalSkillsDir = path.dirname(localCanonical)
    for (const id of agentIds) {
      const agent = getAgent(id)
      if (!agent || !agent.projectSkillsDir || seenSkillDirs.has(agent.projectSkillsDir)) continue
      seenSkillDirs.add(agent.projectSkillsDir)
      const parentSkillsDir = path.join(root, agent.projectSkillsDir)
      // 若旧版整目录软链（如 .claude/skills -> ../.agents/skills）仍存在，直接共享真源，避免 --force 删掉真源造自环
      if (isManagedSymlinkTo(parentSkillsDir, localCanonicalSkillsDir)) {
        ops.push({
          op: "=",
          target: parentSkillsDir,
          label: `${agent.name} 已通过目录软链共享项目级 Skill 真源`,
          apply: () => {},
        })
        continue
      }
      const linkPath = path.join(parentSkillsDir, SKILL_NAME)
      const st = lstatSafe(linkPath)
      if (!st) {
        ops.push({
          op: "+",
          target: linkPath,
          label: `${agent.name} 项目单技能软链`,
          apply: () => createDirLink(linkPath, localCanonical),
        })
      } else if (st.isSymbolicLink() && isManagedSymlinkTo(linkPath, localCanonical)) {
        ops.push({ op: "=", target: linkPath, label: `${agent.name} 项目单技能软链已就绪`, apply: () => {} })
      } else if (force) {
        ops.push({
          op: "~",
          target: linkPath,
          label: `${agent.name} 强制替换项目单技能软链`,
          apply: () => createDirLink(linkPath, localCanonical),
        })
      } else {
        warnings.push(`跳过 ${linkPath}：已存在非托管文件或目录（加 --force 可覆盖）`)
        ops.push({ op: "!", target: linkPath, label: "跳过冲突路径", apply: () => {} })
      }
    }
  }

  // 1. 写入项目级 AGENTS.md 标记块
  const agentsMd = path.join(root, "AGENTS.md")
  const existingAgentsMd = readTextIfExists(agentsMd) ?? ""
  const agentsBlock = upsertManagedBlock(existingAgentsMd, promptBody)
  ops.push({
    op: agentsBlock.changed ? (existingAgentsMd ? "~" : "+") : "=",
    target: agentsMd,
    label: agentsBlock.changed ? "写入项目 AGENTS.md 规则块" : "项目 AGENTS.md 规则块已是最新",
    apply: () => {
      if (agentsBlock.changed) writeFileEnsureDir(agentsMd, agentsBlock.content)
    },
  })

  // 2. 若选中 Claude Code，写入 CLAUDE.md 的 @AGENTS.md 标记块
  if (agentIds.includes("claude-code")) {
    const claudeMd = path.join(root, "CLAUDE.md")
    const existingClaude = readTextIfExists(claudeMd) ?? ""
    if (!hasManagedBlock(existingClaude) && existingClaude.split(/\r?\n/).some((l) => l.trim() === CLAUDE_IMPORT)) {
      ops.push({ op: "=", target: claudeMd, label: "CLAUDE.md 已引用 @AGENTS.md", apply: () => {} })
    } else {
      const claudeBlock = upsertManagedBlock(existingClaude, CLAUDE_IMPORT)
      ops.push({
        op: claudeBlock.changed ? (existingClaude ? "~" : "+") : "=",
        target: claudeMd,
        label: claudeBlock.changed ? "写入 CLAUDE.md 引用块" : "CLAUDE.md 引用块已是最新",
        apply: () => {
          if (claudeBlock.changed) writeFileEnsureDir(claudeMd, claudeBlock.content)
        },
      })
    }
  }

  // 3. 写入选中 IDE 的项目旁挂规则文件（去重，保护无标记外部文件）
  const seenRuleFiles = new Set()
  for (const id of agentIds) {
    const agent = getAgent(id)
    if (!agent || !agent.projectRuleFile || !agent.frontmatterAsset) continue
    if (seenRuleFiles.has(agent.projectRuleFile)) continue
    seenRuleFiles.add(agent.projectRuleFile)

    const rulePath = path.join(root, agent.projectRuleFile)
    const frontmatter = fs.readFileSync(path.join(ASSETS_DIR, agent.frontmatterAsset), "utf8")
    const desired = renderSidecarFile(frontmatter, promptBody)
    const existing = readTextIfExists(rulePath)

    if (existing === null) {
      ops.push({
        op: "+",
        target: rulePath,
        label: `${agent.name} 项目旁挂规则`,
        apply: () => writeFileEnsureDir(rulePath, desired),
      })
    } else if (!isManagedSidecarFile(existing)) {
      warnings.push(`跳过 ${rulePath}：已存在无 uni-memory 标记的自定义规则文件，未覆盖`)
      ops.push({ op: "!", target: rulePath, label: "跳过非托管规则文件", apply: () => {} })
    } else if (existing.replace(/\r\n/g, "\n") === desired) {
      ops.push({ op: "=", target: rulePath, label: `${agent.name} 项目旁挂规则已是最新`, apply: () => {} })
    } else {
      ops.push({
        op: "~",
        target: rulePath,
        label: `更新 ${agent.name} 项目旁挂规则`,
        apply: () => writeFileEnsureDir(rulePath, desired),
      })
    }
  }

  // 4. 自动清理旧版 v1 废弃的插件/Hook（避免与 v2 规则及 SQLite 后端冲突导致 Claude Stop hook 误报）
  const legacyHooks = detectLegacyHooks(root, { scope: "project" })
  if (legacyHooks.length > 0) {
    const cleanup = buildLegacyHookCleanupOps(legacyHooks, { rootDir: root, scope: "project" })
    ops.push(...cleanup.ops)
    warnings.push(...cleanup.warnings)
  }

  // 5. 清理不再用于分发的项目级私有技能目录
  const legacySkillCleanup = buildLegacySkillCleanupOps(collectProjectLegacySkillFindings(root), {
    stopAt: root,
  })
  ops.push(...legacySkillCleanup.ops)
  warnings.push(...legacySkillCleanup.warnings)

  let applied = 0
  if (!dryRun) {
    for (const item of ops) {
      if (item.op === "+" || item.op === "~" || item.op === "-") {
        item.apply()
        applied += 1
      }
    }
  }

  const changedCount = ops.filter((o) => o.op === "+" || o.op === "~" || o.op === "-").length
  return { ops, warnings, notes, changedCount, applied, dryRun, skippedLocalSkill: !shouldInstallLocalSkill }
}

/**
 * 项目级 update：仅刷新仓库里已存在的托管文件（docs/memory/RULES.md、托管规则块、托管旁挂规则及本地 Skill），
 * 不凭空新建从未接入过的文件。
 */
export function updateProject({
  projectRoot,
  env,
  dryRun = false,
} = {}) {
  const root = path.resolve(projectRoot)
  const resolvedEnv = env || resolveEnv()
  const promptBody = loadProjectPromptBody()
  const srcFiles = collectSkillFiles(SKILL_SRC_DIR)

  const initOps = []
  const extraOps = []
  const warnings = []
  const notes = []
  let initApplied = 0

  // 1. 若项目已初始化项目级 docs/memory/，刷新托管 RULES.md 并重建索引；
  // 若仅启用全局存储则严禁创建 docs/memory/，仅提示使用 update -g 刷新全局资产
  const projMemDir = projectMemoryDir(root)
  if (fs.existsSync(projMemDir)) {
    const initRes = initProject({ projectRoot: root, env: resolvedEnv, dryRun, warnLegacyHooks: false })
    initOps.push(...initRes.ops)
    initApplied = initRes.applied
    warnings.push(...initRes.warnings)
  } else {
    const globalMatch = lookupGlobalMatch(root, { env: resolvedEnv, autoBind: false })
    if (globalMatch) {
      notes.push(
        `当前项目使用全局记忆存储（UUID: ${globalMatch.uuid}），未创建 docs/memory/；全局 Skill 与提示词请通过 \`uni-memory update -g\` 刷新`,
      )
    }
  }

  // 2. 仅刷新已存在托管块的 AGENTS.md / CLAUDE.md
  const agentsMd = path.join(root, "AGENTS.md")
  const existingAgents = readTextIfExists(agentsMd)
  if (existingAgents !== null && hasManagedBlock(existingAgents)) {
    const block = upsertManagedBlock(existingAgents, promptBody)
    extraOps.push({
      op: block.changed ? "~" : "=",
      target: agentsMd,
      label: block.changed ? "刷新项目 AGENTS.md 规则块" : "项目 AGENTS.md 规则块已是最新",
      apply: () => {
        if (block.changed) writeFileEnsureDir(agentsMd, block.content)
      },
    })
  }

  const claudeMd = path.join(root, "CLAUDE.md")
  const existingClaude = readTextIfExists(claudeMd)
  if (existingClaude !== null && hasManagedBlock(existingClaude)) {
    const block = upsertManagedBlock(existingClaude, CLAUDE_IMPORT)
    extraOps.push({
      op: block.changed ? "~" : "=",
      target: claudeMd,
      label: block.changed ? "刷新 CLAUDE.md 引用块" : "CLAUDE.md 引用块已是最新",
      apply: () => {
        if (block.changed) writeFileEnsureDir(claudeMd, block.content)
      },
    })
  }

  // 3. 仅刷新已存在托管标记的旁挂规则文件
  const seenRuleFiles = new Set()
  for (const agent of AGENTS) {
    if (!agent.projectRuleFile || !agent.frontmatterAsset || seenRuleFiles.has(agent.projectRuleFile)) continue
    seenRuleFiles.add(agent.projectRuleFile)
    const rulePath = path.join(root, agent.projectRuleFile)
    const existing = readTextIfExists(rulePath)
    if (existing === null || !isManagedSidecarFile(existing)) continue
    const frontmatter = fs.readFileSync(path.join(ASSETS_DIR, agent.frontmatterAsset), "utf8")
    const desired = renderSidecarFile(frontmatter, promptBody)
    const changed = existing.replace(/\r\n/g, "\n") !== desired
    extraOps.push({
      op: changed ? "~" : "=",
      target: rulePath,
      label: changed ? `刷新 ${agent.name} 项目旁挂规则` : `${agent.name} 项目旁挂规则已是最新`,
      apply: () => {
        if (changed) writeFileEnsureDir(rulePath, desired)
      },
    })
  }

  // 4. 若仓库内已有本地 Skill 真源，一并刷新
  const localCanonical = path.join(root, ".agents", "skills", SKILL_NAME)
  if (fs.existsSync(path.join(localCanonical, "SKILL.md"))) {
    const needSync = !isSkillDirInSync(localCanonical, srcFiles)
    extraOps.push({
      op: needSync ? "~" : "=",
      target: localCanonical,
      label: needSync ? "刷新项目级 Skill 真源" : "项目级 Skill 真源已是最新",
      apply: () => {
        if (needSync) syncSkillDir(localCanonical, srcFiles)
      },
    })
  }

  // 5. 自动清理旧版 v1 废弃的插件/Hook（如 .claude/hooks/uni-memory.mjs 及 .claude/settings*.json 条目）
  const legacyHooks = detectLegacyHooks(root, { scope: "project" })
  if (legacyHooks.length > 0) {
    const cleanup = buildLegacyHookCleanupOps(legacyHooks, { rootDir: root, scope: "project" })
    extraOps.push(...cleanup.ops)
    warnings.push(...cleanup.warnings)
  }

  // 6. 清理不再用于分发的项目级私有技能目录
  const legacySkillCleanup = buildLegacySkillCleanupOps(collectProjectLegacySkillFindings(root), {
    stopAt: root,
  })
  extraOps.push(...legacySkillCleanup.ops)
  warnings.push(...legacySkillCleanup.warnings)

  let extraApplied = 0
  if (!dryRun) {
    for (const item of extraOps) {
      if (item.op === "+" || item.op === "~" || item.op === "-") {
        item.apply()
        extraApplied += 1
      }
    }
  }

  const ops = [...initOps, ...extraOps]
  const applied = initApplied + extraApplied
  const changedCount = ops.filter((o) => o.op === "+" || o.op === "~" || o.op === "-").length
  return { ops, warnings, notes, changedCount, applied, dryRun }
}

export function uninstallProject({
  projectRoot,
  purgeData = false,
  dryRun = false,
} = {}) {
  const root = path.resolve(projectRoot)
  const ops = []
  const warnings = []

  // 1. 清理 AGENTS.md 与 CLAUDE.md 中的标记块
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const file = path.join(root, name)
    const existing = readTextIfExists(file)
    if (existing === null || !hasManagedBlock(existing)) continue
    const { changed, content, isEmpty } = removeManagedBlock(existing)
    if (!changed) continue
    ops.push({
      op: "-",
      target: file,
      label: `移除 ${name} 中的 uni-memory 规则块`,
      apply: () => {
        if (isEmpty) fs.unlinkSync(file)
        else fs.writeFileSync(file, content, "utf8")
      },
    })
  }

  // 2. 清理托管旁挂规则文件（无标记的不碰）
  const seenRuleFiles = new Set()
  for (const agent of AGENTS) {
    if (!agent.projectRuleFile || seenRuleFiles.has(agent.projectRuleFile)) continue
    seenRuleFiles.add(agent.projectRuleFile)
    const rulePath = path.join(root, agent.projectRuleFile)
    const existing = readTextIfExists(rulePath)
    if (existing === null) continue
    if (!isManagedSidecarFile(existing)) {
      warnings.push(`保留 ${rulePath}：无 uni-memory 标记，视为用户自定义文件`)
      continue
    }
    ops.push({
      op: "-",
      target: rulePath,
      label: `删除 ${agent.projectRuleFile}`,
      apply: () => {
        fs.unlinkSync(rulePath)
        removeEmptyParentIfSafe(path.dirname(rulePath), root)
      },
    })
  }

  // 3. 清理 Git pre-commit hook 片段（兼容普通仓库与 worktree/submodule）
  const gitHookPath = resolveGitPreCommitHookPath(root)
  if (gitHookPath && fs.existsSync(gitHookPath)) {
    const res = removeGitPreCommitHook(gitHookPath)
    if (res.changed) {
      ops.push({
        op: "-",
        target: gitHookPath,
        label: "移除 pre-commit 中的 uni-memory 校验片段",
        apply: () => {
          if (res.isEmpty) fs.unlinkSync(gitHookPath)
          else fs.writeFileSync(gitHookPath, res.content, "utf8")
        },
      })
    }
  }

  // 4. 清理旧版 v1 插件/Hook 与项目级技能（保护 .agents/skills 中其他技能及整目录软链）
  const legacy = detectLegacyProjectArtifacts(root)
  const localCanonicalSkillsDir = path.join(root, ".agents", "skills")
  const localCanonicalSkill = path.join(localCanonicalSkillsDir, SKILL_NAME)

  // 计算删除 uni-memory 之后 .agents/skills 里是否还有其他技能
  let otherSkillsRemain = false
  if (fs.existsSync(localCanonicalSkillsDir)) {
    const others = fs
      .readdirSync(localCanonicalSkillsDir)
      .filter((n) => n !== SKILL_NAME && n !== ".DS_Store")
    otherSkillsRemain = others.length > 0
  }

  const legacyHookFindings = legacy.filter((item) => isLegacyHookArtifactKind(item.kind))
  if (legacyHookFindings.length > 0) {
    const cleanup = buildLegacyHookCleanupOps(legacyHookFindings, { rootDir: root, scope: "project" })
    ops.push(...cleanup.ops)
    warnings.push(...cleanup.warnings)
  }

  for (const item of legacy) {
    if (isLegacyHookArtifactKind(item.kind)) {
      continue
    } else if (item.kind === "agent-project-skill") {
      const entryKind = classifySkillEntry(item.path, localCanonicalSkill)
      if (!entryKind) continue
      if (entryKind === "managed-link") {
        ops.push({
          op: "-",
          target: item.path,
          label: `删除项目级技能软链（${path.relative(root, item.path)}）`,
          apply: () => {
            removeLinkSafe(item.path)
            removeEmptyParentIfSafe(path.dirname(item.path), root)
          },
        })
      } else if (entryKind === "recognized-copy") {
        ops.push({
          op: "-",
          target: item.path,
          label: `删除项目级技能副本（${path.relative(root, item.path)}）`,
          apply: () => {
            fs.rmSync(item.path, { recursive: true, force: true })
            removeEmptyParentIfSafe(path.dirname(item.path), root)
          },
        })
      } else if (lstatSafe(item.path)?.isSymbolicLink()) {
        warnings.push(`保留 ${path.relative(root, item.path)}：软链未指向 .agents/skills/uni-memory`)
      } else {
        warnings.push(`保留 ${path.relative(root, item.path)}：未识别为 uni-memory 托管技能目录`)
      }
    } else if (item.kind === "legacy-dir-symlink") {
      if (otherSkillsRemain) {
        warnings.push(`保留目录软链 ${path.relative(root, item.path)}：.agents/skills 中仍有其他技能`)
      } else {
        ops.push({
          op: "-",
          target: item.path,
          label: `移除空旧版目录软链（${path.relative(root, item.path)}）`,
          apply: () => {
            removeLinkSafe(item.path)
            removeEmptyParentIfSafe(path.dirname(item.path), root)
          },
        })
      }
    } else if (item.kind === "project-skill") {
      ops.push({
        op: "-",
        target: localCanonicalSkill,
        label: "删除项目级 .agents/skills/uni-memory",
        apply: () => {
          fs.rmSync(localCanonicalSkill, { recursive: true, force: true })
          removeEmptyParentIfSafe(localCanonicalSkillsDir, root)
        },
      })
    }
  }

  // 5. 默认绝不动 docs/memory/；仅显式 --purge-data 才删除项目内 docs/memory/（绝不删全局 ~/.uni-memory/）
  const memDir = projectMemoryDir(root)
  if (purgeData && fs.existsSync(memDir)) {
    ops.push({
      op: "-",
      target: memDir,
      label: "删除项目记忆目录 docs/memory/（--purge-data）",
      apply: () => fs.rmSync(memDir, { recursive: true, force: true }),
    })
  }

  let applied = 0
  if (!dryRun) {
    for (const item of ops) {
      if (item.op === "-") {
        item.apply()
        applied += 1
      }
    }
  }

  return { ops, warnings, changedCount: ops.length, applied, dryRun, purgeData }
}

export function doctorProject(projectRoot, env, options = {}) {
  const root = path.resolve(projectRoot)
  const resolvedEnv = env || resolveEnv()
  const nodeVersion = options.nodeVersion || process.versions.node
  const globalState = inspectGlobalState(resolvedEnv)
  const store = resolveMemoryStore(root, {
    env: resolvedEnv,
    autoBind: false,
    checkShadowedGlobal: true,
  })
  const hasStore = store.scope !== "none"
  const legacy = detectLegacyProjectArtifacts(root)

  const problems = []
  const warnings = []
  const notes = []

  notes.push(`项目根：${root}`)
  notes.push(`全局 Skill：${globalState.canonicalExists ? "已安装 ✔" : "未安装（建议运行 uni-memory install -g）"}`)

  let storage = null
  if (!hasStore) {
    problems.push("项目尚未初始化记忆存储（运行 uni-memory init 或 uni-memory init --scope global 初始化）")
  } else if (store.scope === "project") {
    storage = loadConfig(store).config.storage
    notes.push("生效作用域：project")
    notes.push(`记忆目录：${path.relative(root, store.storeDir) || "docs/memory"} ✔`)
    notes.push(`存储后端：${storage}`)
    if (store.shadowedGlobal) {
      warnings.push(
        `检测到双存储冲突：项目级 docs/memory/ 优先于全局记忆 ${store.shadowedGlobal.uuid}（${store.shadowedGlobal.meta?.name || "unnamed"}）；建议运行 uni-memory migrate 或 uni-memory unbind 整合`,
      )
    }
  } else {
    storage = loadConfig(store).config.storage
    notes.push("生效作用域：global")
    notes.push(`全局 UUID：${store.uuid}${store.meta?.name ? `（${store.meta.name}）` : ""}`)
    notes.push(`存储路径：${store.storeDir} ✔`)
    notes.push(`存储后端：${storage}`)
  }

  // 检测旧版 v1 冲突（插件/Hook 或全局已安装时项目内仍残留旧版技能）
  for (const item of legacy) {
    const rel = path.relative(root, item.path)
    if (isLegacyHookArtifactKind(item.kind)) {
      if (item.parseError) {
        warnings.push(`发现旧版 v1 插件/Hook 遗留但 JSON 解析失败：${rel}（请手动移除其中的 ${SKILL_NAME}.mjs 条目）`)
      } else {
        warnings.push(
          `发现旧版 v1 插件/Hook 遗留（可能导致 Claude Code 出现 Stop hook 误报）：${rel}（运行 uni-memory update 自动清理）`,
        )
      }
    } else if (
      (item.kind === "project-skill" || item.kind === "agent-project-skill") &&
      !item.fromLegacyDir &&
      globalState.canonicalExists
    ) {
      warnings.push(`项目内存在本地 Skill（${rel}），与全局 Skill 重复（建议运行 uni-memory uninstall --yes 清理旧版项目技能）`)
    }
  }
  for (const finding of collectProjectLegacySkillFindings(root)) {
    const rel = path.relative(root, finding.path)
    if (finding.kind === "unrecognized") {
      warnings.push(`发现遗留项目级私有技能条目（需人工处理）：${rel}`)
    } else {
      warnings.push(`发现遗留项目级私有技能条目（可自动清理）：${rel}（运行 uni-memory update 清理）`)
    }
  }

  warnings.push(...collectGlobalLegacyHookWarnings(resolvedEnv, globalState.canonicalExists))

  // 检查已有项目 AGENTS.md 规则块与旁挂规则版本/内容
  const projectPromptBody = loadProjectPromptBody()
  const agentsMdContent = readTextIfExists(path.join(root, "AGENTS.md"))
  if (agentsMdContent !== null && hasManagedBlock(agentsMdContent)) {
    let outdated = getManagedBlockVersion(agentsMdContent) !== BLOCK_VERSION
    if (!outdated) {
      try {
        outdated = upsertManagedBlock(agentsMdContent, projectPromptBody).changed
      } catch {
        outdated = true
      }
    }
    if (outdated) {
      warnings.push("项目 AGENTS.md 规则块已过旧（运行 uni-memory update 刷新）")
    }
  }

  const seenRuleFiles = new Set()
  for (const agent of AGENTS) {
    if (!agent.projectRuleFile || !agent.frontmatterAsset || seenRuleFiles.has(agent.projectRuleFile)) continue
    seenRuleFiles.add(agent.projectRuleFile)
    const rulePath = path.join(root, agent.projectRuleFile)
    const content = readTextIfExists(rulePath)
    if (!content || !isManagedSidecarFile(content)) continue
    const frontmatter = fs.readFileSync(path.join(ASSETS_DIR, agent.frontmatterAsset), "utf8")
    const desired = renderSidecarFile(frontmatter, projectPromptBody)
    const versionOld = getSidecarVersion(content) !== BLOCK_VERSION
    if (versionOld || content.replace(/\r\n/g, "\n") !== desired) {
      const label = versionOld ? "版本过旧" : "内容已过旧"
      warnings.push(`项目旁挂规则${label}：${agent.projectRuleFile}（运行 uni-memory update 刷新）`)
    }
  }

  let checkResult = null
  let stats = null
  if (hasStore) {
    if (storage === "sqlite" && !supportsSqlite(nodeVersion)) {
      try {
        assertSqliteSupported(nodeVersion)
      } catch (err) {
        problems.push(err.message)
      }
    } else {
      checkResult = checkMemory(store, { nodeVersion, env: resolvedEnv })
      if (checkResult.errors.length > 0) {
        for (const err of checkResult.errors) problems.push(`记忆校验错误：${err}`)
      }
      for (const w of checkResult.warnings) warnings.push(`记忆校验提醒：${w}`)
      stats = collectStats(store, { noGit: true, env: resolvedEnv })
    }
  }

  return {
    ok: problems.length === 0,
    scope: store.scope,
    uuid: store.uuid,
    storeDir: store.storeDir,
    shadowedGlobal: store.shadowedGlobal,
    storage,
    problems,
    warnings,
    notes,
    legacy,
    checkResult,
    stats,
  }
}

// ---------- CLI 参数解析与命令入口 ----------

const VALUE_FLAGS = new Set(["agents", "tools", "target", "root"])
const BOOLEAN_FLAGS = new Set([
  "global",
  "yes",
  "help",
  "dry-run",
  "force",
  "refresh",
  "with-skill",
  "purge-cli",
  "purge-data",
  "json",
])

function parseFlags(argv) {
  const flags = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "-g" || token === "--global") {
      flags.global = true
    } else if (token === "-y" || token === "--yes") {
      flags.yes = true
    } else if (token === "-h" || token === "--help") {
      flags.help = true
    } else if (token.startsWith("--")) {
      const eq = token.indexOf("=")
      if (eq !== -1) {
        const key = token.slice(2, eq)
        const val = token.slice(eq + 1)
        if (!VALUE_FLAGS.has(key)) {
          throw new Error(`未知选项：--${key}`)
        }
        if (!val) throw new Error(`选项 --${key} 缺少参数值`)
        flags[key] = val
      } else {
        const key = token.slice(2)
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1]
          if (!next || next.startsWith("-")) {
            throw new Error(`选项 --${key} 缺少参数值`)
          }
          flags[key] = next
          i += 1
        } else if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true
        } else {
          throw new Error(`未知选项：${token}`)
        }
      }
    } else if (token.startsWith("-")) {
      throw new Error(`未知选项：${token}`)
    } else {
      flags._.push(token)
    }
  }
  return flags
}

function printOps(ops) {
  if (!ops.length) {
    console.log("  （无待处理项）")
    return
  }
  for (const item of ops) {
    console.log(`  ${item.op} ${item.target}  — ${item.label}`)
  }
}

function printWarningsAndNotes(warnings = [], notes = []) {
  for (const w of warnings) console.warn(`⚠ ${w}`)
  for (const n of notes) console.log(`ℹ ${n}`)
}

function printInstallerHelp(command) {
  const common = `通用选项：
  -g, --global          作用于本机全局（~/.agents/skills 与各 Agent 全局目录）
  --agents <spec>       auto | all | none | 逗号分隔 ID（--tools 为同义别名）
  --refresh             仅刷新已接入的 Agent，不增删
  --dry-run             仅预览计划改动，不落盘
  -y, --yes             非交互模式直接落盘
  --force               强制覆盖非托管同名技能目录
  --with-skill          项目级 install 时强制安装本地 Skill（即使全局已安装）
  --purge-cli           仅 uninstall -g：清理受管 CLI 本体（npm 安装输出手动命令）
  --purge-data          仅项目级 uninstall：连 docs/memory/ 记忆数据一起删除（危险）
  --target <dir>        项目根目录（默认自动向上查找）
  --json                以 JSON 输出（agents / doctor 支持）`
  console.log(`uni-memory ${command}\n\n${common}`)
}

export async function runInstallerCommand(command, rawArgs = [], options = {}) {
  const flags = parseFlags(rawArgs)
  if (flags.help) {
    printInstallerHelp(command)
    return
  }

  const env = options.env || resolveEnv()
  const isGlobal = Boolean(flags.global)
  const dryRun = Boolean(flags["dry-run"])
  const force = Boolean(flags.force)
  const agentsSpec = flags.agents ?? flags.tools ?? null
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !flags.yes && !dryRun

  // 1. uni-memory agents
  if (command === "agents") {
    const state = inspectGlobalState(env)
    if (flags.json) {
      console.log(JSON.stringify(state, null, 2))
      return
    }
    console.log(`全局 Skill 真源：${state.canonicalSkillDir}（${state.canonicalExists ? (state.canonicalInSync ? "最新" : "需刷新") : "未安装"}）\n`)
    for (const a of state.agents) {
      const det = a.detected ? "已安装" : "未安装"
      const inst = a.installed ? "已接入" : "未接入"
      const skill = a.universalGlobalSkill ? "原生(~/.agents)" : a.skillStatus
      const prompt = a.promptPath ? a.promptStatus : "无全局文件"
      console.log(`  ${a.id.padEnd(13)} ${a.name.padEnd(19)} ${det} · ${inst} · skill:${skill} · prompt:${prompt}`)
    }
    return
  }

  // 2. uni-memory doctor [-g]
  if (command === "doctor") {
    if (isGlobal) {
      const report = doctorGlobal(env)
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        for (const n of report.notes) console.log(n)
        const installedNames = report.state.agents.filter((a) => a.installed).map((a) => a.name)
        console.log(`已接入 Agent：${installedNames.length ? installedNames.join("、") : "无"}`)
        for (const w of report.warnings || []) console.warn(`⚠ ${w}`)
        for (const p of report.problems) console.error(`✖ ${p}`)
        if (report.ok) console.log("✔ 全局安装状态健康")
      }
      if (!report.ok) process.exitCode = 1
      return
    }

    const root = path.resolve(flags.target || flags.root || findRoot())
    const report = doctorProject(root, env)
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      for (const n of report.notes) console.log(n)
      for (const w of report.warnings) console.warn(`⚠ ${w}`)
      for (const p of report.problems) console.error(`✖ ${p}`)
      if (report.stats) {
        console.log(
          `记忆统计：共 ${report.stats.total} 条（铁律 ${report.stats.pinnedCount} · 待审 ${report.stats.draftCount} · 归档 ${report.stats.archivedCount}）`,
        )
      }
      if (report.ok) console.log("✔ 项目记忆状态健康")
    }
    if (!report.ok) process.exitCode = 1
    return
  }

  // 3. uni-memory update [-g]
  if (command === "update") {
    if (isGlobal) {
      const state = inspectGlobalState(env)
      if (!state.canonicalExists) {
        console.log("ℹ 尚未进行全局安装，请先运行 `uni-memory install -g`。")
        return
      }
      // 刷新 / 升级只看「资产已就位」，不看能不能检测到工具：
      // CLI 不在当前 shell 的 PATH、应用装在非常规位置时，已写好的提示词块也必须能刷到新版本
      const res = installGlobal({ env, agentIds: state.wiredAgentIds, dryRun, force })
      printOps(res.ops)
      printWarningsAndNotes(res.warnings, res.notes)
      if (dryRun) console.log(`\n干跑：${res.changedCount} 处待更新`)
      else console.log(`\n✔ 已刷新全局资产（${res.applied} 处改动）`)
      return
    }
    const root = path.resolve(flags.target || flags.root || findRoot())
    const res = updateProject({
      projectRoot: root,
      env,
      dryRun,
    })
    printOps(res.ops)
    printWarningsAndNotes(res.warnings, res.notes)
    if (dryRun) console.log(`\n干跑：${res.changedCount} 处待更新`)
    else console.log(`\n✔ 已刷新项目模板与规则（${res.applied} 处改动）`)
    return
  }

  // 4. uni-memory install [-g]
  if (command === "install") {
    if (isGlobal) {
      const state = inspectGlobalState(env)
      let selectedIds
      let removedIds = []
      const preWarnings = []

      if (flags.refresh) {
        selectedIds = state.wiredAgentIds
      } else if (agentsSpec) {
        const spec = String(agentsSpec).trim().toLowerCase()
        selectedIds = resolveAgentSelection(agentsSpec, state.detectedAgentIds, { allMeansDetected: true })
        const detectedSet = new Set(state.detectedAgentIds)
        if (spec === "all") {
          const skipped = state.agents.filter((a) => !a.detected).map((a) => a.id)
          if (skipped.length) {
            preWarnings.push(`--agents all 仅覆盖本机已安装的 Agent，未安装已跳过：${skipped.join("、")}`)
          }
        } else if (spec !== "auto" && spec !== "none") {
          // 显式点名不拦截：给装在非常规路径（PATH 里没有、免安装版）的用户留逃生舱
          for (const id of selectedIds) {
            if (detectedSet.has(id)) continue
            const name = getAgent(id)?.name || id
            preWarnings.push(
              `${name}（${id}）本机未检测到 CLI 或应用，仍按你的指定执行；若它确实没装，写入的文件不会被任何工具读取`,
            )
          }
        }
      } else if (isTTY) {
        const installedSet = new Set(state.installedAgentIds)
        const items = state.agents.map((a) => {
          const badge = !a.detected ? "[未安装]" : a.installed ? "[已接入]" : "[新检测]"
          const detail = [
            a.universalGlobalSkill ? "原生读 ~/.agents/skills" : a.linkPath?.replace(env.homeDir, "~"),
            a.promptPath ? a.promptPath.replace(env.homeDir, "~") : "无全局规则文件",
          ].join(" + ")
          return {
            id: a.id,
            label: `${a.name} (${a.id})`,
            badge,
            detail,
            detected: a.detected,
            disabled: !a.detected,
            selected: a.detected,
          }
        })
        const summaryLines = [
          `全局 Skill 真源：${state.canonicalExists ? (state.canonicalInSync ? "已安装（最新）" : "已安装（可刷新）") : "首次安装"}`,
          `当前状态：已接入 ${state.installedAgentIds.length} 个 · 新检测到 ${state.agents.filter((a) => a.detected && !a.installed).length} 个 · 未安装 ${state.agents.filter((a) => !a.detected).length} 个（不可选）`,
        ]
        const picked = await runMultiSelect({
          title: "uni-memory 全局安装（install -g）",
          summaryLines,
          items,
        })
        if (picked === null) {
          console.log("已取消安装。")
          return
        }
        selectedIds = picked
        const pickedSet = new Set(picked)
        removedIds = [...installedSet].filter((id) => !pickedSet.has(id))
      } else {
        selectedIds = state.installedAgentIds.length
          ? [...new Set([...state.wiredAgentIds, ...state.detectedAgentIds])]
          : state.detectedAgentIds
      }

      const res = installGlobal({ env, agentIds: selectedIds, removedAgentIds: removedIds, dryRun, force })
      printOps(res.ops)
      printWarningsAndNotes([...preWarnings, ...res.warnings], res.notes)
      if (dryRun) {
        console.log(`\n干跑：${res.changedCount} 处待改动（去掉 --dry-run 并加 --yes 落盘）`)
      } else {
        console.log(`\n✔ 全局安装完成（${res.applied} 处改动）`)
        console.log("下一步：进入目标项目运行 `uni-memory init` 即可启用该项目的记忆系统。")
      }
      return
    }

    // 项目级 install
    const root = path.resolve(flags.target || flags.root || findRoot())
    const detected = detectProjectAgents(root)
    let selectedIds
    if (agentsSpec) {
      selectedIds = resolveAgentSelection(agentsSpec, detected)
    } else if (isTTY) {
      const detectedSet = new Set(detected)
      const items = AGENTS.map((a) => ({
        id: a.id,
        label: `${a.name} (${a.id})`,
        badge: detectedSet.has(a.id) ? "[已检测]" : "[未检测]",
        detail: a.projectRuleFile || (a.usesClaudeImport ? "CLAUDE.md (@AGENTS.md)" : "AGENTS.md"),
        detected: detectedSet.has(a.id),
        selected: detectedSet.has(a.id),
      }))
      const picked = await runMultiSelect({
        title: `uni-memory 项目级接入（${root}）`,
        summaryLines: ["检测到全局 Skill 时将自动跳过项目级 Skill 安装，仅写入项目规则。"],
        items,
      })
      if (picked === null) {
        console.log("已取消安装。")
        return
      }
      selectedIds = picked
    } else {
      selectedIds = detected
    }

    const res = installProject({
      projectRoot: root,
      env,
      agentIds: selectedIds,
      withSkill: Boolean(flags["with-skill"]),
      dryRun,
      force,
    })
    printOps(res.ops)
    printWarningsAndNotes(res.warnings, res.notes)
    if (dryRun) console.log(`\n干跑：${res.changedCount} 处待改动`)
    else console.log(`\n✔ 项目级接入完成（${res.applied} 处改动）`)
    return
  }

  // 5. uni-memory uninstall [-g]
  if (command === "uninstall") {
    if (isGlobal) {
      const targetIds = agentsSpec ? resolveAgentSelection(agentsSpec, []) : null
      const purgeCli = Boolean(flags["purge-cli"])
      if (!dryRun && !flags.yes) {
        const preview = uninstallGlobal({ env, agentIds: targetIds, purgeCli, dryRun: true })
        printOps(preview.ops)
        printWarningsAndNotes(preview.warnings, preview.notes)
        if (preview.changedCount === 0) {
          console.log("\n✔ 无需清理（未检测到全局安装项）")
          return
        }
        if (!isTTY) {
          console.error("\n✖ 非交互模式下执行卸载需显式传入 --yes（或使用 --dry-run 预览）。")
          process.exitCode = 1
          return
        }
        const isNpmManaged =
          preview.installMode?.mode === "npm-global" || preview.installMode?.mode === "npm-link"
        const question = purgeCli
          ? isNpmManaged
            ? "确认执行全局卸载？（CLI 需随后通过 npm 手动卸载）"
            : "确认执行全局卸载并删除本机 CLI 本体？"
          : "确认执行全局卸载（保留 CLI 本体）？"
        if (!(await confirmAction(question))) {
          console.log("已取消卸载。")
          return
        }
      }
      const res = uninstallGlobal({
        env,
        agentIds: targetIds,
        purgeCli,
        dryRun,
      })
      printOps(res.ops)
      printWarningsAndNotes(res.warnings, res.notes)
      if (dryRun) {
        console.log(`\n干跑：${res.changedCount} 处待清理`)
      } else {
        console.log(`\n✔ 全局卸载完成（${res.applied} 处清理）`)
        if (!purgeCli) {
          console.log("ℹ 已保留 uni-memory CLI 本体；如需连 CLI 一起删除，请加 --purge-cli。")
        }
      }
      return
    }

    const root = path.resolve(flags.target || flags.root || findRoot())
    const purgeData = Boolean(flags["purge-data"])
    if (!dryRun && !flags.yes) {
      const preview = uninstallProject({ projectRoot: root, purgeData, dryRun: true })
      printOps(preview.ops)
      printWarningsAndNotes(preview.warnings)
      if (preview.changedCount === 0) {
        console.log("\n✔ 无需清理（未检测到项目级接入项）")
        return
      }
      if (!isTTY) {
        console.error("\n✖ 非交互模式下执行卸载需显式传入 --yes（或使用 --dry-run 预览）。")
        process.exitCode = 1
        return
      }
      const question = purgeData
        ? "危险操作：确认清理项目接入并永久删除 docs/memory/ 全部记忆数据？"
        : "确认执行项目级卸载（保留 docs/memory/ 数据）？"
      if (!(await confirmAction(question))) {
        console.log("已取消卸载。")
        return
      }
    }
    const res = uninstallProject({
      projectRoot: root,
      purgeData,
      dryRun,
    })
    printOps(res.ops)
    printWarningsAndNotes(res.warnings)
    if (dryRun) {
      console.log(`\n干跑：${res.changedCount} 处待清理`)
    } else {
      console.log(`\n✔ 项目级卸载完成（${res.applied} 处清理）`)
      if (!purgeData) {
        console.log("ℹ docs/memory/ 记忆数据已完整保留；如需删除请显式传 --purge-data。")
      }
    }
  }
}
