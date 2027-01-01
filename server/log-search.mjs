import { invalid, openFile } from './runs.mjs'

const chunkBytes = 64 * 1024
const lookbehindBytes = 64 * 1024
const previewChars = 1200
const contextChars = 300
const surroundingLines = 2
const levels = new Set(['TRACE', 'DEBUG', 'INFO', 'SUCCESS', 'WARN', 'WARNING', 'ERROR', 'CRITICAL'])

function integer(value, name, fallback, maximum) {
  if (value === null) return fallback
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) {
    throw invalid(`Invalid ${name}`)
  }
  return Number(value)
}

function timeFilter(value, name) {
  if (value === null || value === '') return null
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw invalid(`Expected an ISO timestamp for ${name}`)
  }
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw invalid(`Invalid ${name} timestamp`)
  return time
}

function lineAccumulator(needle) {
  const decoder = new TextDecoder()
  let preview = ''
  let characters = 0
  let tail = ''
  let matched = !needle
  let excerpt = ''
  let excerptNeeds = 0

  function addText(text) {
    characters += text.length
    if (preview.length < previewChars) preview += text.slice(0, previewChars - preview.length)
    if (!needle) return
    if (matched) {
      if (excerptNeeds) {
        const part = text.slice(0, excerptNeeds)
        excerpt += part
        excerptNeeds -= part.length
      }
      return
    }
    const combined = tail + text
    const index = combined.toLowerCase().indexOf(needle)
    if (index >= 0) {
      matched = true
      const end = index + needle.length + 120
      excerpt = combined.slice(Math.max(0, index - 120), end)
      excerptNeeds = Math.max(0, end - combined.length)
    }
    tail = combined.slice(-Math.max(needle.length + 120, 160))
  }

  return {
    add(bytes) { addText(decoder.decode(bytes, { stream: true })) },
    finish(offset, endOffset) {
      addText(decoder.decode())
      const header = preview.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}[.,]\d+)\s+([A-Z]+)\b/)
      const timestamp = header ? `${header[1]} ${header[2]}` : null
      const time = header ? Date.parse(`${header[1]}T${header[2].replace(',', '.')}`) : NaN
      const level = header?.[3] ?? null
      const truncated = characters > previewChars
      const matchBeyondPreview = matched && needle && !preview.toLowerCase().includes(needle)
      const snippet = matchBeyondPreview ? '…' + excerpt + '…' : preview + (truncated ? '…' : '')
      return { offset, endOffset, timestamp, time, level, snippet, truncated, matched }
    },
  }
}

async function* lines(file, start, size, needle) {
  if (start >= size) return
  const stream = file.createReadStream({ start, end: size - 1, highWaterMark: chunkBytes, autoClose: false })
  let cursor = start
  let lineStart = start
  let current = lineAccumulator(needle)
  for await (const chunk of stream) {
    let from = 0
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from)
      if (newline < 0) break
      current.add(chunk.subarray(from, newline))
      cursor += newline - from + 1
      yield current.finish(lineStart, cursor)
      lineStart = cursor
      current = lineAccumulator(needle)
      from = newline + 1
    }
    if (from < chunk.length) {
      current.add(chunk.subarray(from))
      cursor += chunk.length - from
    }
  }
  if (cursor > lineStart) yield current.finish(lineStart, cursor)
}

function context(line) {
  return { offset: line.offset, snippet: line.snippet.slice(0, contextChars) +
    (line.snippet.length > contextChars ? '…' : '') }
}

export async function readLogSearch(directory, runId, params) {
  if (!runId || runId.startsWith('.') || /[/\\\0:]/.test(runId)) throw invalid('Invalid run ID')
  const query = params.get('q') ?? ''
  if (query.length > 256 || /[\x00-\x1f\x7f]/.test(query)) throw invalid('Search text must be at most 256 characters on one line')
  const needle = query.toLowerCase()
  const level = (params.get('level') ?? '').toUpperCase()
  if (level && !levels.has(level)) throw invalid('Invalid log level')
  const from = timeFilter(params.get('from'), 'from')
  const to = timeFilter(params.get('to'), 'to')
  if (from !== null && to !== null && from > to) throw invalid('From time must be before to time')
  const offset = integer(params.get('offset'), 'offset', 0, Number.MAX_SAFE_INTEGER)
  const limit = integer(params.get('limit'), 'limit', 50, 100)
  if (limit < 1) throw invalid('Limit must be between 1 and 100')

  const file = await openFile(directory, `${runId}/strix.log`)
  try {
    const stat = await file.stat({ bigint: true })
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('Log is too large to search', 413)
    const size = Number(stat.size)
    const fileId = `${stat.dev}-${stat.ino}-${stat.birthtimeNs}`
    if (params.has('fileId') && params.get('fileId') !== fileId) throw invalid('Log file changed; start the search again', 409)
    if (offset > size) throw invalid('Log was truncated; start the search again', 409)
    const scanStart = Math.max(0, offset - lookbehindBytes)
    let skipFirst = false
    if (scanStart) {
      const previous = Buffer.alloc(1)
      await file.read(previous, 0, 1, scanStart - 1)
      skipFirst = previous[0] !== 10
    }
    const results = []
    const awaitingContext = []
    const before = []
    let hasMore = false
    let scannedThrough = offset
    for await (const line of lines(file, scanStart, size, needle)) {
      if (skipFirst) { skipFirst = false; continue }
      scannedThrough = line.endOffset
      if (line.offset < offset && line.endOffset > offset) continue
      if (line.endOffset <= offset) {
        before.push(context(line))
        if (before.length > surroundingLines) before.shift()
        continue
      }
      const nearby = context(line)
      for (let index = awaitingContext.length - 1; index >= 0; index--) {
        const result = awaitingContext[index]
        result.after.push(nearby)
        if (result.after.length === surroundingLines) awaitingContext.splice(index, 1)
      }
      if (!hasMore) {
        const matches = line.matched && (!level || line.level === level) &&
          ((from === null && to === null) || (Number.isFinite(line.time) &&
            (from === null || line.time >= from) && (to === null || line.time <= to)))
        if (matches) {
          if (results.length === limit) hasMore = true
          else {
            const result = {
              offset: line.offset, endOffset: line.endOffset, timestamp: line.timestamp,
              level: line.level, snippet: line.snippet, truncated: line.truncated,
              before: before.slice(), after: [],
            }
            results.push(result)
            awaitingContext.push(result)
          }
        }
      }
      before.push(nearby)
      if (before.length > surroundingLines) before.shift()
      if (hasMore && !awaitingContext.length) break
    }
    return {
      results, nextOffset: hasMore ? results.at(-1).endOffset : null, hasMore,
      scannedThrough, size, fileId, modified: stat.mtime.toISOString(),
    }
  } finally {
    await file.close()
  }
}
