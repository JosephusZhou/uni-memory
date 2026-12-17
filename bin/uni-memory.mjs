#!/usr/bin/env node

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MEMORY_COMMANDS, runMemoryCommand } from "../src/memory.mjs"
import { findUsableNode, listNodeCandidates, meetsNodeMin } from "../src/node-shim.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_PATH = path.resolve(__dirname, "..", "package.json")

/**
 * Agent 进程常常不是交互式 shell（nvm 只写在 ~/.zshrc，GUI 启动的客户端拿到系统 node 18/20），
 * 于是 SQLite 记忆整块读不出来。版本不够时切到本机已装的新版 Node 重跑自己，退出码原样透传。
 * 关掉：UNI_MEMORY_NO_REEXEC=1；指定：UNI_MEMORY_NODE=/path/to/node。
 */
function reexecWithCompatibleNode() {
  if (process.env.UNI_MEMORY_REEXEC || process.env.UNI_MEMORY_NO_REEXEC) return
  if (meetsNodeMin(process.versions.node)) return

  const found = findUsableNode(listNodeCandidates())
  if (!found) return

  const result = spawnSync(found.path, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      UNI_MEMORY_REEXEC: "1",
      UNI_MEMORY_NODE: found.path,
      // 记住“用户当初是怎么调起我的”（可能是 npm link 的软链），否则子进程只剩真实路径，会误判安装方式
      UNI_MEMORY_ENTRY: process.argv[1],
    },
  })
  process.exit(result.status ?? 1)
}


export function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"))
    return String(pkg.version || "0.0.0")
  } catch {
    return "0.0.0"
  }
}

export function printHelp() {
  const version = readVersion()
  console.log(`uni-memory v${version} — 跨会话、跨 Agent 的项目级记忆 CLI

用法：
  uni-memory <命令> [选项]

安装与管理命令：
  install [-g]       接入 Agent（-g 全局安装单技能软链与提示词；不带 -g 项目级规则接入）
  uninstall [-g]     卸载接入（-g 全局卸载，保留 CLI 与 ~/.uni-memory/ 数据；不带 -g 清理项目规则与旧版 v1 遗留）
  init               初始化项目记忆（支持项目级 docs/memory/ 或全局级 ~/.uni-memory/，可选 Markdown / SQLite）
  update [-g]        从当前已装 CLI 同步刷新全局（-g）或项目模板与技能
  upgrade            按安装方式升级 CLI（Git 自动拉取 / npm 输出命令）并刷新全局资产
  agents             查看支持的 Agent、本机检测结果与全局接入状态
  doctor [-g]        体检全局软链、提示词与全局存储（-g）或当前项目记忆与双存储/旧版冲突

全局与状态管理命令：
  status             查看当前项目生效的作用域、存储后端与路径（--check 供 Agent 快速探针，--json）
  projects           列出 ~/.uni-memory/ 中所有全局记忆项目与统计（支持 --json）
  bind <uuid前缀>    将当前目录绑定到指定全局记忆库（支持唯一前缀，--force 覆盖现有绑定）
  unbind             解除当前目录与全局记忆库的绑定（不删除记忆数据）
  rename <新项目名>  修改全局记忆项目的显示名称（可用 --uuid <前缀> 指定其他全局项目）

记忆操作命令：
  context [路径...]  按文件或 --git-diff 预取相关记忆
  search <关键词...> 搜索项目记忆（支持 --brief / --type / --scope / --tag / --json）
  new                新建一条记忆（支持 --body / --body-file 一步写入，自动查重防泄密）
  get <id>           读取单条记忆完整元信息与正文（支持 --json）
  edit <id>          直接修改记忆标题、正文、元数据或追加变更记录
  index              重建 Markdown 索引（SQLite 模式为实时索引无需重建）
  check              校验格式、索引同步、来源、漂移与敏感信息（支持 --staged / --strict）
  drafts             列出待审草稿
  approve <id>       审批草稿转正为 active
  reject <id>        驳回草稿（--delete 物理删除）
  pin <id> / unpin   置顶或取消置顶核心铁律
  supersede <旧id>   标记记忆已被新方案替代（--by <新id>）
  stale <id>         标记记忆已过时
  touch <id>         确认记忆仍有效并刷新 verified_commit
  gc                 归档清理长期废弃记忆（默认干跑，--write 落盘）
  stats              输出项目记忆健康度报告
  migrate            在 Markdown/SQLite 与 project/global 间无损迁移（--to / --scope）
  clean              清理迁移后遗留的非当前存储后端备份文件（支持 --dry-run / --json）

全局选项：
  -v, --version      显示版本号
  -h, --help         显示帮助信息（运行 uni-memory <命令> --help 查看子命令详情）`)
}

async function dispatch(argv) {
  if (!argv.length || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    printHelp()
    return
  }
  if (argv[0] === "-v" || argv[0] === "--version") {
    console.log(readVersion())
    return
  }

  const command = argv[0]
  const rest = argv.slice(1)

  if (MEMORY_COMMANDS.has(command)) {
    runMemoryCommand(command, rest)
    return
  }

  if (command === "install" || command === "uninstall" || command === "update" || command === "agents" || command === "doctor") {
    const mod = await import("../src/installer.mjs")
    await mod.runInstallerCommand(command, rest)
    return
  }

  if (command === "init") {
    const mod = await import("../src/init.mjs")
    await mod.runInitCommand(rest)
    return
  }

  if (command === "upgrade") {
    const mod = await import("../src/upgrade.mjs")
    await mod.runUpgradeCommand(rest)
    return
  }

  console.error(`✖ 未知命令：${command}\n运行 uni-memory --help 查看可用命令。`)
  process.exit(1)
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMain()) {
  reexecWithCompatibleNode()
  // re-exec 后 argv[1] 已被换成真实路径；还原成用户原始入口，upgrade/doctor 才能认出 npm link。
  // isMain() 上面已用真实路径比对过，这里改不会影响主入口判定。
  if (process.env.UNI_MEMORY_ENTRY) {
    process.argv[1] = process.env.UNI_MEMORY_ENTRY
    delete process.env.UNI_MEMORY_ENTRY
  }
  dispatch(process.argv.slice(2)).catch((err) => {
    console.error(`✖ ${err?.message || err}`)
    process.exit(1)
  })
}
