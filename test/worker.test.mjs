import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureWorker, parseBaseCommand, readQueue, sendCommand } from '../server/worker.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(read, predicate, timeout = 11000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const value = await read()
    if (predicate(value)) return value
    await wait(120)
  }
  throw Error('Timed out waiting for queue state.')
}
async function setup(t) {
  const parent = await mkdtemp(join(tmpdir(), 'strix-worker-'))
  const directory = join(parent, 'strix_runs')
  await mkdir(directory)
  const kitty = join(parent, 'kitty')
  const strix = join(parent, 'strix')
  await writeFile(kitty, [
    '#!/usr/bin/env node',
    "const {spawn}=require('node:child_process')",
    "const args=process.argv.slice(2)",
    "const cwd=args[args.indexOf('--directory')+1]",
    "const at=args.findIndex(x=>x===process.execPath)",
    "const child=spawn(process.execPath,args.slice(at+1),{cwd,env:process.env,detached:true,stdio:'ignore'})",
    "child.unref()",
  ].join('\n'))
  await writeFile(strix, [
    '#!/usr/bin/env node',
    "const fs=require('node:fs')",
    "const path=require('node:path')",
    "const argv=process.argv.slice(2)",
    "const attached=argv.find(x=>x.startsWith('--target='))",
    "const target=attached?attached.slice(9):argv[argv.indexOf('--target')+1]",
    "const root=path.join(process.cwd(),'strix_runs')",
    "const id=target.replace(/[^a-z0-9]/gi,'-')+'-'+process.pid",
    "const dir=path.join(root,id)",
    "fs.mkdirSync(dir)",
    "const started=new Date().toISOString()",
    "fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({status:'running',start_time:started,targets_info:[{original:target}],argv,cwd:process.cwd()}))",
    "fs.writeFileSync(path.join(dir,'strix.log'),'Started '+target+'\\n')",
    "setTimeout(()=>{",
    " fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({status:'completed',start_time:started,end_time:new Date().toISOString(),targets_info:[{original:target}],argv,cwd:process.cwd()}))",
    " fs.appendFileSync(path.join(dir,'strix.log'),'Finished\\n')",
    " process.exit(2)",
    "},700)",
  ].join('\n'))
  await chmod(kitty, 0o755)
  await chmod(strix, 0o755)
  const before = { ...process.env }
  process.env.STRIX_UI_KITTY_BIN = kitty
  process.env.STRIX_UI_STRIX_BIN = strix
  t.after(async () => {
    const queue = await readQueue(directory).catch(() => null)
    if (queue?.worker.pid) process.kill(queue.worker.pid, 'SIGTERM')
    Object.assign(process.env, before)
    await wait(600)
    await rm(parent, { recursive: true, force: true })
  })
  return { directory, parent }
}

test('detached manager starts one Kitty scan at a time and links generated run folders', async t => {
  const { directory, parent } = await setup(t)
  const empty = await readQueue(directory)
  assert.equal(empty.maxConcurrent, 1)
  assert.deepEqual(empty.jobs, [])
  const queued = await sendCommand(directory, { type: 'enqueue', targets: ['one.example', 'two.example', './local project'] })
  assert.equal(queued.jobs.length, 3)
  const running = await until(() => readQueue(directory), q => q.jobs.some(j => j.status === 'running'))
  assert.equal(running.jobs.filter(j => j.status === 'running').length, 1)
  assert.ok(running.jobs.filter(j => j.status === 'queued').length >= 1)
  assert.equal(running.worker.running, true)
  assert.equal(await readFile(join(directory, '.strix-ui', 'worker.lock', 'pid.json'), 'utf8').then(JSON.parse).then(v => v.pid), running.worker.pid)
  const ended = await until(() => readQueue(directory), q => q.jobs.every(j => j.status === 'completed'))
  assert.equal(ended.jobs.length, 3)
  assert.ok(ended.jobs.every(j => j.runId && j.exitCode === 2))
  for (const job of ended.jobs) {
    const record = JSON.parse(await readFile(join(directory, job.runId, 'run.json'), 'utf8'))
    assert.equal(record.targets_info[0].original, job.target)
    assert.equal(record.status, 'completed')
    assert.ok(job.startedAt && job.endedAt)
    assert.equal(job.error, null)
  }
  assert.ok(ended.jobs[0].endedAt <= ended.jobs[1].startedAt)
  assert.ok(ended.jobs[1].endedAt <= ended.jobs[2].startedAt)
  assert.equal(parent, join(directory, '..'))
})

