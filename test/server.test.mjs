import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { get as httpGet } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../server/index.mjs'
import { listRuns } from '../server/runs.mjs'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'strix-ui-'))
  const directory = join(root, 'runs')
  const run = join(directory, 'run 1')
  const assets = join(root, 'dist')
  await mkdir(run, { recursive: true })
  await mkdir(assets)
  await writeFile(join(assets, 'index.html'), '<html></html>')
  let app
  const restart = async () => {
    if (app) await new Promise(resolve => app.close(resolve))
    app = createApp(directory, assets)
    app.listen(0, '127.0.0.1')
    await once(app, 'listening')
  }
  await restart()
  t.after(async () => {
    await new Promise(resolve => app.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  const get = (url, options) => fetch(`http://127.0.0.1:${app.address().port}${url}`, options)
  return { directory, run, assets, get, restart }
}

test('the CLI listens on every IPv4 interface by default and accepts the addressed LAN host', async t => {
  const root = await mkdtemp(join(tmpdir(), 'strix-ui-bind-'))
  const directory = join(root, 'strix_runs')
  await mkdir(directory)
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const command = fileURLToPath(new URL('../server/index.mjs', import.meta.url))
  const child = spawn(process.execPath, [command, directory, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
    await rm(root, { recursive: true, force: true })
  })
  let output = ''
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server did not start: ' + output)), 8000)
    child.stdout.on('data', chunk => {
      output += chunk
      if (output.includes(`Listening 0.0.0.0:${port}`)) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.stderr.on('data', chunk => { output += chunk })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error('Server exited with ' + code + ': ' + output))
    })
  })
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/runs`)).status, 200)
  const addresses = Object.values(networkInterfaces()).flat()
  const lan = addresses.find(address => address?.family === 'IPv4' && !address.internal)?.address
  if (!lan && process.platform === 'linux') {
    const expected = `00000000:${port.toString(16).toUpperCase().padStart(4, '0')}`
    const sockets = (await readFile('/proc/net/tcp', 'utf8')).split('\n')
    assert.ok(sockets.some(line => line.includes(expected) && /\s0A\s/.test(line)))
  }
  if (lan) {
    const url = `http://${lan}:${port}/api/runs`
    const withHeaders = headers => new Promise((resolve, reject) => {
      const request = httpGet(url, { headers }, response => {
        response.resume()
        response.once('end', () => resolve(response.statusCode))
      })
      request.once('error', reject)
    })
    assert.equal((await fetch(url)).status, 200)
    assert.equal(await withHeaders({ Host: `unrelated.example:${port}` }), 403)
    assert.equal(await withHeaders({ Host: `127.0.0.1:${port}` }), 403)
    assert.equal(await withHeaders({ 'Sec-Fetch-Site': 'cross-site' }), 403)
  }
})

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
  assert.deepEqual(item.coverage, { surfacesReviewed: null, gaps: null, complete: null })
  assert.deepEqual(item.findings, [])
  await writeFile(join(run, 'vulnerabilities.json'), JSON.stringify([{
    id: 'vuln-1', title: 'Example', severity: 'Low', timestamp: '2026-02-01 00:01:00 UTC',
    cvss: 2.1, cwe: 'CWE-79', confidence: 'HIGH', fix_effort: 'low',
    method: 'get', finding_class: 'dynamic', agent_id: 'agent-1', fingerprint: 'stable-1',
    description: 'Not part of the index',
  }]))
  await writeFile(join(run, 'coverage.json'), JSON.stringify({
    summary: { surfaces_reviewed: 12, gaps: 3 }, completeness: { complete: true },
  }))
  const { runs } = await list()
  assert.deepEqual(runs[0].findings, [{
    id: 'vuln-1', title: 'Example', severity: 'low', timestamp: '2026-02-01T00:01:00.000Z',
    cvss: 2.1, target: '', endpoint: '', cwe: 'CWE-79', confidence: 'high',
    fixEffort: 'low', method: 'GET', findingClass: 'dynamic', agentId: 'agent-1',
    fingerprint: 'stable-1',
  }])
  assert.deepEqual(runs[0].coverage, { surfacesReviewed: 12, gaps: 3, complete: true })
  assert.deepEqual(runs[0].files.map(f => f.path), ['coverage.json', 'run.json', 'vulnerabilities.json'])
})

