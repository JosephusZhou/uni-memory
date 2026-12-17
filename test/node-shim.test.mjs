import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import { findUsableNode, listNodeCandidates, meetsNodeMin, parseNodeVersion } from "../src/node-shim.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CLI_BIN = path.join(REPO_ROOT, "bin", "uni-memory.mjs")
const temps = []

function makeTempDir(prefix = "um-shim-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true })
})

function writeFakeNode(dir, name, version, { executable = true } = {}) {
  const bin = path.join(dir, name)
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "${version}"; exit 0; fi\necho "child-argv1=$1"\nexit \${FAKE_EXIT_CODE:-0}\n`,
  )
  if (executable) fs.chmodSync(bin, 0o755)
  return bin
}

/**
 * 一个能把「被切换到的 node」真正跑起来的假 node：除 -v 外都转交真实 node 执行传入的脚本，
 * 并通过 --require 钩子在子进程退出时打印它看到的 argv[1]、按 FAKE_EXIT_CODE 设置退出码。
 * 这样才能验证 re-exec 后退出码是否透传、入口路径有没有被换成真实路径。
 */
function writePassThroughNode(dir, name, version, hookPath) {
  const bin = path.join(dir, name)
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "${version}"; exit 0; fi\nNODE_OPTIONS="--require ${hookPath}" exec '${process.execPath}' "$@"\n`,
  )
  fs.chmodSync(bin, 0o755)
  return bin
}

function writeExitHook(dir) {
  const file = path.join(dir, "argv-hook.cjs")
  fs.writeFileSync(
    file,
    `process.on("exit", () => {\n  console.log("child-argv1=" + process.argv[1])\n  if (process.env.FAKE_EXIT_CODE) process.exitCode = Number(process.env.FAKE_EXIT_CODE)\n})\n`,
  )
  return file
}

// 让“当前 node 版本不够”这件事与跑测试的 node 无关：在子进程里改 process.versions，再以软链入口加载 CLI
function writeLowVersionHarness(dir, entryScript) {
  const file = path.join(dir, "harness.mjs")
  fs.writeFileSync(
    file,
    `import { pathToFileURL } from "node:url"\nObject.defineProperty(process.versions, "node", { value: "20.20.2", configurable: true })\nprocess.argv[1] = ${JSON.stringify(entryScript)}\nawait import(${JSON.stringify(pathToFileURL(CLI_BIN).href)})\n`,
  )
  return file
}

