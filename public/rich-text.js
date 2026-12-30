/**
 * 解析拓展讲解的 Markdown 子集。只生成结构，不碰 HTML 字符串；
 * 页面用 textContent 建 DOM，Word 渲染器按同一结构排版。
 */
const HEADING_RE = /^\s{0,3}(#{2,4})\s+(.+?)\s*$/
const UNORDERED_RE = /^\s{0,3}[-*+]\s+(.+)$/
const ORDERED_RE = /^\s{0,3}\d+[.)]\s+(.+)$/
const FENCE_RE = /^\s{0,3}```([\w.+#-]*)\s*$/
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/

function plainInline(value) {
  return String(value || '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim()
}

function splitTableRow(line) {
  let value = String(line || '').trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|')) value = value.slice(0, -1)
  return value.split('|').map((cell) => plainInline(cell))
}

function isTableSeparator(line) {
  const value = String(line || '').trim()
  return value.includes('|') && value.includes('-') && /^[|\s:-]+$/.test(value)
}

function isBlockStart(lines, index) {
  const line = lines[index] || ''
  if (!line.trim()) return true
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || UNORDERED_RE.test(line) || ORDERED_RE.test(line) || QUOTE_RE.test(line)) return true
  return line.includes('|') && isTableSeparator(lines[index + 1] || '')
}

export function parseRichText(markdown = '') {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) { index += 1; continue }

    const fence = line.match(FENCE_RE)
    if (fence) {
      index += 1
      const code = []
      while (index < lines.length && !/^\s{0,3}```\s*$/.test(lines[index])) code.push(lines[index++])
      if (index < lines.length) index += 1
      blocks.push({ type: 'code', language: fence[1] || '', text: code.join('\n') })
      continue
    }

    const heading = line.match(HEADING_RE)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: plainInline(heading[2]) })
      index += 1
      continue
    }

    if (line.includes('|') && isTableSeparator(lines[index + 1] || '')) {
      const headers = splitTableRow(line)
      if (headers.length >= 2) {
        index += 2
        const rows = []
        while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
          const cells = splitTableRow(lines[index++])
          rows.push(headers.map((_, cell) => cells[cell] || ''))
        }
        blocks.push({ type: 'table', headers, rows })
        continue
      }
    }

    const unordered = line.match(UNORDERED_RE)
    if (unordered) {
      const items = []
      while (index < lines.length) {
        const item = lines[index].match(UNORDERED_RE)
        if (!item) break
        items.push(plainInline(item[1]))
        index += 1
      }
      blocks.push({ type: 'list', ordered: false, items })
      continue
    }

    const ordered = line.match(ORDERED_RE)
    if (ordered) {
      const items = []
      while (index < lines.length) {
        const item = lines[index].match(ORDERED_RE)
        if (!item) break
        items.push(plainInline(item[1]))
        index += 1
      }
      blocks.push({ type: 'list', ordered: true, items })
      continue
    }

    if (QUOTE_RE.test(line)) {
      const quote = []
      while (index < lines.length && QUOTE_RE.test(lines[index])) {
        quote.push(plainInline((lines[index].match(QUOTE_RE) || [])[1]))
        index += 1
      }
      blocks.push({ type: 'quote', text: quote.join('\n') })
      continue
    }

    const paragraph = []
    while (index < lines.length && !isBlockStart(lines, index)) paragraph.push(plainInline(lines[index++]))
    if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join('\n') })
    else index += 1
  }
  return blocks
}
