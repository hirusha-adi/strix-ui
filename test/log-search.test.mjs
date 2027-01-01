import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readLogSearch } from '../server/log-search.mjs'

async function fixture(t, text) {
  const directory = await mkdtemp(join(tmpdir(), 'strix-log-search-'))
  const run = join(directory, 'scan-one')
  await mkdir(run)
  await writeFile(join(run, 'strix.log'), text)
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, run }
}

const search = (directory, params = {}) => readLogSearch(directory, 'scan-one', new URLSearchParams(params))

test('searches the entire log with byte cursors and neighboring lines', async t => {
  const filler = Array.from({ length: 1800 }, (_, i) =>
    `2027-01-01 12:00:01.000 DEBUG filler ${i} ${'x'.repeat(100)}\n`).join('')
  const text = [
    '2027-01-01 12:00:00.000 INFO first needle\n',
    '2027-01-01 12:00:00.100 DEBUG neighbor\n',
    filler,
    '2027-01-01 12:00:02.000 WARNING second NEEDLE\n',
    '2027-01-01 12:00:02.100 INFO after second\n',
    '2027-01-01 12:00:03.000 ERROR third needle\n',
    '2027-01-01 12:00:03.100 INFO after third\n',
  ].join('')
  const { directory } = await fixture(t, text)
  const first = await search(directory, { q: 'needle', limit: '2' })
  assert.equal(first.results.length, 2)
  assert.equal(first.results[0].offset, 0)
  assert.equal(first.results[0].level, 'INFO')
  assert.equal(first.results[0].after[0].snippet.includes('neighbor'), true)
  assert.equal(first.results[1].level, 'WARNING')
  assert.equal(first.results[1].before.at(-1).snippet.includes('filler'), true)
  assert.equal(first.hasMore, true)
  assert.ok(first.results[1].offset > 64 * 1024)
  const second = await search(directory, {
    q: 'needle', limit: '2', offset: String(first.nextOffset), fileId: first.fileId,
  })
  assert.equal(second.results.length, 1)
  assert.equal(second.results[0].level, 'ERROR')
  assert.equal(second.results[0].before.at(-1).snippet.includes('after second'), true)
  assert.equal(second.hasMore, false)
  assert.equal(second.nextOffset, null)
  assert.equal(second.size, Buffer.byteLength(text))
})

test('filters by level and local log time', async t => {
  const { directory } = await fixture(t, [
    '2027-01-01 12:00:00.000 INFO check alpha\n',
    '2027-01-01 12:00:01.000 ERROR check bravo\n',
    '2027-01-01 12:00:02.000 ERROR check charlie\n',
    'undated check\n',
  ].join(''))
  const from = new Date('2027-01-01T12:00:01').toISOString()
  const to = new Date('2027-01-01T12:00:01').toISOString()
  const result = await search(directory, { q: 'check', level: 'ERROR', from, to })
  assert.equal(result.results.length, 1)
  assert.match(result.results[0].snippet, /bravo/)
  assert.equal(result.results[0].timestamp, '2027-01-01 12:00:01.000')
})

test('finds a match deep inside one very long line without retaining it all', async t => {
  const text = '2027-01-01 12:00:00.000 INFO ' + 'a'.repeat(250_000) + 'deep-token' + 'b'.repeat(100_000) + '\n'
  const { directory } = await fixture(t, text)
  const result = await search(directory, { q: 'deep-token' })
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].truncated, true)
  assert.match(result.results[0].snippet, /deep-token/)
  assert.equal(result.results[0].endOffset, Buffer.byteLength(text))
})

test('preserves UTF-8 matches split across read chunks and byte offsets', async t => {
  const prefix = '2027-01-01 12:00:00.000 INFO '
  const first = prefix + 'a'.repeat(64 * 1024 - Buffer.byteLength(prefix) - 2) + '🎯Needle\n'
  const second = '2027-01-01 12:00:01.000 INFO 🎯needle again\n'
  const { directory } = await fixture(t, first + second)
  const page = await search(directory, { q: '🎯needle', limit: '1' })
  assert.equal(page.results.length, 1)
  assert.match(page.results[0].snippet, /🎯Needle/)
  assert.equal(page.nextOffset, Buffer.byteLength(first))
  const next = await search(directory, {
    q: '🎯needle', offset: String(page.nextOffset), limit: '1', fileId: page.fileId,
  })
  assert.equal(next.results[0].offset, Buffer.byteLength(first))
  assert.match(next.results[0].snippet, /🎯needle again/)
})

test('rejects invalid filters, stale cursors, and unsafe run paths', async t => {
  const { directory, run } = await fixture(t, '2027-01-01 12:00:00.000 INFO hello\n')
  await assert.rejects(() => search(directory, { limit: '0' }), error => error.status === 400)
  await assert.rejects(() => search(directory, { offset: '-1' }), error => error.status === 400)
  await assert.rejects(() => search(directory, { level: 'anything' }), error => error.status === 400)
  await assert.rejects(() => search(directory, { from: 'yesterday' }), error => error.status === 400)
  await assert.rejects(() => readLogSearch(directory, '../scan-one', new URLSearchParams()), error => error.status === 400)
  const first = await search(directory)
  await writeFile(join(run, 'replacement.log'), '2027-01-01 12:00:00.000 INFO changed\n')
  await rename(join(run, 'replacement.log'), join(run, 'strix.log'))
  await assert.rejects(() => search(directory, { fileId: first.fileId, offset: '1' }), error => error.status === 409)
  await assert.rejects(() => search(directory, { offset: '999999' }), error => error.status === 409)
  const other = join(directory, 'other')
  await writeFile(other, 'outside')
  await rm(join(run, 'strix.log'))
  await symlink(other, join(run, 'strix.log'))
  await assert.rejects(() => search(directory), error => ['ELOOP', 'EINVAL'].includes(error.code) || error.status === 404)
})
