import fs from "node:fs"
import path from "node:path"
import { SKILL_NAME } from "./paths.mjs"

/**
 * 支持的 AI 编程工具注册表。
 * universalGlobalSkill=true 表示该工具原生扫描 ~/.agents/skills，无需再建单技能软链；
 * 只有 Claude Code、WorkBuddy（国内版）与 WorkBuddy AI（国际版）仍需在私有目录建立单技能软链。
 *
 * detectClis / detectMacApps 只用于判断「本机是否装了这款工具」（Windows 侧的可执行名由 detectMacApps 去后缀推导）。
 * 故意不认配置目录：卸载后的残留目录、以及本工具自己写提示词时创建的目录，都不能当作安装证据。
 */
export const AGENTS = Object.freeze([
  {
    id: "claude-code",
    name: "Claude Code",
    detectProjectMarkers: [".claude", "CLAUDE.md"],
    detectClis: ["claude"],
    detectMacApps: ["Claude.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".claude/skills",
    globalPromptFile: ".claude/CLAUDE.md",
    projectSkillsDir: ".claude/skills",
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: true,
  },
  {
    id: "codex",
    name: "Codex",
    detectProjectMarkers: [".codex"],
    detectClis: ["codex"],
    detectMacApps: [],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".codex/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "opencode",
    name: "OpenCode",
    detectProjectMarkers: [".opencode", "opencode.json", "opencode.jsonc"],
    detectClis: ["opencode"],
    detectMacApps: [],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".config/opencode/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "pi",
    name: "Pi",
    detectProjectMarkers: [".pi"],
    detectClis: ["pi"],
    detectMacApps: [],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".pi/agent/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "omp",
    name: "Oh My Pi",
    detectProjectMarkers: [".omp"],
    detectClis: ["omp"],
    detectMacApps: [],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".omp/agent/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    detectProjectMarkers: [".agents", "GEMINI.md"],
    detectClis: ["agy"],
    detectMacApps: ["Antigravity.app"],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".gemini/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: ".agents/rules/uni-memory.md",
    frontmatterAsset: "rule.antigravity.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    detectProjectMarkers: [".qoder"],
    detectClis: ["qoder"],
    detectMacApps: ["Qoder CN.app"],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".qoder-cn/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: ".qoder/rules/uni-memory.md",
    frontmatterAsset: "rule.qoder-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "qoder",
    name: "Qoder",
    detectProjectMarkers: [".qoder"],
    detectClis: [],
    detectMacApps: ["Qoder.app"],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".qoder/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: ".qoder/rules/uni-memory.md",
    frontmatterAsset: "rule.qoder-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "trae-cn",
    name: "TRAE CN",
    detectProjectMarkers: [".trae"],
    detectClis: ["trae"],
    detectMacApps: ["Trae CN.app"],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: null,
    projectSkillsDir: null,
    projectRuleFile: ".trae/rules/uni-memory.md",
    frontmatterAsset: "rule.trae-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "trae",
    name: "TRAE",
    detectProjectMarkers: [".trae"],
    detectClis: [],
    detectMacApps: ["Trae.app"],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: null,
    projectSkillsDir: null,
    projectRuleFile: ".trae/rules/uni-memory.md",
    frontmatterAsset: "rule.trae-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    detectProjectMarkers: [".workbuddy"],
    detectClis: ["workbuddy"],
    detectMacApps: ["WorkBuddy.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".workbuddy/skills",
    globalPromptFile: ".workbuddy/AGENTS.md",
    projectSkillsDir: ".workbuddy/skills",
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "workbuddy-ai",
    name: "WorkBuddy AI",
    detectProjectMarkers: [".workbuddy-ai"],
    detectClis: [],
    detectMacApps: ["WorkBuddy AI.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".workbuddy-ai/skills",
    globalPromptFile: ".workbuddy-ai/AGENTS.md",
    projectSkillsDir: ".workbuddy-ai/skills",
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "minimax-code",
    name: "MiniMax Code",
    detectProjectMarkers: [".minimax"],
    detectClis: ["mcode", "mcode-tools"],
    detectMacApps: [],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".minimax/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
])

/**
 * 已不再支持的 Agent ID（仅用于 `--agents` 报错提示，不做任何残留清理）。
 */
export const REMOVED_AGENT_IDS = Object.freeze(["omo", "gemini-cli", "cursor"])

/**
 * 不再用于分发、但仍需清理的全局私有技能目录（相对家目录）。
 * owners 记录历史归属 Agent ID，供按 Agent 局部卸载时缩小清理范围。
 * 不含 .claude/skills 与 .workbuddy/skills：它们仍是现行布局。
 */
export const LEGACY_GLOBAL_SKILL_DIRS = Object.freeze([
  Object.freeze({ dir: ".config/opencode/skills", owners: Object.freeze(["opencode"]) }),
  Object.freeze({ dir: ".qoder-cn/skills", owners: Object.freeze(["qoder-cn"]) }),
  Object.freeze({ dir: ".qoder/skills", owners: Object.freeze(["qoder"]) }),
  Object.freeze({ dir: ".trae-cn/skills", owners: Object.freeze(["trae-cn"]) }),
  Object.freeze({ dir: ".trae/skills", owners: Object.freeze(["trae"]) }),
])

/**
 * 不再用于分发、但仍需清理的项目级私有技能目录（相对仓库根）。
 * 不含 .claude/skills 与 .workbuddy/skills：它们仍是现行布局。
 */
export const LEGACY_PROJECT_SKILL_DIRS = Object.freeze([
  Object.freeze({ dir: ".opencode/skills", owners: Object.freeze(["opencode"]) }),
  Object.freeze({ dir: ".qoder/skills", owners: Object.freeze(["qoder-cn", "qoder"]) }),
  Object.freeze({ dir: ".trae/skills", owners: Object.freeze(["trae-cn", "trae"]) }),
])

const AGENT_BY_ID = new Map(AGENTS.map((a) => [a.id, a]))
const REMOVED_AGENT_ID_SET = new Set(REMOVED_AGENT_IDS)

export function getAgent(id) {
  return AGENT_BY_ID.get(id) || null
}

export function listAgentIds() {
  return AGENTS.map((a) => a.id)
}

export function globalSkillLinkPath(agent, env) {
  if (!agent.globalSkillsDir) return null
  return path.join(env.homeDir, agent.globalSkillsDir, SKILL_NAME)
}

export function globalPromptFilePath(agent, env) {
  if (!agent.globalPromptFile) return null
  return path.join(env.homeDir, agent.globalPromptFile)
}

function appBaseName(appName) {
  return String(appName).replace(/\.(app|exe|lnk)$/i, "")
}

/**
 * 判断应用是否已安装：macOS 认 <name>.app，Windows 认同名 .exe / 开始菜单 .lnk / 安装目录内的同名 .exe。
 * Windows 上的可执行名一律由 macOS 应用名去掉 .app 后缀推导，不再单独配置，避免出现没人验证过的空字段。
 */
export function hostAppExists(agent, env) {
  const isWin = env.platform === "win32"
  const macApps = agent.detectMacApps ?? []
  const names = isWin ? macApps.map(appBaseName) : macApps
  for (const appDir of env.applicationsDirs || []) {
    for (const name of names) {
      if (fs.existsSync(path.join(appDir, name))) return true
      if (!isWin) continue
      const base = appBaseName(name)
      if (fs.existsSync(path.join(appDir, `${base}.lnk`))) return true
      if (fs.existsSync(path.join(appDir, `${base}.exe`))) return true
      if (fs.existsSync(path.join(appDir, base, `${base}.exe`))) return true
    }
  }
  return false
}

/**
 * 本机是否装了这款工具：只认 PATH 里的 CLI 与已安装的应用程序。
 */
export function detectHostAgent(agent, env) {
  for (const cli of agent.detectClis ?? []) {
    if (env.commandExists(cli)) return true
  }
  return hostAppExists(agent, env)
}

export function detectHostAgents(env) {
  return AGENTS.filter((a) => detectHostAgent(a, env)).map((a) => a.id)
}

export function detectProjectAgents(projectRoot) {
  return AGENTS.filter((a) =>
    a.detectProjectMarkers.some((marker) => fs.existsSync(path.join(projectRoot, marker))),
  ).map((a) => a.id)
}

/**
 * 解析 --agents 参数。
 * allMeansDetected=true 时，all 只保留本机已安装的 Agent（安装场景用，避免给没装的工具写文件）；
 * 显式点名的 ID 不做过滤，由调用方决定是否告警。卸载场景保持 all = 全部注册 Agent。
 */
export function resolveAgentSelection(spec, detectedIds, { allMeansDetected = false } = {}) {
  // 关键字 auto / all / none 大小写不敏感；Agent ID 仍严格区分大小写
  const raw = String(spec ?? "").trim()
  const keyword = raw.toLowerCase()
  if (!raw || keyword === "auto") return [...detectedIds]
  if (keyword === "all") {
    if (!allMeansDetected) return listAgentIds()
    const detected = new Set(detectedIds)
    return listAgentIds().filter((id) => detected.has(id))
  }
  if (keyword === "none") return []
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const unique = []
  const seen = new Set()
  for (const id of ids) {
    if (!AGENT_BY_ID.has(id)) {
      if (REMOVED_AGENT_ID_SET.has(id)) {
        throw new Error(`Agent ${id} 已不再支持（不再检测与安装）。`)
      }
      throw new Error(`未知 Agent ID：${id}。可用列表：${listAgentIds().join(", ")}`)
    }
    if (!seen.has(id)) {
      seen.add(id)
      unique.push(id)
    }
  }
  return unique
}

/**
 * 按绝对路径对多个 Agent 共用的全局提示词文件去重。
 * 返回 Map<absPath, agentId[]>。
 */
export function collectGlobalPromptTargets(agentIds, env) {
  const targets = new Map()
  for (const id of agentIds) {
    const agent = AGENT_BY_ID.get(id)
    if (!agent || !agent.globalPromptFile) continue
    const abs = globalPromptFilePath(agent, env)
    if (!targets.has(abs)) targets.set(abs, [])
    targets.get(abs).push(id)
  }
  return targets
}
