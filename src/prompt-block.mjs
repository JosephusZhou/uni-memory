export const BLOCK_VERSION = 2
export const MARK_BEGIN = `<!-- uni-memory:begin v${BLOCK_VERSION} -->`
export const MARK_END = "<!-- uni-memory:end -->"
export const FILE_MARK = `<!-- uni-memory:file v${BLOCK_VERSION} -->`

const BEGIN_RE = /^<!-- uni-memory:begin v(\d+) -->$/m
const END_RE = /^<!-- uni-memory:end -->$/m
const FILE_MARK_RE = /^<!-- uni-memory:file v(\d+) -->$/m
const BLOCK_SPAN_RE = /^<!-- uni-memory:begin v\d+ -->\r?\n[\s\S]*?^<!-- uni-memory:end -->/m

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n")
}

export function hasManagedBlock(text) {
  const norm = normalizeNewlines(text)
  return BEGIN_RE.test(norm) && END_RE.test(norm)
}

export function getManagedBlockVersion(text) {
  const match = normalizeNewlines(text).match(BEGIN_RE)
  return match ? Number(match[1]) : null
}

export function renderManagedBlock(body) {
  const cleanBody = normalizeNewlines(body).trim()
  return `${MARK_BEGIN}\n${cleanBody}\n${MARK_END}`
}

/**
 * 幂等写入或原地更新标记块，块外内容保持原样。
 * 若文件只出现 begin 但缺 end，抛出错误避免截断用户文件。
 */
export function upsertManagedBlock(existingText, body) {
  const norm = normalizeNewlines(existingText)
  const block = renderManagedBlock(body)
  const hasBegin = BEGIN_RE.test(norm)
  const hasEnd = END_RE.test(norm)

  if (hasBegin && !hasEnd) {
    throw new Error("检测到不完整的 uni-memory 标记块（缺少 <!-- uni-memory:end -->），已拒绝修改以保护文件内容")
  }

  if (hasBegin && hasEnd) {
    const match = norm.match(BLOCK_SPAN_RE)
    if (!match) {
      throw new Error("检测到顺序异常的 uni-memory 标记块，已拒绝修改以保护文件内容")
    }
    const next = norm.replace(BLOCK_SPAN_RE, () => block)
    return {
      changed: next !== norm,
      content: next,
    }
  }

  if (!norm.trim()) {
    return {
      changed: true,
      content: `${block}\n`,
    }
  }

  const trimmedRight = norm.replace(/\n+$/, "")
  const next = `${trimmedRight}\n\n${block}\n`
  return {
    changed: next !== norm,
    content: next,
  }
}

/**
 * 仅移除标记块及附带的单个多余分隔空行，块外用户内容原样保留。
 */
export function removeManagedBlock(existingText) {
  const norm = normalizeNewlines(existingText)
  const hasBegin = BEGIN_RE.test(norm)
  const hasEnd = END_RE.test(norm)
  if (!hasBegin && !hasEnd) {
    return { changed: false, content: norm, isEmpty: !norm.trim() }
  }
  if (hasBegin && !hasEnd) {
    throw new Error("检测到不完整的 uni-memory 标记块（缺少 <!-- uni-memory:end -->），已拒绝清理以保护文件内容")
  }
  const match = norm.match(BLOCK_SPAN_RE)
  if (!match || match.index === undefined) {
    return { changed: false, content: norm, isEmpty: !norm.trim() }
  }

  const before = norm.slice(0, match.index)
  const after = norm.slice(match.index + match[0].length)

  let combined
  if (!before.trim() && !after.trim()) {
    combined = ""
  } else if (!before.trim()) {
    combined = after.replace(/^\n+/, "")
  } else if (!after.trim()) {
    combined = `${before.replace(/\n+$/, "")}\n`
  } else {
    combined = `${before.replace(/\n+$/, "")}\n\n${after.replace(/^\n+/, "")}`
  }

  return {
    changed: combined !== norm,
    content: combined,
    isEmpty: !combined.trim(),
  }
}

export function isManagedSidecarFile(text) {
  return FILE_MARK_RE.test(normalizeNewlines(text))
}

export function getSidecarVersion(text) {
  const match = normalizeNewlines(text).match(FILE_MARK_RE)
  return match ? Number(match[1]) : null
}

export function renderSidecarFile(frontmatter, body) {
  const fm = normalizeNewlines(frontmatter).trim()
  const content = normalizeNewlines(body).trim()
  return `${fm}\n\n${FILE_MARK}\n\n${content}\n`
}