test('indexes large usage histories and finding bodies without dropping rows or changing source files', async t => {
  const { run, get } = await setup(t)
  const detail = 'x'.repeat(2 * 1024 * 1024)
  const title = 'A'.repeat(65_536) + ' ✓'
  const entries = [
    { id: 'first', description: detail, title, cvss: 5, target: 'example.org', severity: 'Medium',
      cwe: 'CWE-89', confidence: 'high', fix_effort: 'medium', agent_id: 'agent-large' },
    { description: 'No title' },
    { id: 'last', endpoint: '/example', timestamp: '2026-01-01 10:00:00 UTC' },
  ]
  await writeFile(join(run, 'run.json'), JSON.stringify({
    llm_usage: { request_usage_entries: [{ body: detail }], requests: 123, total_tokens: 456, observed_cost: 7.89 },
    status: 'running', run_name: 'Large scan', scan_mode: 'deep',
    targets_info: ['first', { original: 'second' }, { details: { target_url: 'third' } }],
    scan_results: { executive_summary: '', technical_analysis: detail },
  }))
  await writeFile(join(run, 'coverage.json'), JSON.stringify({
    summary: { surfaces_reviewed: 81, gaps: 4 }, completeness: { complete: false },
    entries: [{ body: detail }],
  }))
  for (const data of [entries, { vulnerabilities: entries }]) {
    const original = JSON.stringify(data)
    await writeFile(join(run, 'vulnerabilities.json'), original)
    const { runs: [result] } = await (await get('/api/runs')).json()
    assert.deepEqual(result.warnings, [])
    assert.equal(result.name, 'Large scan')
    assert.equal(result.mode, 'deep')
    assert.equal(result.status, 'running')
    assert.equal(result.hasSummary, true)
    assert.deepEqual(result.targets, ['first', 'second', 'third'])
    assert.deepEqual(result.usage, { requests: 123, tokens: 456, cost: 7.89 })
    assert.deepEqual(result.findings.map(f => f.id), ['first', 'vuln-0002', 'last'])
    assert.equal(result.findings[0].title, title)
    assert.equal(result.findings[0].cvss, 5)
    assert.equal(result.findings[0].severity, 'medium')
    assert.equal(result.findings[0].cwe, 'CWE-89')
    assert.equal(result.findings[0].confidence, 'high')
    assert.equal(result.findings[0].fixEffort, 'medium')
    assert.equal(result.findings[0].agentId, 'agent-large')
    assert.deepEqual(result.coverage, { surfacesReviewed: 81, gaps: 4, complete: false })
    assert.equal(result.findings[2].timestamp, '2026-01-01T10:00:00.000Z')
    assert.equal(result.findings[2].endpoint, '/example')
    const source = await get('/api/file?run=run+1&path=vulnerabilities.json')
    assert.equal(await source.text(), original)
  }
})

