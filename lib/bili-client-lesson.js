import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * B 站桌面客户端会把最近播放项写进 Chromium Local Storage 的 LevelDB。
 * 窗口标题只有整门课名，多 P 视频切到第二节后标题不变；这里只读取客户端
 * 本机记录中最近播放项的 bvid、分 P 和 cid，不读取登录信息或观看内容。
 */

function readVarint(buffer, start) {
  let value = 0
  let shift = 0
  let pos = start
  while (pos < buffer.length && shift <= 56) {
    const byte = buffer[pos++]
    value += (byte & 0x7f) * (2 ** shift)
    if (byte < 0x80) return { value, pos }
    shift += 7
  }
  throw new Error('无效的 varint')
}

/** Snappy 块（不是帧格式）解压。LevelDB table block 使用这种编码。 */
export function snappyDecompress(input) {
  const source = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (!source.length) return Buffer.alloc(0)
  const size = readVarint(source, 0)
  const out = Buffer.alloc(size.value)
  let ip = size.pos
  let op = 0
  const readLength = (bytes) => {
    let value = 0
    for (let i = 0; i < bytes; i++) value += source[ip + i] * (2 ** (8 * i))
    ip += bytes
    return value
  }
  while (ip < source.length) {
    const tag = source[ip++]
    const type = tag & 3
    if (type === 0) {
      let length = tag >>> 2
      if (length >= 60) length = readLength(length - 59) + 1
      else length += 1
      if (ip + length > source.length || op + length > out.length) throw new Error('Snappy literal 越界')
      source.copy(out, op, ip, ip + length)
      ip += length
      op += length
      continue
    }
    let length
    let offset
    if (type === 1) {
      length = 4 + ((tag >>> 2) & 7)
      offset = ((tag & 0xe0) << 3) | source[ip++]
    } else if (type === 2) {
      length = 1 + (tag >>> 2)
      offset = source[ip] | (source[ip + 1] << 8)
      ip += 2
    } else {
      length = 1 + (tag >>> 2)
      offset = source.readUInt32LE(ip)
      ip += 4
    }
    if (!offset || offset > op || op + length > out.length) throw new Error('Snappy copy 越界')
    const copyFrom = op - offset
    for (let i = 0; i < length; i++) out[op + i] = out[copyFrom + i]
    op += length
  }
  if (op !== out.length) throw new Error('Snappy 输出长度不一致')
  return out
}

function readHandle(buffer, start) {
  const offset = readVarint(buffer, start)
  const size = readVarint(buffer, offset.pos)
  return { offset: offset.value, size: size.value, pos: size.pos }
}

function blockEntries(block) {
  if (block.length < 4) throw new Error('LevelDB block 过短')
  const restartCount = block.readUInt32LE(block.length - 4)
  let pos = 0
  const limit = block.length - 4 - restartCount * 4
  if (limit < 0) throw new Error('LevelDB block 尾表无效')
  let previousKey = Buffer.alloc(0)
  const entries = []
  while (pos < limit) {
    const shared = readVarint(block, pos)
    const extra = readVarint(block, shared.pos)
    const value = readVarint(block, extra.pos)
    pos = value.pos + extra.value + value.value
    if (pos > limit || shared.value > previousKey.length) throw new Error('LevelDB block entry 无效')
    const key = Buffer.concat([previousKey.subarray(0, shared.value), block.subarray(value.pos, value.pos + extra.value)])
    previousKey = key
    entries.push([key, block.subarray(value.pos + extra.value, value.pos + extra.value + value.value)])
  }
  return entries
}

function readTableBlock(file, handle) {
  const end = handle.offset + handle.size
  if (handle.offset < 0 || handle.size < 0 || end + 5 > file.length) throw new Error('LevelDB block 越界')
  const content = file.subarray(handle.offset, end)
  const type = file[end]
  if (type === 0) return content
  if (type === 1) return snappyDecompress(content)
  throw new Error(`不支持的 LevelDB block 压缩类型 ${type}`)
}

