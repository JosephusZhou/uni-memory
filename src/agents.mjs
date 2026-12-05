import fs from "node:fs"
import path from "node:path"
import { SKILL_NAME } from "./paths.mjs"

/**
 * 14 款支持的 AI 编程工具注册表（参考 OpenSpec 2.x 全局技能路径规范）。
 * universalGlobalSkill=true 表示该工具原生扫描 ~/.agents/skills，无需再建单技能软链。
 */
export const AGENTS = Object.freeze([
  {
    id: "claude-code",
    name: "Claude Code",
    detectGlobalDirs: [".claude"],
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
    detectGlobalDirs: [".codex"],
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
    detectGlobalDirs: [".config/opencode"],
    detectProjectMarkers: [".opencode", "opencode.json", "opencode.jsonc"],
    detectClis: ["opencode"],
    detectMacApps: [],
    universalGlobalSkill: false,
    globalSkillsDir: ".config/opencode/skills",
    globalPromptFile: ".config/opencode/AGENTS.md",
    projectSkillsDir: ".opencode/skills",
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "pi",
    name: "Pi",
    detectGlobalDirs: [".pi"],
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
    detectGlobalDirs: [".omp"],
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
    id: "omo",
    name: "OmO",
    detectGlobalDirs: [".omo"],
    detectProjectMarkers: [".omo"],
    detectClis: ["omo"],
    detectMacApps: [],
    universalGlobalSkill: true,
    globalSkillsDir: null,
    globalPromptFile: ".omo/agent/AGENTS.md",
    projectSkillsDir: null,
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    detectGlobalDirs: [".gemini/antigravity", ".gemini/config"],
    detectProjectMarkers: [".agents", "GEMINI.md"],
    detectClis: [],
    detectMacApps: ["Antigravity.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".gemini/config/skills",
    globalPromptFile: ".gemini/GEMINI.md",
    projectSkillsDir: null,
    projectRuleFile: ".agents/rules/uni-memory.md",
    frontmatterAsset: "rule.antigravity.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    detectGlobalDirs: [".gemini/skills"],
    detectProjectMarkers: [".gemini"],
    detectClis: ["gemini"],
    detectMacApps: [],
    universalGlobalSkill: false,
    globalSkillsDir: ".gemini/skills",
    globalPromptFile: ".gemini/GEMINI.md",
    projectSkillsDir: ".gemini/skills",
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    detectGlobalDirs: [".qoder-cn"],
    detectProjectMarkers: [".qoder"],
    detectClis: ["qoder"],
    detectMacApps: ["Qoder CN.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".qoder-cn/skills",
    globalPromptFile: ".qoder-cn/AGENTS.md",
    projectSkillsDir: ".qoder/skills",
    projectRuleFile: ".qoder/rules/uni-memory.md",
    frontmatterAsset: "rule.qoder-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "qoder",
    name: "Qoder",
    detectGlobalDirs: [".qoder"],
    detectProjectMarkers: [".qoder"],
    detectClis: [],
    detectMacApps: ["Qoder.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".qoder/skills",
    globalPromptFile: ".qoder/AGENTS.md",
    projectSkillsDir: ".qoder/skills",
    projectRuleFile: ".qoder/rules/uni-memory.md",
    frontmatterAsset: "rule.qoder-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "trae-cn",
    name: "TRAE CN",
    detectGlobalDirs: [".trae-cn"],
    detectProjectMarkers: [".trae"],
    detectClis: ["trae"],
    detectMacApps: ["Trae CN.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".trae-cn/skills",
    globalPromptFile: null,
    projectSkillsDir: ".trae/skills",
    projectRuleFile: ".trae/rules/uni-memory.md",
    frontmatterAsset: "rule.trae-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "trae",
    name: "TRAE",
    detectGlobalDirs: [".trae"],
    detectProjectMarkers: [".trae"],
    detectClis: [],
    detectMacApps: ["Trae.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".trae/skills",
    globalPromptFile: null,
    projectSkillsDir: ".trae/skills",
    projectRuleFile: ".trae/rules/uni-memory.md",
    frontmatterAsset: "rule.trae-cn.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "cursor",
    name: "Cursor",
    detectGlobalDirs: [".cursor"],
    detectProjectMarkers: [".cursor"],
    detectClis: ["cursor"],
    detectMacApps: ["Cursor.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".cursor/skills",
    globalPromptFile: null,
    projectSkillsDir: ".cursor/skills",
    projectRuleFile: ".cursor/rules/uni-memory.mdc",
    frontmatterAsset: "rule.cursor.frontmatter",
    usesClaudeImport: false,
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    detectGlobalDirs: [".workbuddy"],
    detectProjectMarkers: [".workbuddy"],
    detectClis: ["workbuddy"],
    detectMacApps: ["WorkBuddy.app"],
    universalGlobalSkill: false,
    globalSkillsDir: ".workbuddy/skills",
    globalPromptFile: null,
    projectSkillsDir: ".workbuddy/skills",
    projectRuleFile: null,
    frontmatterAsset: null,
    usesClaudeImport: false,
  },
])

const AGENT_BY_ID = new Map(AGENTS.map((a) => [a.id, a]))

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

export function detectHostAgent(agent, env) {
  for (const rel of agent.detectGlobalDirs) {
    if (fs.existsSync(path.join(env.homeDir, rel))) return true
  }
  for (const cli of agent.detectClis) {
    if (env.commandExists(cli)) return true
  }
  for (const app of agent.detectMacApps) {
    for (const appDir of env.applicationsDirs) {
      if (fs.existsSync(path.join(appDir, app))) return true
    }
  }
  return false
}

export function detectHostAgents(env) {
  return AGENTS.filter((a) => detectHostAgent(a, env)).map((a) => a.id)
}

export function detectProjectAgents(projectRoot) {
  return AGENTS.filter((a) =>
    a.detectProjectMarkers.some((marker) => fs.existsSync(path.join(projectRoot, marker))),
  ).map((a) => a.id)
}

export function resolveAgentSelection(spec, detectedIds) {
  if (!spec || spec === "auto") return [...detectedIds]
  if (spec === "all") return listAgentIds()
  if (spec === "none") return []
  const ids = String(spec)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const unique = []
  const seen = new Set()
  for (const id of ids) {
    if (!AGENT_BY_ID.has(id)) {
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
 * 按绝对路径对多个 Agent 共用的全局提示词文件去重（如 antigravity 与 gemini-cli 共用 ~/.gemini/GEMINI.md）。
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
