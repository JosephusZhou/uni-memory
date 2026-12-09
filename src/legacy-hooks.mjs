import fs from "node:fs"
import path from "node:path"
import { SKILL_NAME } from "./paths.mjs"

export const LEGACY_PLUGIN_HEAD = "// uni-memory:"
const LEGACY_CLAUDE_HOOK_MARKERS = [LEGACY_PLUGIN_HEAD, "[uni-memory 兜底检查]"]
const CLAUDE_SETTINGS_FILES = ["settings.json", "settings.local.json"]
const LEGACY_HOOK_CMD_RE = new RegExp(
  `(?:^|[^A-Za-z0-9_.-])${SKILL_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.mjs(?:$|[^A-Za-z0-9_.-])`,
  "i",
)

function stripBom(text) {
  return typeof text === "string" ? text.replace(/^\uFEFF/, "") : ""
}

function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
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

export function isLegacyUniMemoryHookCommand(command) {
  return typeof command === "string" && LEGACY_HOOK_CMD_RE.test(command)
}

/**
 * 从 Claude Code 的 settings.json / settings.local.json 中精准摘除旧版 uni-memory.mjs Hook 条目，
 * 保留所有用户自定义 Hook 与其他设置。兼容 Windows PowerShell 写入的 UTF-8 BOM 及反斜杠路径。
 */
export function stripClaudeSettingsHook(raw) {
  const cleaned = stripBom(raw)
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return {
      changed: false,
      content: raw,
      isEmpty: false,
      parseError: isLegacyUniMemoryHookCommand(cleaned),
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { changed: false, content: raw, isEmpty: false, parseError: false }
  }
  if (!parsed.hooks || typeof parsed.hooks !== "object" || Array.isArray(parsed.hooks)) {
    return { changed: false, content: raw, isEmpty: false, parseError: false }
  }

  let changed = false
  for (const eventName of Object.keys(parsed.hooks)) {
    const list = parsed.hooks[eventName]
    if (!Array.isArray(list)) continue
    const nextList = []
    for (const rule of list) {
      if (rule && typeof rule === "object" && Array.isArray(rule.hooks)) {
        const kept = rule.hooks.filter(
          (h) => !(h && typeof h === "object" && isLegacyUniMemoryHookCommand(h.command)),
        )
        if (kept.length !== rule.hooks.length) changed = true
        if (kept.length > 0) nextList.push({ ...rule, hooks: kept })
      } else if (rule && typeof rule === "object" && isLegacyUniMemoryHookCommand(rule.command)) {
        changed = true
      } else {
        nextList.push(rule)
      }
    }
    if (nextList.length > 0) parsed.hooks[eventName] = nextList
    else delete parsed.hooks[eventName]
  }
  if (Object.keys(parsed.hooks).length === 0) delete parsed.hooks

  if (!changed) {
    return { changed: false, content: raw, isEmpty: false, parseError: false }
  }

  return {
    changed: true,
    content: `${JSON.stringify(parsed, null, 2)}\n`,
    isEmpty: Object.keys(parsed).length === 0,
    parseError: false,
  }
}

/**
 * 检测项目级或全局（~）遗留的旧版 v1 插件/Hook：
 * - project: .opencode/plugins/uni-memory.js, .claude/hooks/uni-memory.mjs,
 *            .claude/settings.json, .claude/settings.local.json, .pi/extensions/uni-memory.ts
 * - global:  ~/.claude/hooks/uni-memory.mjs, ~/.claude/settings.json, ~/.claude/settings.local.json
 */
