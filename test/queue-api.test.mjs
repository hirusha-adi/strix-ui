import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createApp } from '../server/index.mjs'
import { readQueue } from '../server/worker.mjs'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(read, matches, timeout = 12000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const value = await read()
    if (matches(value)) return value
    await pause(100)
  }
  throw new Error('Timed out waiting for scans to finish')
}

test('HTTP launch API keeps draining the queue after the server closes', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'strix-api-'))
  const directory = join(parent, 'strix_runs')
  await mkdir(directory)
  const kitty = join(parent, 'kitty')
  const strix = join(parent, 'strix')
  await writeFile(kitty, [
    '#!/usr/bin/env node',
    "const {spawn}=require('node:child_process')",
    "const fs=require('node:fs')",
    "const args=process.argv.slice(2)",
    "fs.appendFileSync(process.env.STRIX_UI_TEST_KITTY_LOG,JSON.stringify(args.slice(0,7))+'\\n')",
    "const at=args.indexOf(process.execPath)",
    "const child=spawn(process.execPath,args.slice(at+1),{cwd:args[args.indexOf('--directory')+1],env:process.env,detached:true,stdio:'ignore'})",
    'child.unref()',
  ].join('\n'))
  await writeFile(strix, [
    '#!/usr/bin/env node',
    "const fs=require('node:fs')",
    "const path=require('node:path')",
    "const target=process.argv.find(arg=>arg.startsWith('--target=')).slice(9)",
    "const root=path.join(process.cwd(),'strix_runs')",
    "const id=target+'-'+process.pid",
    "const run=path.join(root,id)",
    'fs.mkdirSync(run)',
    'const start_time=new Date().toISOString()',
    "const record=status=>({status,start_time,targets_info:[{original:target}],cwd:process.cwd(),args:process.argv.slice(2)})",
    "fs.writeFileSync(path.join(run,'run.json'),JSON.stringify(record('running')))",
    "fs.writeFileSync(path.join(run,'strix.log'),'Started '+target+'\\n')",
    "setTimeout(()=>{fs.writeFileSync(path.join(run,'run.json'),JSON.stringify(record('completed')));fs.appendFileSync(path.join(run,'strix.log'),'Done\\n');process.exit(2)},900)",
  ].join('\n'))
  await Promise.all([chmod(kitty, 0o755), chmod(strix, 0o755)])
  const previous = {
    STRIX_UI_KITTY_BIN: process.env.STRIX_UI_KITTY_BIN,
    STRIX_UI_STRIX_BIN: process.env.STRIX_UI_STRIX_BIN,
    STRIX_UI_TEST_KITTY_LOG: process.env.STRIX_UI_TEST_KITTY_LOG,
  }
  process.env.STRIX_UI_KITTY_BIN = kitty
  process.env.STRIX_UI_STRIX_BIN = strix
  process.env.STRIX_UI_TEST_KITTY_LOG = join(parent, 'kitty-args.jsonl')
  let app
  const start = async () => {
    app = createApp(directory)
    app.listen(0, '127.0.0.1')
    await once(app, 'listening')
    return `http://127.0.0.1:${app.address().port}`
  }
  const stop = async () => {
    if (app?.listening) await new Promise(resolve => app.close(resolve))
  }
  t.after(async () => {
    await stop()
    const queue = await readQueue(directory).catch(() => null)
    if (queue?.worker.pid) process.kill(queue.worker.pid, 'SIGTERM')
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await pause(600)
    await rm(parent, { recursive: true, force: true })
  })

  let base = await start()
  const api = async (path, method = 'GET', data) => {
    const response = await fetch(base + path, {
      method,
      headers: data ? { 'Content-Type': 'application/json' } : undefined,
      body: data ? JSON.stringify(data) : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await api('/api/settings')).body.maxConcurrent, 1)
  assert.equal((await api('/api/settings', 'PATCH', { maxConcurrent: 0 })).status, 400)
  assert.equal((await api('/api/jobs', 'POST', {
    target: 'invalid.test', baseCommand: 'strix -n; other-command',
  })).status, 400)
  assert.equal((await api('/api/queue')).body.jobs.length, 0)
  const external = join(directory, 'external-running')
  await mkdir(external)
  const externalStart = new Date().toISOString()
  await writeFile(join(external, 'run.json'), JSON.stringify({
    status: 'running', start_time: externalStart,
    targets_info: [{ original: 'external.test' }],
  }))
  assert.equal((await api('/api/settings', 'PATCH', { maxConcurrent: 2 })).body.maxConcurrent, 2)
  const baseCommand = 'strix -n --scan-mode quick --target={target}'
  const added = await api('/api/jobs', 'POST', {
    targets: ['first.test', 'second.test'], baseCommand,
    instructionPreset: 'three', customPrompt: 'Focus on login.',
  })
  assert.equal(added.status, 201)
  assert.equal(added.body.jobs.length, 2)
  assert.ok(added.body.jobs.every(job => job.baseCommand === baseCommand))
  assert.ok(added.body.jobs.every(job => job.instructionPreset === 'three' && job.customPrompt === 'Focus on login.'))
  const database = new DatabaseSync(join(parent, '.strix-ui-queue.sqlite'), { readOnly: true })
  assert.equal(database.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  assert.equal(database.prepare('SELECT count(*) AS count FROM jobs').get().count, 2)
  database.close()
  assert.equal((await api('/api/jobs')).body.jobs.length, 2)
  await pause(1200)
  const blocked = await api('/api/queue')
  assert.ok(blocked.body.jobs.every(job => job.status === 'queued'))
  assert.equal(blocked.body.safety.blocked, true)
  assert.ok(blocked.body.safety.activeRuns.some(run => run.id === 'external-running'))
  assert.deepEqual((await api('/api/runs/external-running/control')).body, {
    controllable: false, canInstruct: false, paused: false,
    instructionMode: 'unmanaged', instructionError: null, status: 'unmanaged',
  })
  assert.equal((await api('/api/runs/external-running/pause', 'POST')).status, 409)
  assert.equal((await api('/api/runs/external-running/instructions', 'POST', { prompt: 'Focus on auth.' })).status, 409)
  assert.equal((await api('/api/settings')).body.safety.blocked, true)
  await assert.rejects(() => readFile(join(parent, 'kitty-args.jsonl')), error => error.code === 'ENOENT')
  await writeFile(join(external, 'run.json'), JSON.stringify({
    status: 'completed', start_time: externalStart, end_time: new Date().toISOString(),
    targets_info: [{ original: 'external.test' }],
  }))
  const running = await until(() => api('/api/queue').then(response => response.body),
    queue => queue.jobs[0].status === 'running' && queue.jobs[1].status === 'queued')
  assert.equal(running.worker.running, true)
  const firstJob = await api('/api/jobs/' + running.jobs[0].id)
  assert.equal(firstJob.body.target, 'first.test')
  await stop()

  const finished = await until(() => readQueue(directory), queue =>
    queue.jobs.every(job => job.status === 'completed'))
  assert.ok(finished.jobs.every(job => job.runId && job.exitCode === 2))
  assert.ok(finished.jobs[0].endedAt <= finished.jobs[1].startedAt)
  for (const job of finished.jobs) {
    const record = JSON.parse(await readFile(join(directory, job.runId, 'run.json'), 'utf8'))
    assert.deepEqual(record.args, [
      '-n', '--scan-mode', 'quick', '--target=' + job.target,
      '--instruction', 'Use a maximum of three agents at a time.\n\nFocus on login.',
    ])
    assert.equal(record.cwd, parent)
  }
  const launches = (await readFile(join(parent, 'kitty-args.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(launches.length, 2)
  for (const args of launches) {
    assert.ok(args.includes('--detach'))
    assert.ok(!args.includes('--hold'))
    assert.equal(args[args.indexOf('--directory') + 1], parent)
  }

  base = await start()
  const resumed = await api('/api/queue')
  assert.equal(resumed.body.jobs.length, 2)
  const detail = await api('/api/jobs/' + finished.jobs[1].id)
  assert.equal(detail.body.progress.completed, true)
  const logs = await api('/api/runs/' + encodeURIComponent(finished.jobs[1].runId) + '/log')
  assert.match(logs.body.text, /Started second\.test\nDone\n/)
})