describe("Group: Node 版本兜底（避免 Agent 非交互 shell 拿到 node 18/20 导致 SQLite 记忆读不出来）", () => {
  it("parseNodeVersion / meetsNodeMin 覆盖边界版本", () => {
    assert.deepEqual(parseNodeVersion("v22.5.0"), { major: 22, minor: 5 })
    assert.deepEqual(parseNodeVersion("20.20.2"), { major: 20, minor: 20 })
    assert.equal(parseNodeVersion("not-a-version"), null)

    assert.equal(meetsNodeMin("22.5.0"), true)
    assert.equal(meetsNodeMin("22.22.1"), true)
    assert.equal(meetsNodeMin("23.0.0"), true)
    assert.equal(meetsNodeMin("22.4.9"), false)
    assert.equal(meetsNodeMin("20.20.2"), false)
    assert.equal(meetsNodeMin("18.14.0"), false)
    assert.equal(meetsNodeMin("garbage"), false)
  })

  it("listNodeCandidates 优先显式指定，nvm 里按版本从高到低，旧版本不参与", () => {
    const home = makeTempDir("um-nvm-home-")
    for (const v of ["v18.14.0", "v20.20.2", "v22.22.1", "v24.3.0"]) {
      fs.mkdirSync(path.join(home, ".nvm", "versions", "node", v, "bin"), { recursive: true })
      fs.writeFileSync(path.join(home, ".nvm", "versions", "node", v, "bin", "node"), "")
    }

    const explicit = path.join(home, "custom-node")
    const candidates = listNodeCandidates({ env: { UNI_MEMORY_NODE: explicit, HOME: home }, platform: "darwin", homeDir: home })

    assert.equal(candidates[0], explicit)
    const nvmPrefix = path.join(home, ".nvm", "versions", "node")
    assert.equal(candidates[1], path.join(nvmPrefix, "v24.3.0", "bin", "node"))
    assert.equal(candidates[2], path.join(nvmPrefix, "v22.22.1", "bin", "node"))
    assert.equal(candidates.some((c) => c.includes("v20.20.2")), false)
    assert.equal(candidates.some((c) => c.includes("v18.14.0")), false)
  })

  it("findUsableNode 跳过不存在、不可执行与版本不足的候选，返回第一个可用的", () => {
    const dir = makeTempDir("um-cands-")
    const old = writeFakeNode(dir, "node-18", "v18.14.0")
    const noExec = writeFakeNode(dir, "node-noexec", "v22.22.1", { executable: false })
    const good = writeFakeNode(dir, "node-good", "v22.22.1")

    const found = findUsableNode([path.join(dir, "missing"), old, noExec, good])
    assert.equal(found?.path, good)
    assert.equal(found?.version, "v22.22.1")

    assert.equal(findUsableNode([path.join(dir, "missing"), old]), null)
  })

  it("listNodeCandidates 在 Windows 上覆盖 nvm-windows / Program Files / Volta 布局", () => {
    const tmp = makeTempDir("um-win-cands-")
    const nvmHome = path.join(tmp, "nvm")
    const appdata = path.join(tmp, "appdata")
    const localappdata = path.join(tmp, "localappdata")
    const programFiles = path.join(tmp, "Program Files")
    const seed = (root, versions) => {
      for (const v of versions) {
        fs.mkdirSync(path.join(root, v), { recursive: true })
        fs.writeFileSync(path.join(root, v, "node.exe"), "")
      }
    }
    seed(nvmHome, ["v24.3.0", "v20.20.2"])
    seed(path.join(appdata, "nvm"), ["v22.11.0"])

    const candidates = listNodeCandidates({
      env: { NVM_HOME: nvmHome, APPDATA: appdata, LOCALAPPDATA: localappdata, ProgramFiles: programFiles },
      platform: "win32",
      homeDir: tmp,
    })

    assert.deepEqual(candidates, [
      path.join(nvmHome, "v24.3.0", "node.exe"),
      path.join(appdata, "nvm", "v22.11.0", "node.exe"),
      path.join(programFiles, "nodejs", "node.exe"),
      path.join(localappdata, "Volta", "bin", "node.exe"),
    ])
    assert.equal(candidates.some((c) => c.includes("v20.20.2")), false)
    assert.equal(candidates.some((c) => c.endsWith(path.join("bin", "node"))), false)
  })

  it("低版本 node 启动 bin 时会切到可用 node 重跑：原始入口保留、退出码原样透传", () => {
    const dir = makeTempDir("um-reexec-")
    const hook = writeExitHook(dir)
    const fake = writePassThroughNode(dir, "node", "v22.22.1", hook)
    const link = path.join(dir, "uni-memory")
    // 模拟 npm link 的入口形态：一条指向真实 bin 的软链
    fs.symlinkSync(CLI_BIN, link)
    const harness = writeLowVersionHarness(dir, link)
    const baseEnv = { ...process.env, UNI_MEMORY_NODE: fake, UNI_MEMORY_REEXEC: "", UNI_MEMORY_NO_REEXEC: "" }

    // 1) re-exec 后子进程的 argv[1] 仍是用户原始入口（软链），没有被换成 bin/uni-memory.mjs 真实路径
    const stdout = execFileSync(process.execPath, [harness, "--version"], { encoding: "utf8", env: baseEnv })
    assert.match(stdout, new RegExp(`^child-argv1=${link.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"))
    assert.match(stdout, /^\d+\.\d+\.\d+$/m)

    // 2) 子进程的退出码原样透传
    assert.throws(
      () =>
        execFileSync(process.execPath, [harness, "status", "--check"], {
          encoding: "utf8",
          env: { ...baseEnv, FAKE_EXIT_CODE: "3" },
        }),
      (err) => err.status === 3,
    )

    // 3) UNI_MEMORY_NO_REEXEC 时保持原进程，走真实 CLI
    const realStdout = execFileSync(process.execPath, [CLI_BIN, "--version"], {
      encoding: "utf8",
      env: { ...baseEnv, UNI_MEMORY_NO_REEXEC: "1" },
    })
    assert.match(realStdout, /^\d+\.\d+\.\d+/m)
  })
})