export function detectLegacyHooks(baseDir, { scope = "project" } = {}) {
  const root = path.resolve(baseDir)
  const findings = []

  if (scope === "project") {
    const opencodePlugin = path.join(root, ".opencode", "plugins", `${SKILL_NAME}.js`)
    if (fs.existsSync(opencodePlugin)) {
      const content = stripBom(readTextIfExists(opencodePlugin) || "")
      if (content.includes(LEGACY_PLUGIN_HEAD)) {
        findings.push({ kind: "opencode-plugin", path: opencodePlugin })
      }
    }
  }

  const claudeHook = path.join(root, ".claude", "hooks", `${SKILL_NAME}.mjs`)
  if (fs.existsSync(claudeHook)) {
    const content = stripBom(readTextIfExists(claudeHook) || "")
    if (LEGACY_CLAUDE_HOOK_MARKERS.some((marker) => content.includes(marker))) {
      findings.push({ kind: "claude-hook", path: claudeHook })
    }
  }

  for (const name of CLAUDE_SETTINGS_FILES) {
    const settingsPath = path.join(root, ".claude", name)
    if (!fs.existsSync(settingsPath)) continue
    const raw = readTextIfExists(settingsPath) || ""
    const res = stripClaudeSettingsHook(raw)
    if (res.changed || res.parseError) {
      findings.push({
        kind: "claude-settings",
        path: settingsPath,
        parseError: res.parseError,
      })
    }
  }

  if (scope === "project") {
    const piExt = path.join(root, ".pi", "extensions", `${SKILL_NAME}.ts`)
    if (fs.existsSync(piExt)) {
      const content = stripBom(readTextIfExists(piExt) || "")
      if (content.includes(LEGACY_PLUGIN_HEAD)) {
        findings.push({ kind: "pi-extension", path: piExt })
      }
    }
  }

  return findings
}

export function isLegacyHookArtifactKind(kind) {
  return (
    kind === "opencode-plugin" ||
    kind === "claude-hook" ||
    kind === "claude-settings" ||
    kind === "pi-extension"
  )
}

/**
 * 为检测到的旧版插件/Hook 遗留项构造可预览（支持 dry-run）的清理 ops 与告警。
 */
export function buildLegacyHookCleanupOps(findings, { rootDir, scope = "project" } = {}) {
  const root = path.resolve(rootDir)
  const ops = []
  const warnings = []
  const parentStopAt = scope === "global" ? path.join(root, ".claude") : root

  const displayRel = (target) => {
    const rel = path.relative(root, target)
    return scope === "global" ? `~/${rel.replace(/\\/g, "/")}` : rel
  }

  for (const item of findings) {
    if (item.kind === "opencode-plugin" || item.kind === "claude-hook" || item.kind === "pi-extension") {
      ops.push({
        op: "-",
        target: item.path,
        label:
          scope === "global"
            ? `删除全局旧版 uni-memory Hook（${displayRel(item.path)}）`
            : `删除旧版 v1 插件/Hook（${displayRel(item.path)}）`,
        apply: () => {
          if (fs.existsSync(item.path)) fs.unlinkSync(item.path)
          removeEmptyParentIfSafe(path.dirname(item.path), parentStopAt)
        },
      })
    } else if (item.kind === "claude-settings") {
      const raw = readTextIfExists(item.path) || ""
      const res = stripClaudeSettingsHook(raw)
      if (res.parseError) {
        warnings.push(
          `跳过 ${displayRel(item.path)}：包含旧版 uni-memory Hook 引用但 JSON 解析失败，请手动检查并移除其中的 ${SKILL_NAME}.mjs 条目`,
        )
        continue
      }
      if (res.changed) {
        ops.push({
          op: "-",
          target: item.path,
          label: `从 ${displayRel(item.path)} 移除旧版 uni-memory Hook 条目`,
          apply: () => {
            if (res.isEmpty) {
              if (fs.existsSync(item.path)) fs.unlinkSync(item.path)
              if (scope === "project") {
                removeEmptyParentIfSafe(path.dirname(item.path), parentStopAt)
              }
            } else {
              fs.writeFileSync(item.path, res.content, "utf8")
            }
          },
        })
      }
    }
  }

  return { ops, warnings }
}

export function formatProjectLegacyHookWarnings(findings, rootDir) {
  const root = path.resolve(rootDir)
  const warnings = []
  const autoItems = findings.filter((item) => !item.parseError)
  const brokenItems = findings.filter((item) => item.parseError)

  if (autoItems.length > 0) {
    const relList = autoItems.map((item) => path.relative(root, item.path)).join("、")
    warnings.push(
      `检测到旧版 v1 插件/Hook 遗留（${relList}），在 v2/SQLite 模式下可能导致 Claude Code 出现 Stop hook 误报；请运行 \`uni-memory update\` 自动清理。`,
    )
  }
  for (const item of brokenItems) {
    const relPath = path.relative(root, item.path)
    warnings.push(
      `检测到旧版 v1 插件/Hook 引用但 JSON 解析失败（${relPath}），可能导致 Claude Code 出现 Stop hook 误报；请手动移除其中的 ${SKILL_NAME}.mjs 条目。`,
    )
  }
  return warnings
}