test('reuses indexed findings after a log append and invalidates them after a metadata edit', async t => {
  const { run, directory } = await setup(t)
  const path = join(run, 'vulnerabilities.json')
  await writeFile(path, '[{"id":"first"}]')
  const initial = await listRuns(directory)
  await appendFile(join(run, 'strix.log'), 'update')
  const refreshed = await listRuns(directory, initial.runs)
  assert.equal(refreshed.runs[0].findings, initial.runs[0].findings)
  assert.equal(refreshed.runs[0].files.find(f => f.path === 'strix.log').size, 6)
  await writeFile(path, '[{"id":"first"},{"id":"last"}]')
  const changed = await listRuns(directory, refreshed.runs)
  assert.equal(changed.runs[0].findings.length, 2)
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

test('streams legacy CSV over chunk boundaries and preserves quoted newlines', async t => {
  const { run, get } = await setup(t)
  const rows = Array.from({ length: 2500 }, (_, i) => i + ',"Example, ""' + i + '""\nsecond line",low')
  await writeFile(join(run, 'vulnerabilities.csv'), 'id,title,severity\n' + rows.join('\n'))
  const { runs: [item] } = await (await get('/api/runs')).json()
  assert.deepEqual(item.warnings, [])
  assert.equal(item.findings.length, rows.length)
  assert.equal(item.findings.at(-1).title, 'Example, "2499"\nsecond line')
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

test('streams complete oversized message pages and handles empty responses', async t => {
  const { run, get } = await setup(t)
  const state = join(run, '.state')
  await mkdir(state)
  const db = new DatabaseSync(join(state, 'agents.db'))
  db.exec('CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, session_id TEXT, message_data TEXT, created_at TEXT)')
  const insert = db.prepare("INSERT INTO agent_messages VALUES (?, 'A', ?, '')")
  const body = '✓'.repeat(128 * 1024)
  for (let i = 0; i < 8; i++) insert.run(i, body + i)
  db.close()
  const url = '/api/table?run=run+1&path=.state/agents.db&table=agent_messages'
  assert.equal((await get(url, { method: 'HEAD' })).status, 200)
  const page = await (await get(url + '&offset=1&limit=7')).json()
  assert.equal(page.total, 8)
  assert.equal(page.rows.length, 7)
  for (const row of page.rows) assert.equal(row.message_data, body + row.id)
  assert.deepEqual((await (await get(url + '&offset=8')).json()).rows, [])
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

const statusPath = '/api/runs/run%201/status'
const logPath = '/api/runs/run%201/log'
const follow = ({ nextOffset, fileId }) => logPath + '?' + new URLSearchParams({ offset: nextOffset, fileId })

test('reports recorded progress, terminal failure, and report availability independently', async t => {
  const { run, get } = await setup(t)
  const status = async () => (await get(statusPath)).json()
  const save = data => writeFile(join(run, 'run.json'), JSON.stringify(data))
  const start = '2026-04-01T12:00:00.000Z'
  await save({ status: 'running', start_time: start })
  await writeFile(join(run, 'vulnerabilities.json'), '[{"id":"1"},{"id":"2"}]')
  const running = await status()
  assert.deepEqual(running, {
    id: 'run 1', status: 'running', completed: false, finished: false,
    startTime: start, endTime: null, lastUpdated: new Date(running.lastUpdated).toISOString(),
    findings: 2, hasReport: false, warnings: [],
  })
  await save({ status: 'failed' })
  const failed = await status()
  assert.equal(failed.finished, true)
  assert.equal(failed.completed, false)
  await save({ status: 'completed', end_time: '2026-04-01T12:02:00Z' })
  await writeFile(join(run, 'penetration_test_report.md'), '# Report')
  const completed = await status()
  assert.equal(completed.endTime, '2026-04-01T12:02:00.000Z')
  assert.ok(completed.hasReport && completed.completed && completed.finished)
})

test('tails complete lines and resumes partial lines after the viewer restarts', async t => {
  const { run, get, restart } = await setup(t)
  const path = join(run, 'strix.log')
  assert.equal((await get(logPath)).status, 404)
  await writeFile(path, '')
  assert.equal((await (await get(logPath)).json()).nextOffset, 0)
  const prefix = 'x'.repeat(65536) + '\n'
  await writeFile(path, prefix + 'first\npart')
  const initial = await (await get(logPath)).json()
  assert.equal(initial.text, 'first\npart')
  assert.equal(initial.offset, prefix.length)
  assert.equal(initial.nextOffset, initial.size)
  assert.equal(initial.reset, false)
  assert.equal(initial.modified, new Date(initial.modified).toISOString())
  const added = 'ial\n✓\n'
  await appendFile(path, added)
  await restart()
  const more = await (await get(follow(initial))).json()
  assert.equal(more.text, added)
  assert.equal(more.offset, initial.nextOffset)
  assert.equal(more.nextOffset, initial.nextOffset + Buffer.byteLength(added))
  assert.equal(more.fileId, initial.fileId)
  assert.equal((await (await get(follow(more))).json()).text, '')
})

test('avoids splitting UTF-8 characters at the byte limit or between writes', async t => {
  const { run, get } = await setup(t)
  const path = join(run, 'strix.log')
  const prefix = 'x'.repeat(65535)
  const symbol = Buffer.from('🌙')
  await writeFile(path, prefix + '🌙')
  await appendFile(path, symbol.subarray(0, 2))
  const first = await (await get(logPath + '?offset=0')).json()
  assert.equal(first.text, prefix)
  assert.equal(first.nextOffset, prefix.length)
  const second = await (await get(follow(first))).json()
  assert.equal(second.text, '🌙')
  assert.equal(second.nextOffset, second.size - 2)
  await appendFile(path, symbol.subarray(2))
  const third = await (await get(follow(second))).json()
  assert.equal(third.text, '🌙')
  assert.equal(third.nextOffset, third.size)
})

test('resets log cursors when a file is truncated or replaced', async t => {
  const { run, get } = await setup(t)
  const path = join(run, 'strix.log')
  await writeFile(path, 'original log')
  const first = await (await get(logPath)).json()
  await writeFile(path, 'new')
  const shorter = await (await get(follow(first))).json()
  assert.equal(shorter.reset, true)
  assert.equal(shorter.text, 'new')
  await rename(path, path + '.1')
  await writeFile(path, 'replacement')
  const replaced = await (await get(follow(shorter))).json()
  assert.equal(replaced.reset, true)
  assert.notEqual(replaced.fileId, shorter.fileId)
  assert.equal(replaced.text, 'replacement')
})

test('rejects invalid cursors, encoded separators, and symlinked progress files', async t => {
  const { directory, run, get, assets } = await setup(t)
  await symlink(assets, join(directory, 'other'))
  await symlink(join(assets, 'index.html'), join(run, 'strix.log'))
  for (const endpoint of ['log', 'status']) {
    assert.equal((await get('/api/runs/other/' + endpoint)).status, 404)
    assert.equal((await get('/api/runs/..%2Fdist/' + endpoint)).status, 400)
    assert.equal((await get('/api/runs/missing/' + endpoint)).status, 404)
  }
  assert.equal((await get(logPath)).status, 404)
  for (const offset of ['', '-1', 'NaN', '3.5', '9007199254740992']) {
    assert.equal((await get(logPath + '?offset=' + offset)).status, 400)
  }
})
