import { spawnSync } from "node:child_process"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, it } from "node:test"

import {
  AGENTS,
  LEGACY_GLOBAL_SKILL_DIRS,
  LEGACY_PROJECT_SKILL_DIRS,
  REMOVED_AGENT_IDS,
  collectGlobalPromptTargets,
  detectHostAgent,
  detectHostAgents,
  detectProjectAgents,
  getAgent,
  resolveAgentSelection,
} from "../src/agents.mjs"
import {
  collectGlobalLegacySkillFindings,
  collectProjectLegacySkillFindings,
  createDirLink,
  doctorGlobal,
  doctorProject,
  inspectGlobalState,
  installGlobal,
  installProject,
  isRecognizedUniMemoryCopy,
  uninstallGlobal,
  uninstallProject,
  updateProject,
} from "../src/installer.mjs"
import { initProject, runInitCommand } from "../src/init.mjs"
import { stripClaudeSettingsHook } from "../src/legacy-hooks.mjs"
import { supportsSqlite } from "../src/storage-sqlite.mjs"
import { commandExistsInPath, resolveEnv } from "../src/paths.mjs"
import {
  getManagedBlockVersion,
  hasManagedBlock,
  isManagedSidecarFile,
  removeManagedBlock,
  renderSidecarFile,
  upsertManagedBlock,
} from "../src/prompt-block.mjs"

const temps = []

function makeTempDir(prefix = "um-inst-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop(), { recursive: true, force: true })
  }
})

/**
 * 构造一个“本机装了哪些 Agent”可控的 env：CLI 走 commandExists 白名单，应用走 home/Applications 下的假 .app 目录。
 */
function makeHostEnv(home, { clis = [], apps = [], platform } = {}) {
  const appsDir = path.join(home, "Applications")
  fs.mkdirSync(appsDir, { recursive: true })
  for (const app of apps) fs.mkdirSync(path.join(appsDir, app), { recursive: true })
  const cliSet = new Set(clis)
  return resolveEnv({
    homeDir: home,
    platform,
    applicationsDirs: [appsDir],
    commandExists: (cmd) => cliSet.has(cmd),
  })
}

describe("Group 3: agents 注册表与 prompt-block 标记块", () => {
  it("包含 13 款 Agent，仅 Claude Code 与 WorkBuddy 两版建单技能软链，遗留清单与已移除 Agent 清单齐备", () => {
    assert.equal(AGENTS.length, 13)

    const home = makeTempDir("um-home-")
    // 残留配置目录不能当作安装证据：qoder-cn / gemini 目录都在，但既无 CLI 也无应用
    fs.mkdirSync(path.join(home, ".qoder-cn"), { recursive: true })
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true })

    const env = makeHostEnv(home, { clis: ["pi", "mcode", "agy"], apps: ["Claude.app"] })
    const detected = detectHostAgents(env)
    assert.deepEqual(new Set(detected), new Set(["claude-code", "pi", "antigravity", "minimax-code"]))

    // 仅 Claude Code 与 WorkBuddy（国内版 / 国际版）需要私有目录软链（全局与项目级都是）
    assert.deepEqual(
      AGENTS.filter((a) => !a.universalGlobalSkill).map((a) => a.id),
      ["claude-code", "workbuddy", "workbuddy-ai"],
    )
    assert.deepEqual(
      AGENTS.filter((a) => a.projectSkillsDir).map((a) => a.id),
      ["claude-code", "workbuddy", "workbuddy-ai"],
    )
    assert.equal(AGENTS.find((a) => a.id === "minimax-code")?.globalPromptFile, ".minimax/AGENTS.md")

    // 遗留清单与注册表解耦，只覆盖已改为原生读取的 Agent，且不含现行布局
    assert.deepEqual(
      LEGACY_GLOBAL_SKILL_DIRS.map((item) => item.dir),
      [".config/opencode/skills", ".qoder-cn/skills", ".qoder/skills", ".trae-cn/skills", ".trae/skills"],
    )
    assert.deepEqual(
      LEGACY_PROJECT_SKILL_DIRS.map((item) => item.dir),
      [".opencode/skills", ".qoder/skills", ".trae/skills"],
    )
    assert.deepEqual(REMOVED_AGENT_IDS, ["omo", "gemini-cli", "cursor"])
    for (const item of [...LEGACY_GLOBAL_SKILL_DIRS, ...LEGACY_PROJECT_SKILL_DIRS]) {
      assert.notEqual(item.dir, ".claude/skills")
      assert.notEqual(item.dir, ".workbuddy/skills")
    }

    // antigravity 使用 ~/.gemini/AGENTS.md
    const promptTargets = collectGlobalPromptTargets(["antigravity", "codex"], env)
    assert.equal(promptTargets.size, 2)
    assert.deepEqual(promptTargets.get(path.join(home, ".gemini", "AGENTS.md")), ["antigravity"])

    // resolveAgentSelection 支持 auto / all / none / 列表、非法 ID 与已移除 ID 校验
    assert.deepEqual(resolveAgentSelection("auto", ["pi"]), ["pi"])
    assert.equal(resolveAgentSelection("all", []).length, 13)
    assert.deepEqual(resolveAgentSelection("none", ["pi"]), [])
    assert.deepEqual(resolveAgentSelection("claude-code,pi,claude-code", []), ["claude-code", "pi"])
    assert.throws(() => resolveAgentSelection("unknown-agent", []), /未知 Agent ID/)
    assert.throws(() => resolveAgentSelection("cursor", []), /已不再支持/)
    assert.throws(() => resolveAgentSelection("gemini-cli,omo", []), /已不再支持/)
    // 关键字 auto / all / none 大小写不敏感，Agent ID 仍严格区分大小写
    assert.equal(resolveAgentSelection("ALL", []).length, 13)
    assert.deepEqual(resolveAgentSelection("Auto", ["pi"]), ["pi"])
    assert.deepEqual(resolveAgentSelection("  None  ", ["pi"]), [])
    assert.equal(resolveAgentSelection("all", ["pi"], { allMeansDetected: true }).length, 1)
    // 卸载场景 all = 全部注册 Agent；安装场景 all 只取本机已安装的
    assert.deepEqual(resolveAgentSelection("all", ["pi"], { allMeansDetected: true }), ["pi"])

    // 项目级探测（cursor 已移除，.cursor 不再是任何 Agent 的项目标记）
    const proj = makeTempDir("um-proj-")
    fs.mkdirSync(path.join(proj, ".cursor"), { recursive: true })
    fs.writeFileSync(path.join(proj, "CLAUDE.md"), "# claude\n", "utf8")
    assert.deepEqual(new Set(detectProjectAgents(proj)), new Set(["claude-code"]))
  })

  it("commandExistsInPath 在 win32 下按 PATHEXT 探测可执行文件，resolveEnv 暴露多 shim 路径", () => {
    const dir = makeTempDir("um-pathext-")
    fs.writeFileSync(path.join(dir, "claude.cmd"), "@echo off\r\n", "utf8")
    fs.mkdirSync(path.join(dir, "codex.exe"), { recursive: true })

    assert.equal(commandExistsInPath("claude", { platform: "win32", pathEnv: dir }), true)
    assert.equal(commandExistsInPath("claude", { platform: "win32", pathEnv: `;"${dir}";` }), true)
    assert.equal(commandExistsInPath("claude.cmd", { platform: "win32", pathEnv: dir }), true)
    assert.equal(commandExistsInPath("codex", { platform: "win32", pathEnv: dir }), false)
    assert.equal(commandExistsInPath("claude", { platform: "darwin", pathEnv: dir }), false)

    const env = resolveEnv({ homeDir: dir })
    assert.deepEqual(env.cliBinPaths, [
      path.join(env.binDir, "uni-memory"),
      path.join(env.binDir, "uni-memory.cmd"),
    ])
  })

  it("upsertManagedBlock / removeManagedBlock 幂等、兼容 v1/v2 升级到 v3、保留块外用户内容", () => {
    const bodyV3 = "## Uni Memory\n\n支持 docs/memory/ 与 uni-memory status --check。"

    // 1. 首次写入空文件
    const first = upsertManagedBlock("", bodyV3)
    assert.equal(first.changed, true)
    assert.equal(hasManagedBlock(first.content), true)
    assert.equal(getManagedBlockVersion(first.content), 3)

    // 2. 二次幂等
    const second = upsertManagedBlock(first.content, bodyV3)
    assert.equal(second.changed, false)
    assert.equal(second.content, first.content)

    // 3. 保留块前后用户内容并把 v1 与 v2 原地升级为 v3
    for (const oldVer of [1, 2]) {
      const legacy = [
        "# My Rules",
        "",
        `<!-- uni-memory:begin v${oldVer} -->`,
        `旧版 v${oldVer} 内容`,
        "<!-- uni-memory:end -->",
        "",
        "## Other Notes",
        "keep me intact",
        "",
      ].join("\n")
      assert.equal(getManagedBlockVersion(legacy), oldVer)
      const upgraded = upsertManagedBlock(legacy, bodyV3)
      assert.equal(upgraded.changed, true)
      assert.equal(getManagedBlockVersion(upgraded.content), 3)
      assert.match(upgraded.content, /^# My Rules\n\n<!-- uni-memory:begin v3 -->/)
      assert.match(upgraded.content, /## Other Notes\nkeep me intact\n$/)

      // 升级后再次 upsert 完全幂等
      const idempotent = upsertManagedBlock(upgraded.content, bodyV3)
      assert.equal(idempotent.changed, false)
      assert.equal(idempotent.content, upgraded.content)
    }

    // 4. 卸载仅删除标记块，外围内容完好无损
    const upgradedForRemove = upsertManagedBlock(
      "# My Rules\n\n<!-- uni-memory:begin v2 -->\nold\n<!-- uni-memory:end -->\n\n## Other Notes\nkeep me intact\n",
      bodyV3,
    )
    const removed = removeManagedBlock(upgradedForRemove.content)
    assert.equal(removed.changed, true)
    assert.equal(removed.isEmpty, false)
    assert.equal(hasManagedBlock(removed.content), false)
    assert.equal(removed.content, "# My Rules\n\n## Other Notes\nkeep me intact\n")

    // 5. 仅含标记块的文件卸载后标记 isEmpty=true
    const removedOnly = removeManagedBlock(first.content)
    assert.equal(removedOnly.changed, true)
    assert.equal(removedOnly.isEmpty, true)
    assert.equal(removedOnly.content, "")

    // 6. 损坏的不完整标记拒绝修改
    assert.throws(() => upsertManagedBlock("<!-- uni-memory:begin v3 -->\nbroken", bodyV3), /不完整/)
    assert.throws(() => removeManagedBlock("<!-- uni-memory:begin v3 -->\nbroken"), /不完整/)

    // 7. 替换正文包含 $$ / $& / $1 时按字面写入，不被正则替换语法破坏
    const dollarBody = "示例：PID=$$ 引用=$& 参数=$1"
    const replaced = upsertManagedBlock(first.content, dollarBody)
    assert.equal(replaced.changed, true)
    assert.ok(replaced.content.includes(dollarBody))
  })

  it("旁挂规则文件识别 v1/v2 标记并保护无标记用户文件", () => {
    const rendered = renderSidecarFile("---\nalwaysApply: true\n---", "正文规则")
    assert.equal(isManagedSidecarFile(rendered), true)
    assert.equal(isManagedSidecarFile("<!-- uni-memory:file v1 -->\nold"), true)
    assert.equal(isManagedSidecarFile("# 用户自己的规则文件\n无标记"), false)
  })
})

