import readline from "node:readline"

function fitTerminalWidth(line) {
  const maxCols = Math.max(20, (process.stdout.columns || 120) - 1)
  let width = 0
  let out = ""
  for (const ch of line) {
    // 粗略区分 CJK/全角字符（占 2 列）与 ASCII，避免窄终端折行导致光标回退错位
    const w = ch.codePointAt(0) > 0xff ? 2 : 1
    if (width + w > maxCols - 1) return `${out}…`
    out += ch
    width += w
  }
  return out
}

export function confirmAction(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close()
      const norm = String(answer || "").trim().toLowerCase()
      resolve(norm === "y" || norm === "yes")
    })
  })
}

/**
 * 纯 Node 零依赖终端多选器。
 * items: [{ id, label, detail, badge, selected, detected, disabled }]
 * disabled=true 的条目只能浏览、不能勾选（a / d 批量操作也会跳过它们）。
 * 返回选中的 id 数组；用户按 q / Ctrl+C 取消时返回 null。
 */
export function runMultiSelect({ title, summaryLines = [], items }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("当前非交互终端，无法打开多选界面")
  }
  if (!items || !items.length) {
    return Promise.resolve([])
  }

  return new Promise((resolve) => {
    const selected = new Set(items.filter((i) => i.selected && !i.disabled).map((i) => i.id))
    let cursor = 0
    let renderedLines = 0
    const restoreCursor = () => {
      process.stdout.write("\x1b[?25h")
    }

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[J`)
      }
      const lines = []
      if (title) lines.push(title)
      for (const line of summaryLines) lines.push(line)
      lines.push("")
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        const pointer = i === cursor ? ">" : " "
        const box = item.disabled ? "[-]" : selected.has(item.id) ? "[x]" : "[ ]"
        const badge = item.badge ? ` ${item.badge}` : ""
        const detail = item.detail ? `  (${item.detail})` : ""
        lines.push(`${pointer} ${box} ${item.label}${badge}${detail}`)
      }
      lines.push("")
      lines.push("操作：↑/↓ 或 j/k 移动 · 空格 勾选/取消 · a 全选 · d 仅选已检测 · n 全不选 · 回车 确认 · q 取消")
      const fitted = lines.map(fitTerminalWidth)
      process.stdout.write(`${fitted.join("\n")}\n`)
      renderedLines = fitted.length
    }

    const cleanup = () => {
      process.stdin.off("keypress", onKeypress)
      process.off("exit", restoreCursor)
      if (process.stdin.isTTY) process.stdin.setRawMode(false)
      process.stdin.pause()
      restoreCursor()
    }

    const onKeypress = (str, key = {}) => {
      if (key.ctrl && key.name === "c") {
        cleanup()
        resolve(null)
        return
      }
      if (key.name === "q" || key.name === "escape") {
        cleanup()
        resolve(null)
        return
      }
      if (key.name === "up" || str === "k") {
        cursor = (cursor - 1 + items.length) % items.length
        render()
        return
      }
      if (key.name === "down" || str === "j") {
        cursor = (cursor + 1) % items.length
        render()
        return
      }
      if (key.name === "space" || str === " ") {
        const id = items[cursor].id
        if (items[cursor].disabled) return
        if (selected.has(id)) selected.delete(id)
        else selected.add(id)
        render()
        return
      }
      if (str === "a") {
        for (const item of items) {
          if (!item.disabled) selected.add(item.id)
        }
        render()
        return
      }
      if (str === "n") {
        selected.clear()
        render()
        return
      }
      if (str === "d") {
        selected.clear()
        // disabled 项的 detected 恒为 false，按 detected 过滤已隐式排除不可选项
        for (const item of items) {
          if (item.detected) selected.add(item.id)
        }
        render()
        return
      }
      if (key.name === "return") {
        cleanup()
        resolve(items.filter((i) => selected.has(i.id)).map((i) => i.id))
      }
    }

    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdout.write("\x1b[?25l")
    process.once("exit", restoreCursor)
    process.stdin.on("keypress", onKeypress)
    render()
  })
}

/**
 * 纯 Node 零依赖终端单选器。
 * items: [{ id, label, detail }]
 * 返回选中的 id；用户按 q / Esc / Ctrl+C 取消时返回 null。
 */
export function runSingleSelect({ title, summaryLines = [], items, initialIndex = 0 }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("当前非交互终端，无法打开单选界面")
  }
  if (!items || !items.length) {
    return Promise.resolve(null)
  }

  return new Promise((resolve) => {
    let cursor = Math.max(0, Math.min(initialIndex, items.length - 1))
    let renderedLines = 0
    const restoreCursor = () => {
      process.stdout.write("\x1b[?25h")
    }

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[J`)
      }
      const lines = []
      if (title) lines.push(title)
      for (const line of summaryLines) lines.push(line)
      lines.push("")
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        const pointer = i === cursor ? ">" : " "
        const mark = i === cursor ? "(o)" : "( )"
        const detail = item.detail ? `  (${item.detail})` : ""
        lines.push(`${pointer} ${mark} ${item.label}${detail}`)
      }
      lines.push("")
      lines.push("操作：↑/↓ 或 j/k 移动 · 回车/空格 确认 · q 取消")
      const fitted = lines.map(fitTerminalWidth)
      process.stdout.write(`${fitted.join("\n")}\n`)
      renderedLines = fitted.length
    }

    const cleanup = () => {
      process.stdin.off("keypress", onKeypress)
      process.off("exit", restoreCursor)
      if (process.stdin.isTTY) process.stdin.setRawMode(false)
      process.stdin.pause()
      restoreCursor()
    }

    const onKeypress = (str, key = {}) => {
      if ((key.ctrl && key.name === "c") || key.name === "q" || key.name === "escape") {
        cleanup()
        resolve(null)
        return
      }
      if (key.name === "up" || str === "k") {
        cursor = (cursor - 1 + items.length) % items.length
        render()
        return
      }
      if (key.name === "down" || str === "j") {
        cursor = (cursor + 1) % items.length
        render()
        return
      }
      if (key.name === "return" || key.name === "space" || str === " ") {
        cleanup()
        resolve(items[cursor].id)
      }
    }

    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdout.write("\x1b[?25l")
    process.once("exit", restoreCursor)
    process.stdin.on("keypress", onKeypress)
    render()
  })
}
