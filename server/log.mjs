import { invalid, openFile } from './runs.mjs'

const windowSize = 64 * 1024
const continuation = byte => (byte & 0xc0) === 0x80

// The next read retries any UTF-8 sequence split by the byte limit or by an
// in-progress write. Keep byte offsets independent of JavaScript string length.
function completeEnd(bytes) {
  let i = bytes.length - 1
  while (i > 0 && continuation(bytes[i]) && bytes.length - i < 4) i--
  const lead = bytes[i]
  if (lead >= 0xc2 && lead <= 0xf4) {
    const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    if (bytes.length - i < width) return i
  }
  return bytes.length
}

export async function readLog(directory, id, params) {
  const input = params.get('offset')
  const cursor = Number(input)
  if (input !== null && (!/^\d+$/.test(input) || !Number.isSafeInteger(cursor))) {
    throw invalid('Expected a non-negative byte offset')
  }
  const file = await openFile(directory, `${id}/strix.log`)
  try {
    const stat = await file.stat({ bigint: true })
    const fileId = `${stat.dev}-${stat.ino}-${stat.birthtimeNs}`
    const size = Number(stat.size)
    const reset = cursor > size || (params.has('fileId') && params.get('fileId') !== fileId)
    const tail = input === null || reset
    const start = tail ? Math.max(0, size - windowSize) : cursor
    // One byte of lookbehind distinguishes a line break from a partial line.
    const lookbehind = tail && start > 0 ? 1 : 0
    const buffer = Buffer.alloc(Math.min(size - start, windowSize) + lookbehind)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start - lookbehind)
    const data = buffer.subarray(lookbehind, bytesRead)
    let skip = 0
    if (lookbehind && buffer[0] !== 10) {
      const newline = data.indexOf(10)
      if (newline !== -1 && newline < data.length - 1) skip = newline + 1
    }
    // A single oversized line may span the whole tail window.
    while (continuation(data[skip])) skip++
    const end = completeEnd(data)
    return {
      text: data.toString('utf8', skip, end),
      offset: start + skip, nextOffset: start + end,
      size, fileId, reset, modified: stat.mtime.toISOString(),
    }
  } finally {
    await file.close()
  }
}