/** 返回一个 .ldb 文件中解压后的全部 data block。 */
export function ldbDataBlocks(file) {
  if (file.length < 48) return []
  const footer = file.subarray(file.length - 48)
  const meta = readHandle(footer, 0)
  const index = readHandle(footer, meta.pos)
  if (!index.size || index.pos >= 40) return []
  const indexBlock = readTableBlock(file, index)
  const blocks = []
  for (const [, value] of blockEntries(indexBlock)) {
    const handle = readHandle(value, 0)
    blocks.push(readTableBlock(file, handle))
  }
  return blocks
}

function jsonArrayEnd(text, start) {
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** 从 Local Storage 原始文本中取 uuid 最大的播放记录（客户端本地序号单调递增）。 */
export function currentLessonFromHistoryText(text) {
  const source = String(text || '')
  const marker = '[{"type":"ugc"'
  let from = 0
  let best = null
  while (true) {
    const start = source.indexOf(marker, from)
    if (start < 0) break
    const end = jsonArrayEnd(source, start)
    if (end < 0) {
      from = start + marker.length
      continue
    }
    let parsed = false
    try {
      const records = JSON.parse(source.slice(start, end + 1))
      parsed = true
      for (const record of records) {
        const uuid = Number(record?.uuid)
        const page = Number(record?.page)
        if (!Number.isFinite(uuid) || !Number.isInteger(page) || page < 1) continue
        if (!/^BV[0-9A-Za-z]{10}$/.test(String(record?.bvid || ''))) continue
        if (!best || uuid > best.uuid) {
          best = { bvid: String(record.bvid), cid: String(record.cid || ''), page, uuid }
        }
      }
    } catch { /* 被截断或不是 JSON 的块不影响其他块 */ }
    from = parsed ? end + 1 : start + marker.length
  }
  return best
}

/** 把从客户端本机记录读到的分 P 合并到当前窗口观察，不改动其他窗口或历史。 */
export function applyClientLesson(obs, lesson) {
  if (!obs || !lesson?.bvid || !Number.isInteger(Number(lesson.page)) || Number(lesson.page) < 1) return obs
  const page = Number(lesson.page)
  if (obs.bvid === lesson.bvid) obs.page = page
  if (Array.isArray(obs.candidates)) {
    for (const candidate of obs.candidates) {
      if (candidate?.bvid === lesson.bvid) candidate.page = page
    }
  }
  return obs
}

/**
 * 读取当前 B 站客户端最近播放项。目录不可用、文件锁定或格式不认识时返回 null，
 * 上层仍会使用旧的分 P 标识逻辑，不会因为这层增强而阻塞窗口观察。
 */
export function readBilibiliClientLesson() {
  const appData = process.env.APPDATA || ''
  const dir = join(appData, 'bilibili', 'Local Storage', 'leveldb')
  let files
  try {
    files = readdirSync(dir).filter((name) => name.endsWith('.ldb') || name.endsWith('.log'))
      .map((name) => {
        const full = join(dir, name)
        try { return { name, full, modifiedAt: statSync(full).mtimeMs, size: statSync(full).size } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
  } catch { return null }
  let best = null
  for (const file of files) {
    // 当前写日志和压缩表一般只有几千到几百 KB；防止异常大文件拖慢每次轮询。
    if (file.size > 32 * 1024 * 1024) continue
    let buffer
    try { buffer = readFileSync(file.full) } catch { continue }
    const texts = []
    if (file.name.endsWith('.log')) {
      texts.push(buffer.toString('utf8'))
    } else {
      try { for (const block of ldbDataBlocks(buffer)) texts.push(block.toString('utf8')) } catch { /* 尝试下一个文件 */ }
    }
    for (const text of texts) {
      const record = currentLessonFromHistoryText(text)
      if (record && (!best || record.uuid > best.uuid)) best = record
    }
  }
  return best
}