test('reorders queued jobs, persists concurrency, and rejects invalid changes', async t => {
  const { directory } = await setup(t)
  await sendCommand(directory, { type: 'enqueue', targets: ['first.test', 'second.test', 'third.test'] })
  const waiting = await until(() => readQueue(directory), q => q.jobs.filter(j => j.status === 'queued').length === 2)
  const last = waiting.jobs.find(j => j.target === 'third.test')
  const moved = await sendCommand(directory, { type: 'move', id: last.id, toIndex: 0 })
  assert.equal(moved.jobs.find(j => j.target === 'third.test').position, 0)
  const removed = await sendCommand(directory, { type: 'remove', id: waiting.jobs.find(j => j.target === 'second.test').id })
  assert.equal(removed.jobs.length, 2)
  const settings = await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  assert.equal(settings.maxConcurrent, 2)
  await assert.rejects(() => sendCommand(directory, { type: 'settings', maxConcurrent: 0 }), e => e.status === 400)
  await assert.rejects(() => sendCommand(directory, { type: 'enqueue', targets: ['valid.test', 'bad\nvalue'] }), e => e.status === 400)
  const ended = await until(() => readQueue(directory), q => q.jobs.every(j => j.status === 'completed'))
  assert.equal(ended.jobs.length, 2)
  assert.equal(ended.maxConcurrent, 2)
  assert.equal(ended.jobs[1].target, 'third.test')
})

test('queue worker resumes after manager termination without relaunching an active scan', async t => {
  const { directory } = await setup(t)
  await sendCommand(directory, { type: 'enqueue', targets: ['restart.test'] })
  const first = await until(() => readQueue(directory), q => q.jobs[0].status === 'running')
  process.kill(first.worker.pid, 'SIGKILL')
  await wait(1700)
  const resumedPid = await ensureWorker(directory)
  assert.notEqual(resumedPid, first.worker.pid)
  const ended = await until(() => readQueue(directory), q => q.jobs[0].status === 'completed')
  assert.equal(ended.jobs[0].id, first.jobs[0].id)
  assert.ok(ended.jobs[0].runId)
})

test('state directory cannot escape through a symlink', async t => {
  const { directory, parent } = await setup(t)
  const outside = join(parent, 'outside')
  await mkdir(outside)
  const { symlink } = await import('node:fs/promises')
  await symlink(outside, join(directory, '.strix-ui'))
  await assert.rejects(() => readQueue(directory), e => e.status === 422)
  await assert.rejects(() => sendCommand(directory, { type: 'settings', maxConcurrent: 2 }), e => e.status === 422)
})

test('concurrent scans of the same target wait so their generated run folders stay linked', async t => {
  const { directory } = await setup(t)
  await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  const added = await sendCommand(directory, { type: 'enqueue', targets: ['same.test', 'same.test', 'different.test'] })
  assert.equal(added.jobs.length, 3)
  const first = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'running')
  assert.equal(first.jobs[1].status, 'queued')
  const complete = await until(() => readQueue(directory), queue => queue.jobs.every(job => job.status === 'completed'))
  assert.equal(new Set(complete.jobs.map(job => job.runId)).size, 3)
  assert.equal(complete.jobs[0].target, 'same.test')
  assert.equal(complete.jobs[1].target, 'same.test')
  assert.ok(complete.jobs[0].endedAt <= complete.jobs[1].startedAt)
  assert.ok(complete.jobs[1].startedAt <= complete.jobs[2].startedAt)
})

test('two distinct targets use both concurrency slots while the next job waits', async t => {
  const { directory } = await setup(t)
  await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  await sendCommand(directory, { type: 'enqueue', targets: ['one.test', 'two.test', 'three.test'] })
  const active = await until(() => readQueue(directory), queue =>
    queue.jobs.filter(job => job.status === 'running').length === 2)
  assert.equal(active.jobs[2].status, 'queued')
  const finished = await until(() => readQueue(directory), queue =>
    queue.jobs.every(job => job.status === 'completed'))
  assert.ok(finished.jobs[1].startedAt < finished.jobs[0].endedAt)
  assert.ok(finished.jobs[2].startedAt >= [finished.jobs[0].endedAt, finished.jobs[1].endedAt].sort()[0])
})