describe("Group 4: 全局安装、刷新、体检与安全卸载（install -g / doctor -g / uninstall -g）", () => {
  it("全新全局安装：仅 Claude Code 与 WorkBuddy 建单技能软链，原生 Agent 不建链，保护已有用户技能且二次运行完全幂等", () => {
    const home = makeTempDir("um-g-home-")
    const env = resolveEnv({ homeDir: home })

    // 预置用户已有其他技能和已有 CLAUDE.md 内容
    const otherSkillDir = path.join(home, ".claude", "skills", "pua")
    fs.mkdirSync(otherSkillDir, { recursive: true })
    fs.writeFileSync(path.join(otherSkillDir, "SKILL.md"), "# pua\n", "utf8")
    fs.writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "# User Global Rules\n", "utf8")

    const agentIds = [
      "claude-code",
      "codex",
      "pi",
      "antigravity",
      "qoder-cn",
      "trae-cn",
      "workbuddy",
      "workbuddy-ai",
      "minimax-code",
    ]

    // dry-run 绝不落盘
    const dry = installGlobal({ env, agentIds, dryRun: true })
    assert.ok(dry.changedCount > 0)
    assert.equal(dry.applied, 0)
    assert.equal(fs.existsSync(env.canonicalGlobalSkillDir), false)

    // 正式安装
    const res = installGlobal({ env, agentIds })
    assert.ok(res.applied > 0)
    assert.equal(fs.existsSync(path.join(env.canonicalGlobalSkillDir, "SKILL.md")), true)
    assert.equal(fs.existsSync(path.join(env.canonicalGlobalSkillDir, "references", "writing-guide.md")), true)

    // 仅 Claude Code 与 WorkBuddy 两版建立单技能软链
    for (const rel of [
      ".claude/skills/uni-memory",
      ".workbuddy/skills/uni-memory",
      ".workbuddy-ai/skills/uni-memory",
    ]) {
      const p = path.join(home, rel)
      assert.equal(fs.lstatSync(p).isSymbolicLink(), true, `${rel} 应为软链`)
      assert.equal(fs.existsSync(path.join(p, "SKILL.md")), true)
    }

    // 原生读取公共目录的 Agent 不建立任何私有链
    for (const rel of [
      ".codex/skills/uni-memory",
      ".config/opencode/skills/uni-memory",
      ".gemini/config/skills/uni-memory",
      ".qoder-cn/skills/uni-memory",
      ".trae-cn/skills/uni-memory",
      ".minimax/skills/uni-memory",
    ]) {
      assert.equal(fs.existsSync(path.join(home, rel)), false, `${rel} 不应存在`)
    }

    // 其他用户技能完好无损
    assert.equal(fs.existsSync(path.join(otherSkillDir, "SKILL.md")), true)

    // 全局提示词包含门控且保留用户原有正文
    const claudeMd = fs.readFileSync(path.join(home, ".claude", "CLAUDE.md"), "utf8")
    assert.match(claudeMd, /^# User Global Rules/)
    assert.match(claudeMd, /<!-- uni-memory:begin v3 -->/)
    assert.match(claudeMd, /uni-memory status --check/)
    assert.match(claudeMd, /docs\/memory\//)

    // MiniMax Code 写入 ~/.minimax/AGENTS.md 托管块
    assert.equal(hasManagedBlock(fs.readFileSync(path.join(home, ".minimax", "AGENTS.md"), "utf8")), true)

    // TRAE CN 无全局纯文本规则文件，给出提示
    assert.ok(res.notes.some((n) => n.includes("TRAE CN")))

    // 二次运行完全幂等（0 改动）
    const again = installGlobal({ env, agentIds })
    assert.equal(again.changedCount, 0)
    assert.equal(again.applied, 0)

    // doctor -g 健康通过
    const doc = doctorGlobal(env)
    assert.equal(doc.ok, true, doc.problems.join("; "))
  })

  it("保护非托管同名目录（非 --force 跳过告警，--force 替换），doctor -g 报告冲突", () => {
    const home = makeTempDir("um-g-conflict-")
    const env = makeHostEnv(home, { clis: ["claude"] })

    // 在 ~/.claude/skills/uni-memory 放置一个用户自己的实体目录
    const foreignDir = path.join(home, ".claude", "skills", "uni-memory")
    fs.mkdirSync(foreignDir, { recursive: true })
    fs.writeFileSync(path.join(foreignDir, "custom.txt"), "user-owned", "utf8")

    const res = installGlobal({ env, agentIds: ["claude-code", "antigravity"] })
    assert.ok(res.warnings.some((w) => w.includes("非 uni-memory 托管")))
    assert.equal(fs.lstatSync(foreignDir).isSymbolicLink(), false)
    assert.equal(fs.readFileSync(path.join(foreignDir, "custom.txt"), "utf8"), "user-owned")

    // doctor -g 报告该冲突
    const docConflict = doctorGlobal(env)
    assert.equal(docConflict.ok, false)
    assert.ok(docConflict.problems.some((p) => p.includes("非托管目录占用")))

    // --force 可强制替换为软链
    installGlobal({ env, agentIds: ["claude-code"], force: true })
    assert.equal(fs.lstatSync(foreignDir).isSymbolicLink(), true)
  })

  it("遗留私有技能条目：软链与可识别副本自动清理，未识别目录保留并告警，dry-run 只预览且二次运行零改动", () => {
    const home = makeTempDir("um-g-legacy-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })

    // 1) 遗留托管软链（qoder-cn）
    const linkPath = path.join(home, ".qoder-cn", "skills", "uni-memory")
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(env.canonicalGlobalSkillDir, linkPath, "dir")

    // 2) 可识别副本（trae-cn）：仅 SKILL.md + references/，frontmatter name: uni-memory
    const copyDir = path.join(home, ".trae-cn", "skills", "uni-memory")
    fs.mkdirSync(path.join(copyDir, "references"), { recursive: true })
    fs.writeFileSync(path.join(copyDir, "SKILL.md"), "---\nname: uni-memory\ndescription: old\n---\n\n# old\n", "utf8")
    fs.writeFileSync(path.join(copyDir, "references", "writing-guide.md"), "# old\n", "utf8")

    // 3) 含多余文件的未识别目录（.qoder/skills）
    const foreignDir = path.join(home, ".qoder", "skills", "uni-memory")
    fs.mkdirSync(foreignDir, { recursive: true })
    fs.writeFileSync(path.join(foreignDir, "SKILL.md"), "---\nname: uni-memory\n---\n", "utf8")
    fs.writeFileSync(path.join(foreignDir, "custom.txt"), "user-owned", "utf8")

    // 4) frontmatter 不符的未识别目录（.trae/skills）
    const wrongNameDir = path.join(home, ".trae", "skills", "uni-memory")
    fs.mkdirSync(wrongNameDir, { recursive: true })
    fs.writeFileSync(path.join(wrongNameDir, "SKILL.md"), "---\nname: other-skill\n---\n", "utf8")

    assert.equal(isRecognizedUniMemoryCopy(copyDir), true)
    assert.equal(isRecognizedUniMemoryCopy(foreignDir), false)
    assert.equal(isRecognizedUniMemoryCopy(wrongNameDir), false)

    assert.deepEqual(
      new Map(collectGlobalLegacySkillFindings(env).map((f) => [f.dir, f.kind])),
      new Map([
        [".qoder-cn/skills", "managed-link"],
        [".trae-cn/skills", "recognized-copy"],
        [".qoder/skills", "unrecognized"],
        [".trae/skills", "unrecognized"],
      ]),
    )

    // doctor -g 只报告不落盘，并区分可自动清理与需人工处理
    const docBefore = doctorGlobal(env)
    assert.ok(docBefore.warnings.some((w) => w.includes("可自动清理") && w.includes(".qoder-cn")))
    assert.ok(docBefore.warnings.some((w) => w.includes("需人工处理") && w.includes(".qoder")))
    assert.equal(fs.existsSync(linkPath), true)
    assert.equal(fs.existsSync(copyDir), true)

    // dry-run 只预览不改盘
    const dry = installGlobal({ env, agentIds: ["claude-code"], dryRun: true })
    assert.ok(dry.ops.some((o) => o.op === "-" && o.target === linkPath))
    assert.ok(dry.ops.some((o) => o.op === "-" && o.target === copyDir))
    assert.equal(fs.existsSync(linkPath), true)
    assert.equal(fs.existsSync(copyDir), true)

    // 正式运行：软链与可识别副本被清理，未识别目录保留并告警
    const res = installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(fs.existsSync(linkPath), false)
    assert.equal(fs.existsSync(copyDir), false)
    assert.equal(fs.existsSync(foreignDir), true)
    assert.equal(fs.existsSync(wrongNameDir), true)
    assert.ok(res.warnings.some((w) => w.includes("未识别")))

    // 二次运行零改动（未识别目录只告警，不产生清理 op）
    const again = installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(again.changedCount, 0)
  })

  it("MiniMax Code 全局接入：原生读公共目录、不建 ~/.minimax/skills 软链、注入 ~/.minimax/AGENTS.md 且保留用户内容", () => {
    const home = makeTempDir("um-g-minimax-")
    fs.mkdirSync(path.join(home, ".minimax"), { recursive: true })
    fs.writeFileSync(path.join(home, ".minimax", "AGENTS.md"), "# User Minimax Rules\n", "utf8")
    const env = resolveEnv({ homeDir: home, commandExists: (cmd) => cmd === "mcode" })

    assert.ok(detectHostAgents(env).includes("minimax-code"))

    installGlobal({ env, agentIds: ["minimax-code"] })
    assert.equal(fs.existsSync(path.join(home, ".minimax", "skills", "uni-memory")), false)
    const prompt = fs.readFileSync(path.join(home, ".minimax", "AGENTS.md"), "utf8")
    assert.match(prompt, /^# User Minimax Rules/)
    assert.equal(hasManagedBlock(prompt), true)

    const agent = inspectGlobalState(env).agents.find((a) => a.id === "minimax-code")
    assert.equal(agent.universalGlobalSkill, true)
    assert.equal(agent.skillStatus, "universal")
    assert.equal(agent.installed, true)
  })

  it("WorkBuddy 国内版与国际版：各自私有目录建单技能软链，并注入各自 AGENTS.md 提示词块且保留用户内容", () => {
    const home = makeTempDir("um-g-workbuddy-")
    fs.mkdirSync(path.join(home, ".workbuddy"), { recursive: true })
    fs.mkdirSync(path.join(home, ".workbuddy-ai"), { recursive: true })
    fs.writeFileSync(path.join(home, ".workbuddy", "AGENTS.md"), "# User CN Rules\n", "utf8")
    fs.writeFileSync(path.join(home, ".workbuddy-ai", "AGENTS.md"), "# User Intl Rules\n", "utf8")
    const env = makeHostEnv(home, { apps: ["WorkBuddy.app", "WorkBuddy AI.app"] })

    const detected = detectHostAgents(env)
    assert.ok(detected.includes("workbuddy"))
    assert.ok(detected.includes("workbuddy-ai"))

    installGlobal({ env, agentIds: ["workbuddy", "workbuddy-ai"] })

    // 两个版本各自建软链，互不干扰
    for (const rel of [".workbuddy/skills/uni-memory", ".workbuddy-ai/skills/uni-memory"]) {
      const p = path.join(home, rel)
      assert.equal(fs.lstatSync(p).isSymbolicLink(), true, `${rel} 应为软链`)
      assert.equal(fs.existsSync(path.join(p, "SKILL.md")), true)
    }

    const cn = fs.readFileSync(path.join(home, ".workbuddy", "AGENTS.md"), "utf8")
    assert.match(cn, /^# User CN Rules/)
    assert.equal(hasManagedBlock(cn), true)

    const intl = fs.readFileSync(path.join(home, ".workbuddy-ai", "AGENTS.md"), "utf8")
    assert.match(intl, /^# User Intl Rules/)
    assert.equal(hasManagedBlock(intl), true)

    const doc = doctorGlobal(env)
    assert.equal(doc.ok, true, doc.problems.join("; "))
  })

  it("doctor -g 能检测断链与旧版 v1 提示词，uninstall -g 默认保留 CLI 且 --purge-cli 才删 CLI", () => {
    const home = makeTempDir("um-g-uninst-")
    const env = makeHostEnv(home, { clis: ["claude", "codex"] })

    // 模拟已安装的 CLI 本体与双 shim（uni-memory + uni-memory.cmd）
    fs.mkdirSync(env.cliHome, { recursive: true })
    fs.writeFileSync(path.join(env.cliHome, "marker.txt"), "cli", "utf8")
    fs.mkdirSync(env.binDir, { recursive: true })
    fs.symlinkSync(path.join(env.cliHome, "marker.txt"), env.cliBinPath)
    const cmdShimPath = path.join(env.binDir, "uni-memory.cmd")
    fs.writeFileSync(cmdShimPath, "@echo off\r\n", "utf8")

    installGlobal({ env, agentIds: ["claude-code", "codex"] })

    // 人工制造旧版 v1 提示词块与断链（移除真源 SKILL.md 使托管软链变为断链）
    fs.writeFileSync(
      path.join(home, ".codex", "AGENTS.md"),
      "# Keep\n\n<!-- uni-memory:begin v1 -->\nold\n<!-- uni-memory:end -->\n",
      "utf8",
    )
    const canonicalSkillFile = path.join(env.canonicalGlobalSkillDir, "SKILL.md")
    const skillBackup = fs.readFileSync(canonicalSkillFile, "utf8")
    fs.unlinkSync(canonicalSkillFile)
    const docOutdated = doctorGlobal(env)
    assert.equal(docOutdated.ok, false)
    assert.ok(docOutdated.problems.some((p) => p.includes("软链已断链")))
    assert.ok(docOutdated.problems.some((p) => p.includes("版本过旧（v1）")))
    fs.writeFileSync(canonicalSkillFile, skillBackup, "utf8")

    // 默认 uninstall -g：清理全部全局技能、软链、提示词，但保留 CLI 本体和用户原内容
    const uninst = uninstallGlobal({ env })
    assert.ok(uninst.applied > 0)
    assert.equal(fs.existsSync(env.canonicalGlobalSkillDir), false)
    assert.equal(fs.existsSync(path.join(home, ".claude", "skills", "uni-memory")), false)
    assert.equal(fs.readFileSync(path.join(home, ".codex", "AGENTS.md"), "utf8"), "# Keep\n")
    // CLI 完好保留（含 uni-memory.cmd）
    assert.equal(fs.lstatSync(env.cliBinPath).isSymbolicLink(), true)
    assert.equal(fs.existsSync(cmdShimPath), true)
    assert.equal(fs.existsSync(env.cliHome), true)

    // 显式 --purge-cli 连同全部受管 shim 一起删
    const purged = uninstallGlobal({ env, purgeCli: true })
    assert.ok(purged.applied > 0)
    assert.equal(fs.existsSync(env.cliBinPath), false)
    assert.equal(fs.existsSync(cmdShimPath), false)
    assert.equal(fs.existsSync(env.cliHome), false)
  })

  it("createDirLink 在 win32 EPERM 时回退为绝对路径 junction，且绝对目标链接在刷新时保持幂等", () => {
    const home = makeTempDir("um-junction-")
    const targetDir = path.join(home, ".agents", "skills", "uni-memory")
    const linkPath = path.join(home, ".claude", "skills", "uni-memory")
    fs.mkdirSync(targetDir, { recursive: true })

    // 1. win32 下 symlink("dir") 报 EPERM 时回退到绝对路径 junction
    const calls = []
    createDirLink(linkPath, targetDir, {
      platform: "win32",
      symlinkFn: (target, dest, type) => {
        calls.push({ target, dest, type })
        if (type === "dir") {
          const err = new Error("operation not permitted")
          err.code = "EPERM"
          throw err
        }
      },
    })
    assert.deepEqual(calls, [
      { target: path.relative(path.dirname(linkPath), targetDir), dest: linkPath, type: "dir" },
      { target: path.resolve(targetDir), dest: linkPath, type: "junction" },
    ])

    // 非 win32 下 EPERM 不应静默吞掉
    assert.throws(
      () =>
        createDirLink(linkPath, targetDir, {
          platform: "darwin",
          symlinkFn: () => {
            const err = new Error("operation not permitted")
            err.code = "EPERM"
            throw err
          },
        }),
      /operation not permitted/,
    )

    // 2. 用绝对路径软链模拟 NTFS junction，installGlobal 二次刷新与 doctorGlobal 必须保持幂等
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })
    fs.rmSync(linkPath, { recursive: true, force: true })
    fs.symlinkSync(path.resolve(env.canonicalGlobalSkillDir), linkPath, "dir")

    const refresh = installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(refresh.changedCount, 0)
    assert.equal(fs.readlinkSync(linkPath), path.resolve(env.canonicalGlobalSkillDir))
    assert.equal(doctorGlobal(env).ok, true)
  })

  it("inspectGlobalState 正确识别已接入与真源同步状态，未安装的 Agent 不算已接入", () => {
    const home = makeTempDir("um-g-state-")
    const env = makeHostEnv(home, { clis: ["claude", "pi"], apps: ["Trae CN.app", "Trae.app"] })

    installGlobal({ env, agentIds: ["claude-code"] })
    const st = inspectGlobalState(env)
    assert.equal(st.canonicalExists, true)
    assert.equal(st.canonicalInSync, true)
    // 原生且无全局提示词文件的 Agent（trae-cn / trae）：本机装了 + 真源在 = 已接入
    assert.deepEqual(st.installedAgentIds, ["claude-code", "trae-cn", "trae"])
    assert.equal(st.agents.find((a) => a.id === "pi")?.detected, true)
    // 有全局提示词文件但没有托管块的原生 Agent 不算已接入
    assert.equal(st.agents.find((a) => a.id === "pi")?.installed, false)
    // 本机没装的 Agent 即使真源存在、原生读公共目录，也不算已接入
    assert.equal(st.agents.find((a) => a.id === "qoder")?.detected, false)
    assert.equal(st.agents.find((a) => a.id === "qoder")?.installed, false)

    // update -g 的刷新集合（installedAgentIds）包含无提示词文件的原生 Agent
    const refreshed = installGlobal({ env, agentIds: st.installedAgentIds })
    assert.equal(refreshed.changedCount, 0)
    assert.ok(refreshed.notes.some((n) => n.includes("TRAE CN")))

    // 真源缺失时原生 Agent 一律未接入
    fs.rmSync(env.canonicalGlobalSkillDir, { recursive: true, force: true })
    const stNoCanonical = inspectGlobalState(env)
    assert.equal(stNoCanonical.canonicalExists, false)
    assert.equal(stNoCanonical.agents.find((a) => a.id === "trae-cn")?.installed, false)
    assert.equal(stNoCanonical.agents.find((a) => a.id === "trae")?.installed, false)
  })

  it("未安装的 Agent：doctor 只报残留不自动删，uninstall -g --agents 可手动清理", () => {
    const home = makeTempDir("um-g-uninstalled-")
    // 先在“装了”的状态下接入 Claude Code 与 Codex，再把两者的安装痕迹抹掉模拟卸载
    const env = makeHostEnv(home, { clis: ["claude", "codex"] })
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true })
    fs.writeFileSync(path.join(home, ".codex", "AGENTS.md"), "# Keep\n", "utf8")
    installGlobal({ env, agentIds: ["claude-code", "codex"] })
    const uninstalledEnv = makeHostEnv(home, { clis: [] })

    const st = inspectGlobalState(uninstalledEnv)
    assert.deepEqual(st.installedAgentIds, [])
    assert.equal(st.agents.find((a) => a.id === "claude-code")?.detected, false)

    const doc = doctorGlobal(uninstalledEnv)
    assert.equal(doc.ok, true, doc.problems.join("; "))
    assert.ok(doc.warnings.some((w) => w.includes("Claude Code") && w.includes("未安装") && w.includes("残留")))
    assert.ok(doc.warnings.some((w) => w.includes("Codex") && w.includes("未安装") && w.includes("残留")))
    // 只报警不落盘
    assert.equal(fs.lstatSync(path.join(home, ".claude", "skills", "uni-memory")).isSymbolicLink(), true)
    assert.equal(hasManagedBlock(fs.readFileSync(path.join(home, ".codex", "AGENTS.md"), "utf8")), true)

    // update -g 不会给已卸载的 Agent 刷新任何东西
    const refresh = installGlobal({ env: uninstalledEnv, agentIds: st.installedAgentIds })
    assert.equal(refresh.changedCount, 0)

    // 手动清理：显式点名即可删掉软链与提示词块
    uninstallGlobal({ env: uninstalledEnv, agentIds: ["claude-code", "codex"] })
    assert.equal(fs.existsSync(path.join(home, ".claude", "skills", "uni-memory")), false)
    assert.equal(fs.readFileSync(path.join(home, ".codex", "AGENTS.md"), "utf8"), "# Keep\n")
  })

  it("wiredAgentIds 只看资产是否就位：工具检测不到时 update -g 仍能升级过旧的提示词块", () => {
    const home = makeTempDir("um-g-wired-")
    const env = makeHostEnv(home, { clis: ["claude"] })
    installGlobal({ env, agentIds: ["claude-code"] })

    // 把块降级成旧版本，模拟升级前留下的残留
    const claudeMd = path.join(home, ".claude", "CLAUDE.md")
    fs.writeFileSync(
      claudeMd,
      fs.readFileSync(claudeMd, "utf8").replace("uni-memory:begin v3", "uni-memory:begin v2"),
      "utf8",
    )

    // 工具从 PATH 消失（IDE 内置、非常规路径、终端 PATH 没带上）
    const goneEnv = makeHostEnv(home, { clis: [] })
    const st = inspectGlobalState(goneEnv)
    const claude = st.agents.find((a) => a.id === "claude-code")
    assert.equal(claude.detected, false)
    assert.equal(claude.installed, false)
    // 资产还在，所以仍算“已就位”，必须留在刷新集合里
    assert.equal(claude.wired, true)
    assert.deepEqual(st.installedAgentIds, [])
    assert.ok(st.wiredAgentIds.includes("claude-code"))

    // doctor 把“块过旧”当问题报出来，而不是只建议删残留
    const doc = doctorGlobal(goneEnv)
    assert.equal(doc.ok, false)
    assert.ok(doc.problems.some((p) => p.includes("Claude Code") && p.includes("版本过旧")))

    // update -g（用 wiredAgentIds）必须把旧块升到当前版本
    const res = installGlobal({ env: goneEnv, agentIds: st.wiredAgentIds })
    assert.ok(res.changedCount > 0)
    const after = fs.readFileSync(claudeMd, "utf8")
    assert.equal(after.includes("uni-memory:begin v2"), false)
    assert.equal(after.includes("uni-memory:begin v3"), true)

    // 只保留安装痕迹、没有块过旧时，doctor 仍只报警不动盘
    const docClean = doctorGlobal(makeHostEnv(home, { clis: ["claude"] }))
    assert.equal(docClean.ok, true, docClean.problems.join("; "))
  })

  it("全局遗留清理删完会收掉空的 skills 目录，但保留 Agent 私有根目录", () => {
    const home = makeTempDir("um-g-prune-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })

    const linkPath = path.join(home, ".trae-cn", "skills", "uni-memory")
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(env.canonicalGlobalSkillDir, linkPath, "dir")

    installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(fs.existsSync(linkPath), false)
    assert.equal(fs.existsSync(path.join(home, ".trae-cn", "skills")), false)
    // 边界停在 Agent 私有根目录，不能把 ~/.trae-cn 本身也删了
    assert.equal(fs.existsSync(path.join(home, ".trae-cn")), true)
  })

  it("isRecognizedUniMemoryCopy 只认 SKILL.md + references 的纯文件清单，含软链或额外条目一律判否", () => {
    const dir = makeTempDir("um-copy-")
    fs.mkdirSync(path.join(dir, "references"), { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: uni-memory\n---\n", "utf8")
    fs.writeFileSync(path.join(dir, "references", "writing-guide.md"), "# r\n", "utf8")
    assert.equal(isRecognizedUniMemoryCopy(dir), true)

    // 软链（哪怕指向的是一份合法文件）不认：交给人工确认，避免顺着链接误删用户目录
    const link = path.join(dir, "references", "linked.md")
    fs.symlinkSync(path.join(dir, "references", "writing-guide.md"), link)
    assert.equal(isRecognizedUniMemoryCopy(dir), false)
    fs.unlinkSync(link)

    fs.writeFileSync(path.join(dir, "extra.txt"), "mine", "utf8")
    assert.equal(isRecognizedUniMemoryCopy(dir), false)
  })

  it("hostAppExists 在 win32 下认 .exe / .lnk / 安装目录内同名 exe，macOS 只认 .app", () => {
    const home = makeTempDir("um-app-detect-")
    const appsDir = path.join(home, "Programs")

    const macEnv = resolveEnv({ homeDir: home, platform: "darwin", applicationsDirs: [appsDir] })
    assert.equal(detectHostAgent(getAgent("trae-cn"), macEnv), false)
    fs.mkdirSync(path.join(appsDir, "Trae CN.app"), { recursive: true })
    assert.equal(detectHostAgent(getAgent("trae-cn"), macEnv), true)

    const winHome = makeTempDir("um-app-detect-win-")
    const winApps = path.join(winHome, "Programs")
    fs.mkdirSync(winApps, { recursive: true })
    const winEnv = resolveEnv({ homeDir: winHome, platform: "win32", applicationsDirs: [winApps] })
    assert.equal(detectHostAgent(getAgent("trae-cn"), winEnv), false)
    fs.writeFileSync(path.join(winApps, "Trae CN.lnk"), "shortcut", "utf8")
    assert.equal(detectHostAgent(getAgent("trae-cn"), winEnv), true)

    const winHome2 = makeTempDir("um-app-detect-win2-")
    const winApps2 = path.join(winHome2, "Programs")
    const winEnv2 = resolveEnv({ homeDir: winHome2, platform: "win32", applicationsDirs: [winApps2] })
    fs.mkdirSync(path.join(winApps2, "WorkBuddy AI"), { recursive: true })
    fs.writeFileSync(path.join(winApps2, "WorkBuddy AI", "WorkBuddy AI.exe"), "binary", "utf8")
    assert.equal(detectHostAgent(getAgent("workbuddy-ai"), winEnv2), true)
  })
})

describe("Group 5: 项目级 init、install 去重、旧版 v1 遗留清理与 doctor", () => {
  it("initProject 初始化 docs/memory/、支持 --install-git-hook 且未装全局 Skill 时给出提示", () => {
    const home = makeTempDir("um-p-home-")
    const env = resolveEnv({ homeDir: home })
    const proj = makeTempDir("um-p-init-")

    // 准备模拟 .git 目录和用户原有 pre-commit
    fs.mkdirSync(path.join(proj, ".git", "hooks"), { recursive: true })
    const hookPath = path.join(proj, ".git", "hooks", "pre-commit")
    fs.writeFileSync(hookPath, "#!/usr/bin/env bash\necho user-hook\n", { mode: 0o755 })

    const res = initProject({ projectRoot: proj, env, installGitHook: true })
    assert.equal(res.globalSkillInstalled, false)
    assert.ok(res.notes.some((n) => n.includes("uni-memory install -g")))
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory", "RULES.md")), true)
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory", "INDEX.md")), true)
    assert.match(fs.readFileSync(path.join(proj, "docs", "memory", "RULES.md"), "utf8"), /uni-memory new/)

    const hookText = fs.readFileSync(hookPath, "utf8")
    assert.match(hookText, /echo user-hook/)
    assert.match(hookText, /uni-memory check --staged/)

    // 二次运行 init 幂等（保留已有记忆与 config.json）
    fs.writeFileSync(path.join(proj, "docs", "memory", "config.json"), JSON.stringify({ writeMode: "draft" }), "utf8")
    const again = initProject({ projectRoot: proj, env, installGitHook: true })
    assert.equal(again.changedCount, 0)
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(proj, "docs", "memory", "config.json"), "utf8")).writeMode,
      "draft",
    )
  })

  it("init 支持 SQLite 存储选择、Node < 22.5 隐藏 SQLite 选项、自动写 .gitignore 与重复 init 保护", async () => {
    const home = makeTempDir("um-p-sqlite-home-")
    const env = resolveEnv({ homeDir: home })

    // 1. Node < 22.5 交互 init：绝不弹出单选，直接走 Markdown
    const projLowNode = makeTempDir("um-p-lownode-")
    let promptCalled = false
    await runInitCommand(["--target", projLowNode], {
      env,
      nodeVersion: "20.19.0",
      isTTY: true,
      selectStorage: async () => {
        promptCalled = true
        return "sqlite"
      },
    })
    assert.equal(promptCalled, false)
    assert.equal(fs.existsSync(path.join(projLowNode, "docs", "memory", "INDEX.md")), true)
    assert.equal(fs.existsSync(path.join(projLowNode, "docs", "memory", "memory.db")), false)

    // Node < 22.5 显式 --storage sqlite 明确报错
    assert.throws(
      () => initProject({ projectRoot: makeTempDir("um-p-low-err-"), env, storage: "sqlite", nodeVersion: "20.19.0" }),
      (err) => err.message.includes("22.5"),
    )

    if (!supportsSqlite()) return

    // 2. Node >= 22.5 交互 init：弹出单选，用户选 sqlite 后生成 config.json + memory.db + .gitignore
    const projInteractive = makeTempDir("um-p-tty-sqlite-")
    let offeredIds = []
    await runInitCommand(["--target", projInteractive], {
      env,
      nodeVersion: process.versions.node,
      isTTY: true,
      selectStorage: async ({ items }) => {
        offeredIds = items.map((i) => i.id)
        return "sqlite"
      },
    })
    assert.deepEqual(offeredIds, ["markdown", "sqlite"])
    const memDir = path.join(projInteractive, "docs", "memory")
    assert.equal(JSON.parse(fs.readFileSync(path.join(memDir, "config.json"), "utf8")).storage, "sqlite")
    assert.equal(fs.existsSync(path.join(memDir, "memory.db")), true)
    assert.equal(fs.existsSync(path.join(memDir, "INDEX.md")), false)
    assert.match(fs.readFileSync(path.join(memDir, ".gitignore"), "utf8"), /memory\.db\*/)

    // 3. 已有 SQLite 项目再次 init：不弹窗、不切换模式、给出切换提示
    let reprompted = false
    await runInitCommand(["--target", projInteractive], {
      env,
      nodeVersion: process.versions.node,
      isTTY: true,
      selectStorage: async () => {
        reprompted = true
        return "markdown"
      },
    })
    assert.equal(reprompted, false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(memDir, "config.json"), "utf8")).storage, "sqlite")

    const switchWarn = initProject({ projectRoot: projInteractive, env, storage: "markdown" })
    assert.equal(switchWarn.storage, "sqlite")
    assert.ok(switchWarn.warnings.some((w) => w.includes("migrate")))

    // 4. --track-db 不生成 .gitignore
    const projTrack = makeTempDir("um-p-trackdb-")
    initProject({ projectRoot: projTrack, env, storage: "sqlite", trackDb: true })
    assert.equal(fs.existsSync(path.join(projTrack, "docs", "memory", "memory.db")), true)
    assert.equal(fs.existsSync(path.join(projTrack, "docs", "memory", ".gitignore")), false)
  })

  it("全局 Skill 存在时项目级 install 自动跳过本地技能；--with-skill 可强制安装；保护无标记旁挂规则", () => {
    const home = makeTempDir("um-p-home2-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })

    const proj = makeTempDir("um-p-inst-")
    // 预置一个用户自写、无标记的 TRAE 规则文件
    fs.mkdirSync(path.join(proj, ".trae", "rules"), { recursive: true })
    const userTraeRule = path.join(proj, ".trae", "rules", "uni-memory.md")
    fs.writeFileSync(userTraeRule, "# User Custom Trae Rule\n", "utf8")

    const res = installProject({
      projectRoot: proj,
      env,
      agentIds: ["claude-code", "trae-cn"],
    })
    assert.equal(res.skippedLocalSkill, true)
    assert.equal(fs.existsSync(path.join(proj, ".agents", "skills", "uni-memory")), false)
    assert.equal(hasManagedBlock(fs.readFileSync(path.join(proj, "AGENTS.md"), "utf8")), true)
    assert.equal(hasManagedBlock(fs.readFileSync(path.join(proj, "CLAUDE.md"), "utf8")), true)
    // 无标记的用户规则必须原样保留
    assert.equal(fs.readFileSync(userTraeRule, "utf8"), "# User Custom Trae Rule\n")
    assert.ok(res.warnings.some((w) => w.includes("无 uni-memory 标记")))
    // 已移除的 Cursor 不再生成任何项目旁挂规则
    assert.equal(fs.existsSync(path.join(proj, ".cursor", "rules", "uni-memory.mdc")), false)

    // 显式 --with-skill 落盘本地单技能软链（仅 Claude Code 与 WorkBuddy 两版）
    const withLocal = installProject({
      projectRoot: proj,
      env,
      agentIds: ["claude-code", "workbuddy", "workbuddy-ai", "opencode", "trae-cn", "qoder-cn", "minimax-code"],
      withSkill: true,
    })
    assert.equal(withLocal.skippedLocalSkill, false)
    assert.equal(fs.existsSync(path.join(proj, ".agents", "skills", "uni-memory", "SKILL.md")), true)
    assert.equal(fs.lstatSync(path.join(proj, ".claude", "skills", "uni-memory")).isSymbolicLink(), true)
    assert.equal(fs.lstatSync(path.join(proj, ".workbuddy", "skills", "uni-memory")).isSymbolicLink(), true)
    assert.equal(fs.lstatSync(path.join(proj, ".workbuddy-ai", "skills", "uni-memory")).isSymbolicLink(), true)
    // 原生读取 .agents/skills 的 Agent 不建项目私有技能条目
    for (const rel of [
      ".opencode/skills/uni-memory",
      ".trae/skills/uni-memory",
      ".qoder/skills/uni-memory",
      ".minimax/skills/uni-memory",
    ]) {
      assert.equal(fs.existsSync(path.join(proj, rel)), false, `${rel} 不应存在`)
    }
  })

  it("项目级遗留私有技能条目：软链与可识别副本自动清理，未识别目录保留并告警，doctor 只报告、dry-run 不改盘", () => {
    const home = makeTempDir("um-p-legacy-skill-home-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })
    const proj = makeTempDir("um-p-legacy-skill-")

    const localCanonical = path.join(proj, ".agents", "skills", "uni-memory")
    fs.mkdirSync(path.join(localCanonical, "references"), { recursive: true })
    fs.writeFileSync(path.join(localCanonical, "SKILL.md"), "---\nname: uni-memory\n---\n", "utf8")

    // 1) 遗留托管软链（.trae/skills）
    const linkPath = path.join(proj, ".trae", "skills", "uni-memory")
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(localCanonical, linkPath, "dir")

    // 2) 可识别副本（.qoder/skills）
    const copyDir = path.join(proj, ".qoder", "skills", "uni-memory")
    fs.mkdirSync(path.join(copyDir, "references"), { recursive: true })
    fs.writeFileSync(path.join(copyDir, "SKILL.md"), "---\nname: uni-memory\n---\n", "utf8")
    fs.writeFileSync(path.join(copyDir, "references", "writing-guide.md"), "# old\n", "utf8")

    // 3) 未识别目录（.opencode/skills）
    const foreignDir = path.join(proj, ".opencode", "skills", "uni-memory")
    fs.mkdirSync(foreignDir, { recursive: true })
    fs.writeFileSync(path.join(foreignDir, "SKILL.md"), "---\nname: uni-memory\n---\n", "utf8")
    fs.writeFileSync(path.join(foreignDir, "custom.txt"), "user-owned", "utf8")

    assert.deepEqual(
      new Map(collectProjectLegacySkillFindings(proj).map((f) => [f.dir, f.kind])),
      new Map([
        [".trae/skills", "managed-link"],
        [".qoder/skills", "recognized-copy"],
        [".opencode/skills", "unrecognized"],
      ]),
    )

    // doctor 只报告不落盘
    const doc = doctorProject(proj, env)
    assert.ok(doc.warnings.some((w) => w.includes("可自动清理") && w.includes(".trae")))
    assert.ok(doc.warnings.some((w) => w.includes("需人工处理") && w.includes(".opencode")))
    assert.equal(fs.existsSync(linkPath), true)

    // dry-run 只预览不改盘
    const dry = updateProject({ projectRoot: proj, env, dryRun: true })
    assert.ok(dry.ops.some((o) => o.op === "-" && o.target === linkPath))
    assert.equal(fs.existsSync(linkPath), true)

    // 正式清理：软链与可识别副本删除，未识别目录保留并告警
    const res = updateProject({ projectRoot: proj, env })
    assert.equal(fs.existsSync(linkPath), false)
    assert.equal(fs.existsSync(copyDir), false)
    assert.equal(fs.existsSync(foreignDir), true)
    assert.ok(res.warnings.some((w) => w.includes("未识别")))
  })

  it("doctor 对遗留私有技能目录只报一次，不再附带“建议 uninstall 清理”的错误指引", () => {
    const home = makeTempDir("um-p-dedupe-home-")
    const env = makeHostEnv(home, { clis: ["claude"] })
    installGlobal({ env, agentIds: ["claude-code"] })
    const proj = makeTempDir("um-p-dedupe-")

    // 遗留目录里的未识别条目：uninstall 不会删它，所以不能建议用户跑 uninstall
    const foreignDir = path.join(proj, ".opencode", "skills", "uni-memory")
    fs.mkdirSync(foreignDir, { recursive: true })
    fs.writeFileSync(path.join(foreignDir, "SKILL.md"), "---\nname: uni-memory\n---\n", "utf8")
    fs.writeFileSync(path.join(foreignDir, "keep.txt"), "user-owned", "utf8")

    const doc = doctorProject(proj, env)
    const hits = doc.warnings.filter((w) => w.includes(".opencode/skills/uni-memory"))
    assert.equal(hits.length, 1, `同一路径应只报一次，实际：${doc.warnings.join(" | ")}`)
    assert.ok(hits[0].includes("需人工处理"))
    assert.equal(
      doc.warnings.some((w) => w.includes("与全局 Skill 重复") && w.includes(".opencode")),
      false,
      "遗留目录不应再走“本地 Skill 重复”的旧提示",
    )
  })

  it("项目级 uninstall 兼容清理旧版 v1 插件/Hook/规则，保护 docs/memory/、其他技能与用户 Claude Hook", () => {
    const home = makeTempDir("um-p-home3-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })

    const proj = makeTempDir("um-p-legacy-")
    // 1. 构造旧版 v1 项目记忆数据
    fs.mkdirSync(path.join(proj, "docs", "memory"), { recursive: true })
    const memEntry = path.join(proj, "docs", "memory", "2026-01-01-keep.md")
    fs.writeFileSync(memEntry, "---\nid: \"2026-01-01-keep\"\n---\n# Keep\n", "utf8")

    // 2. 构造 v1 AGENTS.md / 旁挂规则
    fs.writeFileSync(
      path.join(proj, "AGENTS.md"),
      "# Project\n\n<!-- uni-memory:begin v1 -->\nold\n<!-- uni-memory:end -->\n",
      "utf8",
    )
    fs.mkdirSync(path.join(proj, ".cursor", "rules"), { recursive: true })
    fs.writeFileSync(
      path.join(proj, ".cursor", "rules", "uni-memory.mdc"),
      "---\nalwaysApply: true\n---\n\n<!-- uni-memory:file v1 -->\nold\n",
      "utf8",
    )

    // 3. 构造 v1 三个插件/Hook + 含用户自定义 Hook 的 .claude/settings.json
    fs.mkdirSync(path.join(proj, ".opencode", "plugins"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".opencode", "plugins", "uni-memory.js"), "// uni-memory: plugin\n", "utf8")
    fs.mkdirSync(path.join(proj, ".claude", "hooks"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs"), "#!/usr/bin/env node\n// uni-memory: hook\n", "utf8")
    fs.writeFileSync(
      path.join(proj, ".claude", "settings.json"),
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/uni-memory.mjs"' },
                  { type: "command", command: "echo user-stop-hook" },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    )
    fs.mkdirSync(path.join(proj, ".pi", "extensions"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".pi", "extensions", "uni-memory.ts"), "// uni-memory: pi\n", "utf8")

    // 4. 构造 v1 技能目录 + 其他用户技能 + 整目录软链 .claude/skills -> ../.agents/skills
    fs.mkdirSync(path.join(proj, ".agents", "skills", "uni-memory"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".agents", "skills", "uni-memory", "SKILL.md"), "# old\n", "utf8")
    fs.mkdirSync(path.join(proj, ".agents", "skills", "other-skill"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".agents", "skills", "other-skill", "SKILL.md"), "# other\n", "utf8")
    fs.symlinkSync("../.agents/skills", path.join(proj, ".claude", "skills"), "dir")

    // doctor 先检测到旧版冲突告警
    const docBefore = doctorProject(proj, env)
    assert.ok(docBefore.warnings.some((w) => w.includes("旧版 v1 插件/Hook")))
    assert.ok(docBefore.warnings.some((w) => w.includes("与全局 Skill 重复")))

    // 执行项目级卸载
    const res = uninstallProject({ projectRoot: proj })
    assert.ok(res.applied > 0)

    // 旧插件、旧 uni-memory 技能全清理
    assert.equal(fs.existsSync(path.join(proj, ".opencode", "plugins", "uni-memory.js")), false)
    assert.equal(fs.existsSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs")), false)
    assert.equal(fs.existsSync(path.join(proj, ".pi", "extensions", "uni-memory.ts")), false)
    assert.equal(fs.existsSync(path.join(proj, ".agents", "skills", "uni-memory")), false)
    assert.equal(fs.readFileSync(path.join(proj, "AGENTS.md"), "utf8"), "# Project\n")
    // 已移除的 Cursor 不做任何清理，其旁挂规则原样保留
    assert.equal(fs.existsSync(path.join(proj, ".cursor", "rules", "uni-memory.mdc")), true)

    // 用户自己的 Claude hook、其他技能、整目录软链和 docs/memory/ 全部完好无损
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(proj, ".claude", "settings.json"), "utf8"))
    assert.equal(settingsAfter.hooks.Stop[0].hooks.length, 1)
    assert.equal(settingsAfter.hooks.Stop[0].hooks[0].command, "echo user-stop-hook")
    assert.equal(fs.existsSync(path.join(proj, ".agents", "skills", "other-skill", "SKILL.md")), true)
    assert.equal(fs.lstatSync(path.join(proj, ".claude", "skills")).isSymbolicLink(), true)
    assert.equal(fs.existsSync(memEntry), true)

    // 显式 --purge-data 才会删除 docs/memory/
    uninstallProject({ projectRoot: proj, purgeData: true })
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory")), false)
  })

  it("项目级 update 仅刷新已托管的 RULES.md 与已有规则块，不为纯 init 项目凭空创建 AGENTS.md", () => {
    const home = makeTempDir("um-p-upd-home-")
    const env = resolveEnv({ homeDir: home })
    const proj = makeTempDir("um-p-upd-")

    initProject({ projectRoot: proj, env })
    const rulesPath = path.join(proj, "docs", "memory", "RULES.md")
    fs.writeFileSync(rulesPath, "# 旧版规则\n\n> 本文件由 uni-memory v1.0.0 生成\n", "utf8")

    const res = updateProject({ projectRoot: proj, env })
    assert.ok(res.applied > 0)
    assert.equal(fs.existsSync(path.join(proj, "AGENTS.md")), false)
    assert.match(fs.readFileSync(rulesPath, "utf8"), /uni-memory new/)
  })

  it("旧版整目录软链下 --with-skill --force 绝不删真源造自环；worktree(.git 文件) 正常装卸 hook；非托管软链受保护", () => {
    const home = makeTempDir("um-p-reg-home-")
    const env = resolveEnv({ homeDir: home })
    const proj = makeTempDir("um-p-reg-")

    // 1. 旧版整目录软链 .claude/skills -> ../.agents/skills
    fs.mkdirSync(path.join(proj, ".agents", "skills"), { recursive: true })
    fs.mkdirSync(path.join(proj, ".claude"), { recursive: true })
    fs.symlinkSync("../.agents/skills", path.join(proj, ".claude", "skills"), "dir")

    installProject({
      projectRoot: proj,
      env,
      agentIds: ["claude-code"],
      withSkill: true,
      force: true,
    })
    const localSkill = path.join(proj, ".agents", "skills", "uni-memory")
    assert.equal(fs.lstatSync(localSkill).isDirectory(), true, "真源必须保持为真实目录而非自环软链")
    assert.equal(fs.existsSync(path.join(localSkill, "SKILL.md")), true)

    // 2. git worktree 模拟（.git 是指向外部 gitdir 的普通文件）
    const fakeGitDir = makeTempDir("um-fake-gitdir-")
    fs.writeFileSync(path.join(proj, ".git"), `gitdir: ${fakeGitDir}\n`, "utf8")
    const initRes = initProject({ projectRoot: proj, env, installGitHook: true })
    assert.equal(initRes.warnings.length, 0)
    const hookFile = path.join(fakeGitDir, "hooks", "pre-commit")
    assert.equal(fs.existsSync(hookFile), true)
    assert.match(fs.readFileSync(hookFile, "utf8"), /uni-memory check --staged/)

    // 3. 用户自定义的非托管 .opencode/skills/uni-memory 软链在 uninstall 时受保护
    const customTarget = makeTempDir("um-custom-skill-")
    fs.mkdirSync(path.join(proj, ".opencode", "skills"), { recursive: true })
    const customLink = path.join(proj, ".opencode", "skills", "uni-memory")
    fs.symlinkSync(customTarget, customLink, "dir")

    const uninst = uninstallProject({ projectRoot: proj })
    assert.equal(fs.existsSync(hookFile), false, "worktree hook 应随卸载清理")
    assert.equal(fs.lstatSync(customLink).isSymbolicLink(), true, "外部软链不得误删")
    assert.ok(uninst.warnings.some((w) => w.includes("软链未指向")))
  })

  it("doctorProject 汇报存储后端，并在低版本 Node 运行于 SQLite 项目时报错", { skip: !supportsSqlite() }, () => {
    const home = makeTempDir("um-doc-sqlite-home-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["pi"] })

    const proj = makeTempDir("um-doc-sqlite-proj-")
    initProject({ projectRoot: proj, env, storage: "sqlite" })

    const okReport = doctorProject(proj, env)
    assert.equal(okReport.ok, true)
    assert.equal(okReport.storage, "sqlite")
    assert.ok(okReport.notes.some((n) => n.includes("存储后端：sqlite")))
    assert.equal(okReport.stats.storage, "sqlite")

    const badNodeReport = doctorProject(proj, env, { nodeVersion: "20.19.0" })
    assert.equal(badNodeReport.ok, false)
    assert.equal(badNodeReport.storage, "sqlite")
    assert.ok(badNodeReport.problems.some((p) => p.includes("22.5")))
  })

  it("uninstallGlobal --purge-cli 与 doctorGlobal 按安装形式输出对应提示并检测 PATH 重复入口", () => {
    const tmp = makeTempDir("um-install-mode-")
    const home = path.join(tmp, "home")
    const npmPkgDir = path.join(tmp, "npm", "lib", "node_modules", "uni-memory")
    fs.mkdirSync(path.join(npmPkgDir, "bin"), { recursive: true })
    const npmEntry = path.join(npmPkgDir, "bin", "uni-memory.mjs")
    fs.writeFileSync(npmEntry, "#!/usr/bin/env node\n", "utf8")

    const binA = path.join(tmp, "binA", "uni-memory")
    const binB = path.join(tmp, "binB", "uni-memory")
    fs.mkdirSync(path.dirname(binA), { recursive: true })
    fs.mkdirSync(path.dirname(binB), { recursive: true })
    fs.writeFileSync(binA, "#!/usr/bin/env node\n", "utf8")
    fs.writeFileSync(binB, "#!/usr/bin/env node\n", "utf8")

    const env = resolveEnv({
      homeDir: home,
      findCommands: () => [binA, binB],
    })
    installGlobal({ env, agentIds: ["claude-code"] })

    const doc = doctorGlobal(env, { repoDir: npmPkgDir, entryScript: npmEntry })
    assert.equal(doc.installMode.mode, "npm-global")
    assert.ok(doc.notes.some((n) => n.includes("npm 全局包安装")))
    assert.ok(doc.warnings.some((w) => w.includes("多个不同的 uni-memory 入口")))

    const uninst = uninstallGlobal({ env, purgeCli: true, repoDir: npmPkgDir, entryScript: npmEntry })
    assert.equal(uninst.installMode.mode, "npm-global")
    assert.ok(uninst.notes.some((n) => n.includes("npm uninstall -g uni-memory")))
    assert.equal(fs.existsSync(npmPkgDir), true, "npm 包目录不应被擅自删除")

    // Windows 同目录下 uni-memory + uni-memory.cmd 双 shim 不得误报重复入口
    const winBinDir = path.join(tmp, "win-bin")
    fs.mkdirSync(winBinDir, { recursive: true })
    const winSh = path.join(winBinDir, "uni-memory")
    const winCmd = path.join(winBinDir, "uni-memory.cmd")
    fs.writeFileSync(winSh, "#!/bin/sh\n", "utf8")
    fs.writeFileSync(winCmd, "@echo off\r\n", "utf8")
    const winEnv = resolveEnv({ homeDir: home, findCommands: () => [winSh, winCmd] })
    const winDoc = doctorGlobal(winEnv, { repoDir: npmPkgDir, entryScript: npmEntry, platform: "win32" })
    assert.equal(winDoc.warnings.length, 0)

    // local-link dry-run 时不输出完成时态文案
    const devRepo = path.join(tmp, "dev-repo")
    fs.mkdirSync(path.join(devRepo, "bin"), { recursive: true })
    fs.mkdirSync(path.join(devRepo, ".git"), { recursive: true })
    const devEntry = path.join(devRepo, "bin", "uni-memory.mjs")
    fs.writeFileSync(devEntry, "#!/usr/bin/env node\n", "utf8")
    fs.mkdirSync(winEnv.binDir, { recursive: true })
    fs.symlinkSync(devEntry, winEnv.cliBinPath)
    const dryUninst = uninstallGlobal({ env: winEnv, purgeCli: true, dryRun: true, repoDir: devRepo })
    assert.equal(dryUninst.installMode.mode, "local-link")
    assert.ok(dryUninst.notes.some((n) => n.includes("将清理受管 CLI 入口")))
  })

  it("doctorGlobal 与 doctorProject 能检测同版本（v3）提示词块和旁挂规则的内容漂移，以及 v2 -> v3 原地升级", () => {
    const home = makeTempDir("um-drift-home-")
    const proj = makeTempDir("um-drift-proj-")
    const env = makeHostEnv(home, { clis: ["claude"] })

    // 0. 旧版 v2 提示词块被 doctorGlobal 检出，并被 installGlobal 原地升级为 v3 且保留用户内容
    installGlobal({ env, agentIds: ["claude-code"] })
    const claudeGlobalPrompt = path.join(home, ".claude", "CLAUDE.md")
    fs.writeFileSync(
      claudeGlobalPrompt,
      "# Keep\n\n<!-- uni-memory:begin v2 -->\n旧版 v2 提示词内容\n<!-- uni-memory:end -->\n",
      "utf8",
    )
    const docV2 = doctorGlobal(env)
    assert.equal(docV2.ok, false)
    assert.ok(docV2.problems.some((p) => p.includes("v2")))
    installGlobal({ env, agentIds: ["claude-code"] })
    const upgradedClaude = fs.readFileSync(claudeGlobalPrompt, "utf8")
    assert.match(upgradedClaude, /^# Keep\n\n<!-- uni-memory:begin v3 -->/)
    assert.match(upgradedClaude, /uni-memory status --check/)
    assert.equal(doctorGlobal(env).ok, true)

    // 1. 全局提示词改为同版本 v3 但内容过旧
    fs.writeFileSync(
      claudeGlobalPrompt,
      "# Keep\n\n<!-- uni-memory:begin v3 -->\n旧版 v3 提示词内容\n<!-- uni-memory:end -->\n",
      "utf8",
    )
    const docGlobalStale = doctorGlobal(env)
    assert.equal(docGlobalStale.ok, false)
    assert.ok(docGlobalStale.problems.some((p) => p.includes("内容已过旧")))

    installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(doctorGlobal(env).ok, true)

    // 2. 项目级 AGENTS.md 与 TRAE 旁挂规则均为同版本 v3 但内容过旧
    initProject({ projectRoot: proj, env })
    installProject({ projectRoot: proj, env, agentIds: ["trae-cn", "codex"] })
    fs.writeFileSync(
      path.join(proj, "AGENTS.md"),
      "<!-- uni-memory:begin v3 -->\n旧版项目规则\n<!-- uni-memory:end -->\n",
      "utf8",
    )
    fs.writeFileSync(
      path.join(proj, ".trae", "rules", "uni-memory.md"),
      "---\nalwaysApply: true\ndescription: test\n---\n\n<!-- uni-memory:file v3 -->\n\n旧版旁挂规则\n",
      "utf8",
    )
    const docProjStale = doctorProject(proj, env)
    assert.ok(docProjStale.warnings.some((w) => w.includes("AGENTS.md 规则块已过旧")))
    assert.ok(docProjStale.warnings.some((w) => w.includes("项目旁挂规则内容已过旧")))

    updateProject({ projectRoot: proj, env })
    const docProjFresh = doctorProject(proj, env)
    assert.equal(docProjFresh.warnings.some((w) => w.includes("已过旧")), false)
  })

  it("项目级 update 与 install 自动清理旧版 v1 Claude Stop hook（兼容 Windows BOM/反斜杠与 settings.local.json），保护用户 Hook", () => {
    const home = makeTempDir("um-hook-clean-home-")
    const proj = makeTempDir("um-hook-clean-proj-")
    const env = resolveEnv({ homeDir: home })
    installGlobal({ env, agentIds: ["claude-code"] })
    initProject({ projectRoot: proj, env })

    // 构造旧版 Claude hook（仅含中文兜底检查文案）、带 UTF-8 BOM + Windows 反斜杠路径的 settings.json、settings.local.json 以及其他 v1 插件
    fs.mkdirSync(path.join(proj, ".claude", "hooks"), { recursive: true })
    fs.writeFileSync(
      path.join(proj, ".claude", "hooks", "uni-memory.mjs"),
      "\uFEFF#!/usr/bin/env node\nconsole.error('[uni-memory 兜底检查] 本轮修改了项目代码')\n",
      "utf8",
    )
    fs.writeFileSync(
      path.join(proj, ".claude", "settings.json"),
      `\uFEFF${JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: "command", command: 'node "%CLAUDE_PROJECT_DIR%\\.claude\\hooks\\uni-memory.mjs"' },
                  { type: "command", command: "node .claude/hooks/my-uni-memory.mjs" },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}`,
      "utf8",
    )
    fs.writeFileSync(
      path.join(proj, ".claude", "settings.local.json"),
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/uni-memory.mjs"' }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    )
    fs.mkdirSync(path.join(proj, ".opencode", "plugins"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".opencode", "plugins", "uni-memory.js"), "\uFEFF// uni-memory: plugin\n", "utf8")

    // initProject 重复执行时应给出旧版 Hook 告警；doctorProject 建议运行 uni-memory update
    const initWarn = initProject({ projectRoot: proj, env })
    assert.ok(initWarn.warnings.some((w) => w.includes("Stop hook")))
    const docBefore = doctorProject(proj, env)
    assert.ok(docBefore.warnings.some((w) => w.includes("uni-memory update")))

    // dry-run 仅预览不落盘
    const dryRes = updateProject({ projectRoot: proj, env, dryRun: true })
    assert.ok(dryRes.ops.some((o) => o.op === "-" && o.target.endsWith("uni-memory.mjs")))
    assert.equal(fs.existsSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs")), true)

    // 正式运行 updateProject：自动清理旧版插件/Hook，不输出自相矛盾的 init 遗留告警，且保留用户同名后缀 Hook
    const updRes = updateProject({ projectRoot: proj, env })
    assert.equal(updRes.warnings.some((w) => w.includes("请运行 `uni-memory update`")), false)
    assert.equal(fs.existsSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs")), false)
    assert.equal(fs.existsSync(path.join(proj, ".claude", "settings.local.json")), false)
    assert.equal(fs.existsSync(path.join(proj, ".opencode", "plugins", "uni-memory.js")), false)
    const keptSettings = JSON.parse(fs.readFileSync(path.join(proj, ".claude", "settings.json"), "utf8"))
    assert.equal(keptSettings.hooks.Stop[0].hooks.length, 1)
    assert.equal(keptSettings.hooks.Stop[0].hooks[0].command, "node .claude/hooks/my-uni-memory.mjs")
    assert.equal(doctorProject(proj, env).warnings.some((w) => w.includes("旧版 v1 插件/Hook")), false)

    // 再次放入旧版 hook，验证 installProject 也能自动清理
    fs.mkdirSync(path.join(proj, ".claude", "hooks"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs"), "// uni-memory: hook\n", "utf8")
    installProject({ projectRoot: proj, env, agentIds: ["claude-code"] })
    assert.equal(fs.existsSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs")), false)
  })

  it("全局 ~/.claude/ 遗留旧版 Hook 可被 doctorGlobal/doctorProject 检出并被 installGlobal(update -g) 精准清理，损坏 JSON 会告警且不覆写", () => {
    const home = makeTempDir("um-global-hook-home-")
    const proj = makeTempDir("um-global-hook-proj-")
    const env = resolveEnv({ homeDir: home })

    // 构造全局遗留的 ~/.claude/hooks/uni-memory.mjs 与含用户 Hook 的 ~/.claude/settings.json
    fs.mkdirSync(path.join(home, ".claude", "hooks"), { recursive: true })
    fs.writeFileSync(path.join(home, ".claude", "hooks", "uni-memory.mjs"), "// uni-memory: hook\n", "utf8")
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: "command", command: "node ~/.claude/hooks/uni-memory.mjs" },
                  { type: "command", command: "echo keep-global" },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    )

    // 未做全局安装时：doctorGlobal 与 doctorProject 均提示 install -g / uninstall -g，而非被拦截的 update -g
    initProject({ projectRoot: proj, env })
    const docUninstalled = doctorGlobal(env)
    assert.ok(docUninstalled.warnings.some((w) => w.includes("全局旧版 uni-memory Hook") && w.includes("install -g")))
    assert.equal(docUninstalled.warnings.some((w) => w.includes("update -g")), false)
    const docProjGlobalUninstalled = doctorProject(proj, env)
    assert.ok(docProjGlobalUninstalled.warnings.some((w) => w.includes("全局旧版 uni-memory Hook") && w.includes("install -g")))

    // 全局安装（installGlobal / update -g 底层）精准摘除旧 Hook 并保留 theme、用户 Hook 与 ~/.claude 目录
    installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(fs.existsSync(path.join(home, ".claude", "hooks", "uni-memory.mjs")), false)
    assert.equal(fs.existsSync(path.join(home, ".claude")), true)
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"))
    assert.equal(settingsAfter.theme, "dark")
    assert.equal(settingsAfter.hooks.Stop[0].hooks.length, 1)
    assert.equal(settingsAfter.hooks.Stop[0].hooks[0].command, "echo keep-global")
    assert.equal(doctorGlobal(env).warnings.some((w) => w.includes("全局旧版 uni-memory Hook")), false)
    assert.equal(doctorProject(proj, env).warnings.some((w) => w.includes("全局旧版 uni-memory Hook")), false)

    // 已做全局安装后如再残留全局 Hook，doctorGlobal 与 doctorProject 均提示 update -g，再执行 installGlobal 清干净
    fs.mkdirSync(path.join(home, ".claude", "hooks"), { recursive: true })
    fs.writeFileSync(path.join(home, ".claude", "hooks", "uni-memory.mjs"), "// uni-memory: hook\n", "utf8")
    assert.ok(doctorGlobal(env).warnings.some((w) => w.includes("全局旧版 uni-memory Hook") && w.includes("update -g")))
    assert.ok(doctorProject(proj, env).warnings.some((w) => w.includes("全局旧版 uni-memory Hook") && w.includes("update -g")))
    installGlobal({ env, agentIds: ["claude-code"] })
    assert.equal(fs.existsSync(path.join(home, ".claude", "hooks", "uni-memory.mjs")), false)

    // 损坏 JSON 包含 uni-memory.mjs 时：initProject、doctorProject 与 updateProject 均输出手动处理告警且不覆盖原文件
    fs.mkdirSync(path.join(proj, ".claude"), { recursive: true })
    const brokenJson = '{ "hooks": { "Stop": [ "node .claude/hooks/uni-memory.mjs" ] '
    fs.writeFileSync(path.join(proj, ".claude", "settings.json"), brokenJson, "utf8")

    const initBroken = initProject({ projectRoot: proj, env })
    assert.ok(initBroken.warnings.some((w) => w.includes("JSON 解析失败")))
    assert.equal(initBroken.warnings.some((w) => w.includes("uni-memory update")), false)
    const docBroken = doctorProject(proj, env)
    assert.ok(docBroken.warnings.some((w) => w.includes("JSON 解析失败")))
    const updBroken = updateProject({ projectRoot: proj, env })
    assert.ok(updBroken.warnings.some((w) => w.includes("JSON 解析失败")))
    assert.equal(fs.readFileSync(path.join(proj, ".claude", "settings.json"), "utf8"), brokenJson)

    // stripClaudeSettingsHook 边界单测：无关字段不误报、扁平结构可清理、不误伤 uni-memory.mjs.bak 与 custom.uni-memory.mjs
    const unrelated = stripClaudeSettingsHook(JSON.stringify({ notes: "uni-memory.mjs", hooks: {} }))
    assert.equal(unrelated.changed, false)
    assert.equal(unrelated.parseError, false)

    const flat = stripClaudeSettingsHook(
      JSON.stringify({
        hooks: {
          Stop: [
            { type: "command", command: "node .claude/hooks/UNI-MEMORY.MJS --strict" },
            { type: "command", command: "node .claude/hooks/uni-memory.mjs.bak" },
            { type: "command", command: "node .claude/hooks/custom.uni-memory.mjs" },
          ],
        },
      }),
    )
    assert.equal(flat.changed, true)
    assert.equal(flat.isEmpty, false)
    assert.equal(JSON.parse(flat.content).hooks.Stop.length, 2)
  })

  it("migrate --to sqlite 检测到旧版 Hook 遗留时在文本模式发出警告且不污染 --json 输出", { skip: !supportsSqlite() }, () => {
    const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "uni-memory.mjs")
    const home = makeTempDir("um-mig-hook-home-")
    const proj = makeTempDir("um-mig-hook-proj-")
    const env = resolveEnv({ homeDir: home })

    initProject({ projectRoot: proj, env, storage: "markdown" })
    fs.mkdirSync(path.join(proj, ".claude", "hooks"), { recursive: true })
    fs.writeFileSync(path.join(proj, ".claude", "hooks", "uni-memory.mjs"), "// uni-memory: hook\n", "utf8")

    const textRes = spawnSync(process.execPath, [binPath, "migrate", "--to", "sqlite", "--root", proj], {
      encoding: "utf8",
    })
    assert.equal(textRes.status, 0)
    assert.match(`${textRes.stdout}\n${textRes.stderr}`, /Stop hook|旧版 v1 插件\/Hook/)

    // 迁回 markdown 的 --json 输出必须保持纯 JSON 且不向 stderr 泄漏提醒
    const jsonRes = spawnSync(
      process.execPath,
      [binPath, "migrate", "--to", "markdown", "--root", proj, "--force", "--json"],
      { encoding: "utf8" },
    )
    assert.equal(jsonRes.status, 0)
    assert.equal(jsonRes.stderr.trim(), "")
    const parsed = JSON.parse(jsonRes.stdout)
    assert.equal(parsed.to, "markdown")
  })

  it("全局存储适配：update 不创建 docs/memory、uninstall -g --purge-cli 保护 ~/.uni-memory、doctor 与 doctor -g 体检作用域与注册表一致性", () => {
    const home = makeTempDir("um-gstore-inst-home-")
    const proj = makeTempDir("um-gstore-inst-proj-")
    const env = resolveEnv({ homeDir: home })

    // 准备全局安装与一个受管 CLI 目录
    fs.mkdirSync(env.cliHome, { recursive: true })
    fs.mkdirSync(env.binDir, { recursive: true })
    fs.writeFileSync(env.cliBinPath, "#!/usr/bin/env sh\n", "utf8")
    installGlobal({ env, agentIds: ["claude-code"] })

    // 1. 初始化为全局 SQLite（或 Markdown）模式
    const storageMode = supportsSqlite() ? "sqlite" : "markdown"
    const initRes = initProject({ projectRoot: proj, env, scope: "global", storage: storageMode, name: "GlobalDemo" })
    assert.equal(initRes.scope, "global")
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory")), false)

    // 2. 项目级 update（含已有 AGENTS.md 旧规则块）：刷新 AGENTS.md 但绝不创建 docs/memory/
    fs.writeFileSync(
      path.join(proj, "AGENTS.md"),
      "<!-- uni-memory:begin v2 -->\nold\n<!-- uni-memory:end -->\n",
      "utf8",
    )
    const updRes = updateProject({ projectRoot: proj, env })
    assert.equal(fs.existsSync(path.join(proj, "docs", "memory")), false)
    assert.match(fs.readFileSync(path.join(proj, "AGENTS.md"), "utf8"), /<!-- uni-memory:begin v3 -->/)
    assert.ok(updRes.notes.some((n) => n.includes("uni-memory update -g")))

    // 3. doctorProject 报告 global 作用域、UUID 与后端
    const docGlobalMode = doctorProject(proj, env)
    assert.equal(docGlobalMode.ok, true)
    assert.equal(docGlobalMode.scope, "global")
    assert.equal(docGlobalMode.uuid, initRes.uuid)
    assert.equal(docGlobalMode.storage, storageMode)
    assert.ok(docGlobalMode.notes.some((n) => n.includes("生效作用域：global")))
    assert.ok(docGlobalMode.notes.some((n) => n.includes(initRes.uuid)))

    // 低版本 Node 运行于全局 SQLite 项目时 doctorProject 报错
    if (storageMode === "sqlite") {
      const docLowNode = doctorProject(proj, env, { nodeVersion: "20.19.0" })
      assert.equal(docLowNode.ok, false)
      assert.ok(docLowNode.problems.some((p) => p.includes("22.5")))
    }

    // 4. 双存储冲突：再创建项目级 docs/memory/ 后，doctorProject 报告 project 生效并发出双存储冲突警告
    initProject({ projectRoot: proj, env, scope: "project", storage: "markdown" })
    const docConflict = doctorProject(proj, env)
    assert.equal(docConflict.scope, "project")
    assert.equal(docConflict.shadowedGlobal?.uuid, initRes.uuid)
    assert.ok(docConflict.warnings.some((w) => w.includes("双存储冲突") && w.includes(initRes.uuid)))

    // 5. doctorGlobal 体检全局存储数量及 registry.json 与 meta.json 一致性
    const docGHealthy = doctorGlobal(env)
    assert.equal(docGHealthy.ok, true)
    assert.equal(docGHealthy.globalStoreHealth.projectCount, 1)
    assert.ok(docGHealthy.notes.some((n) => n.includes("共 1 个项目")))

    // 破坏 registry.json 添加一个幽灵项目 UUID，doctorGlobal 必须报错
    const regPath = path.join(env.globalStoreDir, "registry.json")
    const reg = JSON.parse(fs.readFileSync(regPath, "utf8"))
    reg.projects["99999999-0000-4000-8000-000000000000"] = { uuid: "99999999-0000-4000-8000-000000000000" }
    fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), "utf8")
    const docGCorrupt = doctorGlobal(env)
    assert.equal(docGCorrupt.ok, false)
    assert.ok(docGCorrupt.problems.some((p) => p.includes("不存在的项目目录")))

    // 6. uninstall -g --purge-cli 必须明确保护 ~/.uni-memory/ 数据不删除并输出保留提示
    const uninstRes = uninstallGlobal({ env, purgeCli: true })
    assert.equal(fs.existsSync(env.globalStoreDir), true)
    assert.equal(fs.existsSync(initRes.storeDir), true)
    assert.equal(fs.existsSync(env.cliHome), false)
    assert.ok(uninstRes.notes.some((n) => n.includes(env.globalStoreDir) && n.includes("未删除")))
  })
})
