#!/usr/bin/env -S bun
// Minimal zero-dependency NestedText (.nt) parser and canonical serializer.
// Supports comments (`#` at start of trimmed line), blank lines, nested dicts,
// `- ` sequence items, and string scalars. Preserves key insertion order.

const isBlankOrComment = (line) => {
  const trimmed = line.trim()
  return trimmed.length === 0 || trimmed.startsWith('#')
}

const indentOf = (line) => {
  let n = 0
  while (n < line.length && line[n] === ' ') n += 1
  if (line[n] === '\t')
    throw new SyntaxError(`tabs are not allowed in .nt indentation: ${line}`)
  return n
}

const tokenize = (text) => {
  const raw_li = String(text).replace(/\r\n?/g, '\n').split('\n'),
    tok_li = []
  for (let idx = 0; idx < raw_li.length; idx += 1) {
    const raw = raw_li[idx]
    if (isBlankOrComment(raw)) continue
    tok_li.push({
      line_no: idx + 1,
      indent: indentOf(raw),
      text: raw.trimStart()
    })
  }
  return tok_li
}

const parseList = (tok_li, start_idx, base_indent) => {
  const list = []
  let idx = start_idx
  while (idx < tok_li.length) {
    const tok = tok_li[idx]
    if (tok.indent < base_indent) break
    if (tok.indent > base_indent)
      throw new SyntaxError(
        `unexpected indentation at line ${tok.line_no}: ${tok.text}`
      )
    if (tok.text !== '-' && !tok.text.startsWith('- '))
      throw new SyntaxError(
        `expected '-' list item at line ${tok.line_no}: ${tok.text}`
      )
    const rest = tok.text.slice(1).trimStart()
    idx += 1
    if (rest.length > 0) {
      list.push(rest)
    } else if (idx < tok_li.length && tok_li[idx].indent > base_indent) {
      const child = parseBlock(tok_li, idx, tok_li[idx].indent)
      list.push(child.value)
      idx = child.next_idx
    } else {
      list.push('')
    }
  }
  return { value: list, next_idx: idx }
}

const splitKeyValue = (tok) => {
  const colon_idx = tok.text.indexOf(':')
  if (colon_idx <= 0)
    throw new SyntaxError(
      `expected 'key: value' at line ${tok.line_no}: ${tok.text}`
    )
  const key = tok.text.slice(0, colon_idx).trimEnd(),
    after = tok.text.slice(colon_idx + 1)
  if (after.length > 0 && after[0] !== ' ')
    throw new SyntaxError(
      `missing space after ':' at line ${tok.line_no}: ${tok.text}`
    )
  return { key, val: after.length > 0 ? after.slice(1) : null }
}

const parseDict = (tok_li, start_idx, base_indent) => {
  const dict = {}
  let idx = start_idx
  while (idx < tok_li.length) {
    const tok = tok_li[idx]
    if (tok.indent < base_indent) break
    if (tok.indent > base_indent)
      throw new SyntaxError(
        `unexpected indentation at line ${tok.line_no}: ${tok.text}`
      )
    if (tok.text === '-' || tok.text.startsWith('- ')) break
    const { key, val } = splitKeyValue(tok)
    idx += 1
    if (val !== null) {
      dict[key] = val
    } else if (idx < tok_li.length && tok_li[idx].indent > base_indent) {
      const child = parseBlock(tok_li, idx, tok_li[idx].indent)
      dict[key] = child.value
      idx = child.next_idx
    } else {
      dict[key] = ''
    }
  }
  return { value: dict, next_idx: idx }
}

const parseBlock = (tok_li, start_idx, base_indent) => {
  const first = tok_li[start_idx]
  if (first.text === '-' || first.text.startsWith('- '))
    return parseList(tok_li, start_idx, base_indent)
  return parseDict(tok_li, start_idx, base_indent)
}

/**
 * Parse NestedText (.nt) text into plain JS objects, arrays, and strings.
 */
export const parseNt = (text) => {
  const tok_li = tokenize(text)
  if (tok_li.length === 0) return {}
  if (tok_li[0].indent !== 0)
    throw new SyntaxError(
      `top-level entry must have zero indent at line ${tok_li[0].line_no}`
    )
  const parsed = parseBlock(tok_li, 0, 0)
  if (parsed.next_idx !== tok_li.length) {
    const extra = tok_li[parsed.next_idx]
    throw new SyntaxError(`unexpected trailing token at line ${extra.line_no}`)
  }
  return parsed.value
}

const isPlainObject = (val) =>
  val !== null && typeof val === 'object' && !Array.isArray(val)

const dumpLines = (val, indent, out_li) => {
  const pad = ' '.repeat(indent)
  if (Array.isArray(val)) {
    for (const item of val) {
      if (isPlainObject(item) || Array.isArray(item)) {
        out_li.push(`${pad}-`)
        dumpLines(item, indent + 2, out_li)
      } else {
        const s = String(item ?? '')
        out_li.push(s.length ? `${pad}- ${s}` : `${pad}-`)
      }
    }
    return
  }
  if (isPlainObject(val)) {
    for (const [key, item] of Object.entries(val)) {
      if (Array.isArray(item)) {
        if (item.length === 0) continue
        out_li.push(`${pad}${key}:`)
        dumpLines(item, indent + 2, out_li)
      } else if (isPlainObject(item)) {
        out_li.push(`${pad}${key}:`)
        dumpLines(item, indent + 2, out_li)
      } else {
        const s = String(item ?? '')
        out_li.push(s.length ? `${pad}${key}: ${s}` : `${pad}${key}:`)
      }
    }
    return
  }
  out_li.push(`${pad}${String(val ?? '')}`)
}

/**
 * Serialize plain JS objects/arrays/scalars to canonical 2-space NestedText.
 */
export const dumpNt = (val, header_comment = '') => {
  const out_li = []
  if (header_comment) {
    for (const line of header_comment.split('\n'))
      out_li.push(line.startsWith('#') ? line : `# ${line}`)
  }
  dumpLines(val, 0, out_li)
  return out_li.join('\n') + '\n'
}