test('launching from a folder with another name is rejected', async t => {
  const { parent } = await setup(t)
  const other = join(parent, 'other-runs')
  await mkdir(other)
  await assert.rejects(() => sendCommand(other, { type: 'enqueue', targets: ['example.test'] }),
    error => error.status === 422 && /strix_runs/.test(error.message))
  const queue = await readQueue(other)
  if (queue.worker.pid) process.kill(queue.worker.pid, 'SIGTERM')
})

test('base commands keep quoted arguments and substitute unusual targets literally', async t => {
  const { directory, parent } = await setup(t)
  const spacedExecutable = join(parent, 'fake strix')
  await writeFile(spacedExecutable, await readFile(join(parent, 'strix')))
  await chmod(spacedExecutable, 0o755)
  const target = 'odd target ; $HOME | $(touch nope) "quote"'
  const baseCommand = '"' + spacedExecutable + '" -n --label "scan set" --target={target}'
  const queued = await sendCommand(directory, { type: 'enqueue', targets: [target], baseCommand })
  assert.equal(queued.jobs[0].baseCommand, baseCommand)
  const ended = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  const job = ended.jobs[0]
  const record = JSON.parse(await readFile(join(directory, job.runId, 'run.json'), 'utf8'))
  assert.deepEqual(record.argv, ['-n', '--label', 'scan set', '--target=' + target])
  assert.equal(record.cwd, parent)
  assert.equal(record.targets_info[0].original, target)
})

test('base commands append targets without duplicating trailing target flags', async t => {
  const { directory } = await setup(t)
  const command = 'strix -n --label "scan set" --target'
  const queued = await sendCommand(directory, { type: 'enqueue', targets: ['example.test'], baseCommand: command })
  assert.equal(queued.jobs[0].baseCommand, command)
  const ended = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  const record = JSON.parse(await readFile(join(directory, ended.jobs[0].runId, 'run.json'), 'utf8'))
  assert.deepEqual(record.argv, ['-n', '--label', 'scan set', '--target', 'example.test'])
})

test('base command parser rejects shell syntax and unfinished quoting', async t => {
  assert.deepEqual(parseBaseCommand('strix -n --target="{target}"'), ['strix', '-n', '--target={target}'])
  assert.throws(() => parseBaseCommand('strix -n; touch bad'), error => error.status === 400)
  assert.throws(() => parseBaseCommand('strix -n | cat'), error => error.status === 400)
  assert.throws(() => parseBaseCommand('strix "unfinished'), error => error.status === 400)
  assert.throws(() => parseBaseCommand('  '), error => error.status === 400)
  const { directory } = await setup(t)
  await assert.rejects(() => sendCommand(directory, {
    type: 'enqueue', targets: ['example.test'], baseCommand: 'strix -n && touch bad',
  }), error => error.status === 400)
  await assert.rejects(() => sendCommand(directory, {
    type: 'enqueue', targets: ['example.test'], baseCommand: '/definitely/missing/strix -n',
  }), error => error.status === 422)
  assert.equal((await readQueue(directory)).jobs.length, 0)
})

test('idle manager exits and a later enqueue starts the queue again', async t => {
  const { directory } = await setup(t)
  const settings = await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  assert.equal(settings.maxConcurrent, 2)
  await until(() => readQueue(directory), queue => !queue.worker.running)
  const queued = await sendCommand(directory, { type: 'enqueue', targets: ['later.test'] })
  assert.equal(queued.jobs[0].status, 'queued')
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  assert.equal(finished.jobs[0].target, 'later.test')
  await until(() => readQueue(directory), queue => !queue.worker.running)
})

test('manager retires promptly with a large completed job history', async t => {
  const { directory } = await setup(t)
  const jobs = Array.from({ length: 3000 }, (_, index) => ({
    id: String(index), target: 'past-' + index, baseCommand: 'strix -n', status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:01.000Z',
    endedAt: '2026-01-01T00:00:02.000Z', runId: 'past-' + index, error: null, exitCode: 0,
  }))
  await mkdir(join(directory, '.strix-ui'))
  await writeFile(join(directory, '.strix-ui', 'queue.json'), JSON.stringify({
    schemaVersion: 1, maxConcurrent: 1, jobs, updatedAt: '2026-01-01T00:00:02.000Z',
  }))
  const pid = await ensureWorker(directory)
  const queue = await until(() => readQueue(directory), value => !value.worker.running)
  assert.equal(queue.jobs.length, jobs.length)
  assert.equal(queue.jobs[0].position, null)
  assert.equal(queue.jobs.at(-1).position, null)
  assert.ok(pid > 0)
})
