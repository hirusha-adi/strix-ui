import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { once } from 'node:events'
import { createApp } from '../server/index.mjs'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'strix-ui-'))
  const directory = join(root, 'runs')
  const run = join(directory, 'run 1')
  const assets = join(root, 'dist')
  await mkdir(run, { recursive: true })
  await mkdir(assets)
  await writeFile(join(assets, 'index.html'), '<html></html>')
  const app = createApp(directory, assets)
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    await new Promise(resolve => app.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  const get = (url, options) => fetch(`http://127.0.0.1:${app.address().port}${url}`, options)
  return { directory, run, assets, get }
}

test('lists run summaries and picks up new results without a restart', async t => {
  const { directory, run, get } = await setup(t)
  await writeFile(join(run, 'run.json'), JSON.stringify({
    run_name: 'First run',
    start_time: '2026-02-01T01:00:00+01:00',
    status: 'running',
    scan_mode: 'deep',
    targets_info: [{ original: 'example.org' }, { details: { target_url: 'https://example.com' } }],
    llm_usage: { requests: 1, total_tokens: 35, cost: 0.02 },
  }))
  const list = async () => (await get('/api/runs')).json()
  const first = await list()
  assert.equal(first.directory, directory)
  const [item] = first.runs
  assert.equal(item.name, 'First run')
  assert.equal(item.startTime, '2026-02-01T00:00:00.000Z')
  assert.equal(item.endTime, null)
  assert.deepEqual(item.targets, ['example.org', 'https://example.com'])
  assert.deepEqual(item.usage, { requests: 1, tokens: 35, cost: 0.02 })
  assert.deepEqual(item.findings, [])
  await writeFile(join(run, 'vulnerabilities.json'), JSON.stringify([{
    id: 'vuln-1', title: 'Example', severity: 'Low', timestamp: '2026-02-01 00:01:00 UTC',
    cvss: 2.1, description: 'Not part of the index',
  }]))
  const { runs } = await list()
  assert.deepEqual(runs[0].findings, [{
    id: 'vuln-1', title: 'Example', severity: 'low', timestamp: '2026-02-01T00:01:00.000Z',
    cvss: 2.1, target: '', endpoint: '',
  }])
  assert.deepEqual(runs[0].files.map(f => f.path), ['run.json', 'vulnerabilities.json'])
})

test('handles incomplete JSON with Markdown and CSV fallbacks', async t => {
  const { run, get } = await setup(t)
  await writeFile(join(run, 'run.json'), '{')
  await writeFile(join(run, 'vulnerabilities.json'), '[{')
  await mkdir(join(run, 'vulnerabilities'))
  await writeFile(join(run, 'vulnerabilities', 'vuln-0001.md'),
    '# Finding\n\n**ID:** vuln-0001\n**Severity:** Medium\n**CVSS:** 5.8\n\n## Description')
  await writeFile(join(run, 'vulnerabilities.csv'),
    'id,title,severity\nvuln-0001,Finding,Medium\nvuln-0002,"Second, older",low')
  const { runs: [result] } = await (await get('/api/runs')).json()
  assert.equal(result.status, 'unknown')
  assert.equal(result.warnings.length, 2)
  assert.equal(result.findings.length, 2)
  assert.equal(result.findings[0].cvss, 5.8)
  assert.equal(result.findings[0].severity, 'medium')
  assert.equal(result.findings[1].title, 'Second, older')
})

test('serves UI assets separately and prevents execution of scan HTML', async t => {
  const { run, get } = await setup(t)
  const page = await get('/')
  assert.match(page.headers.get('content-type'), /^text\/html/)
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/)
  const name = 'report & notes.html'
  const body = '<h1>Untrusted HTML</h1>'
  await writeFile(join(run, name), body)
  const url = '/api/file?' + new URLSearchParams({ run: 'run 1', path: name })
  const preview = await get(url)
  assert.match(preview.headers.get('content-type'), /^text\/plain/)
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await preview.text(), body)
  const download = await get(url + '&download=1')
  assert.match(download.headers.get('content-disposition'), /^attachment;/)
  assert.equal(await download.text(), body)
  assert.equal((await get(url, { method: 'DELETE' })).status, 405)
})

test('rejects traversal and ignores symlinked runs, subdirectories and files', async t => {
  const { directory, run, assets, get } = await setup(t)
  await symlink(assets, join(directory, 'other'))
  await symlink(assets, join(run, 'subdir'))
  await symlink(join(assets, 'index.html'), join(run, 'link'))
  const { runs } = await (await get('/api/runs')).json()
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].files, [])
  for (const [id, path] of [
    ['..', 'dist/index.html'], ['other', 'index.html'], ['run 1', 'subdir/index.html'],
    ['run 1', 'link'], ['run 1', '../../dist/index.html'], ['run 1', '/index.html'],
  ]) {
    const response = await get('/api/file?' + new URLSearchParams({ run: id, path }))
    assert.ok([400, 404].includes(response.status))
  }
})

test('paginates only Strix agent tables, with no database side effects', async t => {
  const { run, get } = await setup(t)
  const state = join(run, '.state')
  await mkdir(state)
  const db = new DatabaseSync(join(state, 'agents.db'))
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, session_id TEXT, message_data TEXT, created_at TEXT);
    INSERT INTO agent_messages VALUES (1,'A','{}',''),(2,'B','{}',''),(3,'A','{}','');
  `)
  db.close()
  const url = '/api/table?run=run+1&path=.state/agents.db&table='
  const result = await (await get(url + 'agent_messages&session=A&offset=1&limit=1')).json()
  assert.equal(result.total, 2)
  assert.deepEqual(result.rows.map(row => row.id), [3])
  assert.equal((await get(url + 'sqlite_schema')).status, 400)
  assert.equal((await get(url + 'agent_messages&limit=-1')).status, 400)
  assert.deepEqual(await readdir(state), ['agents.db'])
})

test('refreshes changed runs and discards removed runs from the index', async t => {
  const { run, directory, get } = await setup(t)
  const read = async () => (await (await get('/api/runs')).json()).runs
  const save = data => writeFile(join(run, 'run.json'), JSON.stringify(data))
  await save({ status: 'running' })
  const initial = await read()
  assert.deepEqual(await read(), initial)
  assert.equal(initial[0].hasSummary, false)
  await save({ status: 'completed', scan_results: { executive_summary: 'All done' } })
  const [finished] = await read()
  assert.equal(finished.status, 'completed')
  assert.equal(finished.hasSummary, true)
  await rm(run, { recursive: true })
  assert.deepEqual(await read(), [])
  await mkdir(join(directory, 'new'))
  assert.equal((await read())[0].id, 'new')
})
