import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { readAgentTimeline } from '../server/agents.mjs'

async function setup(t, rows = []) {
  const directory = await mkdtemp(join(tmpdir(), 'strix-agents-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const state = join(directory, 'run', '.state')
  await mkdir(state, { recursive: true })
  await writeFile(join(state, 'agents.json'), JSON.stringify({
    names: { a: 'Coordinator', b: 'Reviewer' }, statuses: { a: 'waiting', b: 'completed' }, parent_of: { b: 'a' },
  }))
  const db = new DatabaseSync(join(state, 'agents.db'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, session_id TEXT, message_data TEXT, created_at TEXT)')
  const insert = db.prepare("INSERT INTO agent_messages VALUES (NULL, ?, ?, '2026-01-01 00:00:00')")
  for (const [session, message] of rows) insert.run(session, typeof message === 'string' ? message : JSON.stringify(message))
  db.close()
  return { directory, state, read: params => readAgentTimeline(directory, 'run', new URLSearchParams(params)) }
}

test('agent timeline resolves metadata, filters messages, orders and paginates results', async t => {
  const { read, state } = await setup(t, [
    ['a', { role: 'user', content: 'A first message' }],
    ['b', { type: 'message', role: 'assistant', content: [{ text: 'Reviewer note' }] }],
    ['b', { type: 'function_call', name: 'sample', arguments: '{"label":"foo_100%"}' }],
    ['b', { type: 'function_call_output', output: 'Example response' }],
    ['a', 'partial row'],
  ])
  const page = await read({ agent: 'b', limit: 2, offset: 1 })
  assert.deepEqual(page.agent, { id: 'b', name: 'Reviewer', status: 'completed', parentId: 'a' })
  assert.equal(page.total, 3)
  assert.deepEqual(page.events.map(row => row.id), [3, 2])
  assert.equal(page.events[1].text, 'Reviewer note')
  assert.equal((await read({ q: 'REVIEWER', type: 'message' })).total, 1)
  assert.equal((await read({ q: '%' })).events[0].name, 'sample')
  assert.equal((await read({ type: 'function_call_output', agent: 'b' })).events[0].text, 'Example response')
  assert.equal((await read({ order: 'asc' })).events[0].text, 'A first message')
  assert.equal((await read({})).events[0].text, 'partial row')
  assert.equal((await read({ agent: "a' OR 1=1" })).total, 0)
  assert.deepEqual((await readdir(state)).sort(), ['agents.db', 'agents.json'])
})

test('bounded previews keep full search and Unicode-safe navigation through a large message', async t => {
  const body = '🌙'.repeat(70000) + ' search result'
  const { read } = await setup(t, [['a', { type: 'message', content: body }]])
  const row = (await read({ q: 'result' })).events[0]
  assert.ok(row.truncated)
  assert.ok(Array.from(row.text).length <= 4096)
  assert.equal(row.length, Array.from(body).length)
  assert.ok((await read({ event: row.id, start: row.matchStart })).events[0].text.includes('result'))
  let combined = ''
  for (let start = 0; start < row.length;) {
    const page = await read({ event: row.id, start })
    combined += page.events[0].text
    start += page.size
  }
  assert.equal(combined, body)
})

test('timeline validates paging, skips symlinked metadata and refuses linked databases', async t => {
  const { read, directory, state } = await setup(t, [['a', { content: 'available' }]])
  for (const params of [{ limit: 51 }, { limit: 0 }, { offset: -1 }, { order: 'other' },
    { q: 'x'.repeat(257) }, { start: 12 }, { event: '1x' }, { type: 'other' }]) {
    await assert.rejects(read(params), { status: 400 })
  }
  await assert.rejects(readAgentTimeline(directory, '../run', new URLSearchParams()), { status: 400 })
  await rm(join(state, 'agents.json'))
  await writeFile(join(directory, 'other.json'), '{"names":{"a":"external"}}')
  await symlink(join(directory, 'other.json'), join(state, 'agents.json'))
  assert.equal((await read({ agent: 'a' })).agent.name, 'a')
  await rm(join(state, 'agents.db'))
  await symlink(join(directory, 'other.json'), join(state, 'agents.db'))
  await assert.rejects(read({}), { code: 'ELOOP' })
})
