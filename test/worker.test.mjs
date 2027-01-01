import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createSocket } from 'node:net'
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hasPendingQueueJobs, readQueueStore, writeQueueStore } from '../server/queue-db.mjs'
import { ensureWorker, parseBaseCommand, readQueue, runControl, sendCommand } from '../server/worker.mjs'
import { viewerSocketPath } from '../server/strix-viewer.mjs'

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
  const kittyLog = join(parent, 'kitty-launches.log')
  const kittyArgsLog = join(parent, 'kitty-args.log')
  const kittyOrderRules = join(parent, 'kitty-order-rules.json')
  const kittyOrderLog = join(parent, 'kitty-order.log')
  const strix = join(parent, 'strix')
  await writeFile(kitty, [
    '#!/usr/bin/env node',
    "const {spawn}=require('node:child_process')",
    "const fs=require('node:fs')",
    "const args=process.argv.slice(2)",
    "const title=args[args.indexOf('--title')+1]",
    'const rules=fs.existsSync(' + JSON.stringify(kittyOrderRules) + ') ? JSON.parse(fs.readFileSync(' + JSON.stringify(kittyOrderRules) + ",'utf8')) : {}",
    'fs.appendFileSync(' + JSON.stringify(kittyOrderLog) + ", JSON.stringify({title,ready:(rules[title]||[]).every(path=>fs.existsSync(path))})+'\\n')",
    'fs.appendFileSync(' + JSON.stringify(kittyLog) + ", '1')",
    'fs.appendFileSync(' + JSON.stringify(kittyArgsLog) + ", JSON.stringify(args)+'\\n')",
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
  return { directory, parent, kittyLog, kittyArgsLog, kittyOrderRules, kittyOrderLog }
}

test('an external running scan blocks every queued Kitty launch until it finishes', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const external = join(directory, 'already-running')
  await mkdir(external)
  const start = new Date().toISOString()
  await writeFile(join(external, 'run.json'), JSON.stringify({
    status: 'running', start_time: start, targets_info: [{ original: 'external.test' }],
  }))
  await writeFile(join(external, 'strix.log'), 'External scan is still running\n')
  await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  await sendCommand(directory, { type: 'enqueue', targets: ['queued.test'] })
  await wait(1400)
  const blocked = await readQueue(directory)
  assert.equal(blocked.jobs[0].status, 'queued')
  assert.equal(blocked.safety.blocked, true)
  assert.ok(blocked.safety.activeRuns.some(run => run.id === 'already-running' && run.target === 'external.test'))
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  const database = new DatabaseSync(join(parent, '.strix-ui-queue.sqlite'), { readOnly: true })
  assert.equal(database.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  assert.equal(database.prepare('SELECT count(*) AS count FROM jobs').get().count, 1)
  database.close()
  const oldPid = blocked.worker.pid
  process.kill(oldPid, 'SIGKILL')
  const resumedPid = await ensureWorker(directory)
  assert.notEqual(resumedPid, oldPid)
  const stillBlocked = await readQueue(directory)
  assert.equal(stillBlocked.jobs[0].id, blocked.jobs[0].id)
  assert.equal(stillBlocked.jobs[0].status, 'queued')
  assert.equal(stillBlocked.safety.blocked, true)
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  await writeFile(join(external, 'run.json'), JSON.stringify({
    status: 'completed', start_time: start, end_time: new Date().toISOString(),
    targets_info: [{ original: 'external.test' }],
  }))
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  assert.ok(finished.jobs[0].startedAt)
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  assert.ok(finished.jobs[0].runId)
})

test('a Strix process before its run folder exists also blocks Kitty', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const hold = join(parent, 'external')
  await mkdir(hold)
  const script = join(hold, 'strix')
  const ready = join(hold, 'ready')
  await writeFile(script, [
    "const fs=require('node:fs')",
    'fs.writeFileSync(' + JSON.stringify(ready) + ", 'ready')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const external = spawn(process.execPath, [script, '--target', 'external.test'], {
    cwd: parent, stdio: 'ignore',
  })
  t.after(() => { if (!external.killed) external.kill('SIGTERM') })
  await until(() => readFile(ready, 'utf8').catch(() => ''), value => value === 'ready')
  await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  await sendCommand(directory, { type: 'enqueue', targets: ['queued.test'] })
  await wait(1300)
  const blocked = await readQueue(directory)
  assert.equal(blocked.jobs[0].status, 'queued')
  assert.equal(blocked.safety.blocked, true)
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  external.kill('SIGTERM')
  await once(external, 'exit')
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  assert.ok(finished.jobs[0].runId)
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
})

test('a completed external scan closes its matching Strix process and releases the queue', async t => {
  const { directory, parent, kittyLog, kittyOrderRules, kittyOrderLog } = await setup(t)
  const externalFolder = join(parent, 'external')
  const externalScript = join(externalFolder, 'strix')
  const ready = join(externalFolder, 'ready')
  const closed = join(externalFolder, 'closed')
  const childScript = join(externalFolder, 'strix-child.js')
  const childReady = join(externalFolder, 'child-ready')
  const childClosed = join(externalFolder, 'child-closed')
  const childPidFile = join(externalFolder, 'child-pid')
  const unrelatedScript = join(externalFolder, 'unrelated.js')
  await mkdir(externalFolder)
  await writeFile(childScript, [
    "const fs=require('node:fs')",
    'fs.writeFileSync(' + JSON.stringify(childReady) + ",'ready')",
    "process.on('SIGTERM',()=>{fs.writeFileSync(" + JSON.stringify(childClosed) + ",'closed');process.exit(0)})",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  await writeFile(externalScript, [
    "const fs=require('node:fs')",
    "const {spawn}=require('node:child_process')",
    'const dir=' + JSON.stringify(join(directory, 'external-run')),
    'const ready=' + JSON.stringify(ready),
    'const closed=' + JSON.stringify(closed),
    'const child=spawn(process.execPath,[' + JSON.stringify(childScript) + "],{cwd:process.cwd(),stdio:'ignore'})",
    'fs.writeFileSync(' + JSON.stringify(childPidFile) + ',String(child.pid))',
    'const started=new Date().toISOString()',
    'fs.mkdirSync(dir)',
    "fs.writeFileSync(dir+'/run.json',JSON.stringify({status:'running',start_time:started,targets_info:[{original:'external.test'}]}))",
    "fs.writeFileSync(ready,'ready')",
    "process.on('SIGTERM',()=>{fs.writeFileSync(closed,'closed');process.exit(0)})",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  await writeFile(unrelatedScript, 'setInterval(() => {}, 1000)\n')
  const external = spawn(process.execPath, [externalScript, '--target', 'external.test'], {
    cwd: parent, stdio: 'ignore',
  })
  const unrelated = spawn(process.execPath, [unrelatedScript], { cwd: parent, stdio: 'ignore' })
  t.after(async () => {
    if (external.exitCode === null && external.signalCode === null) external.kill('SIGKILL')
    if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill('SIGTERM')
    const childPid = Number(await readFile(childPidFile, 'utf8').catch(() => '0'))
    if (childPid) {
      const command = await readFile(`/proc/${childPid}/cmdline`, 'utf8').catch(() => '')
      if (command.includes(childScript)) { try { process.kill(childPid, 'SIGKILL') } catch {} }
    }
  })
  await until(() => readFile(ready, 'utf8').catch(() => ''), value => value === 'ready')
  await until(() => readFile(childReady, 'utf8').catch(() => ''), value => value === 'ready')
  await writeFile(kittyOrderRules, JSON.stringify({ 'Strix - queued.test': [closed, childClosed] }))
  await sendCommand(directory, { type: 'enqueue', targets: ['queued.test'] })
  await wait(1200)
  assert.equal((await readQueue(directory)).jobs[0].status, 'queued')
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  const started = JSON.parse(await readFile(join(directory, 'external-run', 'run.json'), 'utf8')).start_time
  await writeFile(join(directory, 'external-run', 'run.json'), JSON.stringify({
    status: 'Completed', start_time: started,
    targets_info: [{ original: 'external.test' }],
  }))
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  assert.equal((await readFile(closed, 'utf8')), 'closed')
  assert.equal((await readFile(childClosed, 'utf8')), 'closed')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  const launches = (await readFile(kittyOrderLog, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(launches, [{ title: 'Strix - queued.test', ready: true }])
  assert.equal(finished.safety.blocked, false)
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0))
})

test('a completed Strix process ignoring SIGTERM is force closed without touching a peer', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const hold = join(parent, 'stubborn-external')
  await mkdir(hold)
  const script = join(hold, 'strix')
  const ready = join(hold, 'ready')
  const term = join(hold, 'term-received')
  const peerScript = join(hold, 'peer.js')
  await writeFile(script, [
    "const fs=require('node:fs')",
    'const dir=' + JSON.stringify(join(directory, 'stubborn-run')),
    'const started=new Date().toISOString()',
    'fs.mkdirSync(dir)',
    "fs.writeFileSync(dir+'/run.json',JSON.stringify({status:'running',start_time:started,targets_info:[{original:'stubborn.test'}]}))",
    'fs.writeFileSync(' + JSON.stringify(ready) + ",'ready')",
    "process.on('SIGTERM',()=>{fs.writeFileSync(" + JSON.stringify(term) + ",'received')})",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  await writeFile(peerScript, 'setInterval(() => {}, 1000)\n')
  const external = spawn(process.execPath, [script, '--target', 'stubborn.test'], {
    cwd: parent, stdio: 'ignore',
  })
  const peer = spawn(process.execPath, [peerScript], { cwd: parent, stdio: 'ignore' })
  t.after(() => {
    if (external.exitCode === null && external.signalCode === null) external.kill('SIGKILL')
    if (peer.exitCode === null && peer.signalCode === null) peer.kill('SIGTERM')
  })
  await until(() => readFile(ready, 'utf8').catch(() => ''), value => value === 'ready')
  await sendCommand(directory, { type: 'enqueue', targets: ['queued.test'] })
  await wait(700)
  assert.equal((await readQueue(directory)).jobs[0].status, 'queued')
  const started = JSON.parse(await readFile(join(directory, 'stubborn-run', 'run.json'), 'utf8')).start_time
  await writeFile(join(directory, 'stubborn-run', 'run.json'), JSON.stringify({
    status: 'Completed', start_time: started, targets_info: [{ original: 'stubborn.test' }],
  }))
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed', 14000)
  assert.equal((await readFile(term, 'utf8')), 'received')
  assert.equal(external.signalCode, 'SIGKILL')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  assert.doesNotThrow(() => process.kill(peer.pid, 0))
  assert.equal(finished.safety.blocked, false)
})

test('worker closes a completed external scan even when no targets are queued', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const hold = join(parent, 'idle-external')
  await mkdir(hold)
  const script = join(hold, 'strix')
  const ready = join(hold, 'ready')
  const closed = join(hold, 'closed')
  await writeFile(script, [
    "const fs=require('node:fs')",
    'const dir=' + JSON.stringify(join(directory, 'idle-run')),
    'const started=new Date().toISOString()',
    'fs.mkdirSync(dir)',
    "fs.writeFileSync(dir+'/run.json',JSON.stringify({status:'running',start_time:started,targets_info:[{original:'idle.test'}]}))",
    'fs.writeFileSync(' + JSON.stringify(ready) + ",'ready')",
    "process.on('SIGTERM',()=>{fs.writeFileSync(" + JSON.stringify(closed) + ",'closed');process.exit(0)})",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const external = spawn(process.execPath, [script, '--target', 'idle.test'], {
    cwd: parent, stdio: 'ignore',
  })
  t.after(() => { if (external.exitCode === null && external.signalCode === null) external.kill('SIGKILL') })
  await until(() => readFile(ready, 'utf8').catch(() => ''), value => value === 'ready')
  await ensureWorker(directory)
  const active = await readQueue(directory)
  assert.equal(active.worker.running, true)
  assert.deepEqual(active.jobs, [])
  await wait(700)
  assert.equal(external.exitCode, null)
  assert.equal(external.signalCode, null)
  const started = JSON.parse(await readFile(join(directory, 'idle-run', 'run.json'), 'utf8')).start_time
  await writeFile(join(directory, 'idle-run', 'run.json'), JSON.stringify({
    status: 'Completed', start_time: started, targets_info: [{ original: 'idle.test' }],
  }))
  await until(() => readFile(closed, 'utf8').catch(() => ''), value => value === 'closed')
  await until(() => readQueue(directory), queue => !queue.worker.running)
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
})

test('a new same-target Strix process is not mistaken for an older Completed run', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const oldRun = join(directory, 'old-repeat')
  await mkdir(oldRun)
  await writeFile(join(oldRun, 'run.json'), JSON.stringify({
    status: 'Completed', start_time: new Date(Date.now() - 120_000).toISOString(),
    end_time: new Date(Date.now() - 60_000).toISOString(),
    targets_info: [{ original: 'repeat.test' }],
  }))
  const hold = join(parent, 'new-scan')
  await mkdir(hold)
  const script = join(hold, 'strix')
  const ready = join(hold, 'ready')
  await writeFile(script, [
    "const fs=require('node:fs')",
    'fs.writeFileSync(' + JSON.stringify(ready) + ",'ready')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const external = spawn(process.execPath, [script, '--target', 'repeat.test'], {
    cwd: parent, stdio: 'ignore',
  })
  t.after(() => { if (external.exitCode === null && external.signalCode === null) external.kill('SIGTERM') })
  await until(() => readFile(ready, 'utf8').catch(() => ''), value => value === 'ready')
  await sendCommand(directory, { type: 'enqueue', targets: ['queued.test'] })
  await wait(1300)
  const blocked = await readQueue(directory)
  assert.equal(blocked.jobs[0].status, 'queued')
  assert.equal(blocked.safety.blocked, true)
  assert.equal(external.exitCode, null)
  assert.equal(external.signalCode, null)
  assert.doesNotThrow(() => process.kill(external.pid, 0))
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  external.kill('SIGTERM')
  await once(external, 'exit')
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  assert.ok(finished.jobs[0].runId)
})

test('an ambiguous second same-target process is never closed for another run', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const firstFolder = join(parent, 'first-root')
  const secondFolder = join(parent, 'second-root')
  await Promise.all([mkdir(firstFolder), mkdir(secondFolder)])
  const firstScript = join(firstFolder, 'strix')
  const secondScript = join(secondFolder, 'strix')
  const firstReady = join(firstFolder, 'ready')
  const secondReady = join(secondFolder, 'ready')
  await writeFile(firstScript, [
    "const fs=require('node:fs')",
    'const dir=' + JSON.stringify(join(directory, 'repeat-run')),
    'const started=new Date().toISOString()',
    'fs.mkdirSync(dir)',
    "fs.writeFileSync(dir+'/run.json',JSON.stringify({status:'running',start_time:started,targets_info:[{original:'repeat.test'}]}))",
    'fs.writeFileSync(' + JSON.stringify(firstReady) + ",'ready')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  await writeFile(secondScript, [
    "const fs=require('node:fs')",
    'fs.writeFileSync(' + JSON.stringify(secondReady) + ",'ready')",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  const first = spawn(process.execPath, [firstScript, '--target', 'repeat.test'], {
    cwd: parent, stdio: 'ignore',
  })
  let second
  t.after(() => {
    for (const child of [first, second]) {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  })
  await until(() => readFile(firstReady, 'utf8').catch(() => ''), value => value === 'ready')
  await sendCommand(directory, { type: 'enqueue', targets: ['queued.test'] })
  await wait(3100)
  second = spawn(process.execPath, [secondScript, '--target', 'repeat.test'], {
    cwd: parent, stdio: 'ignore',
  })
  await until(() => readFile(secondReady, 'utf8').catch(() => ''), value => value === 'ready')
  // Both independent process births now fall in this run's attribution window.
  const started = new Date().toISOString()
  await writeFile(join(directory, 'repeat-run', 'run.json'), JSON.stringify({
    status: 'Completed', start_time: started, end_time: new Date().toISOString(),
    targets_info: [{ original: 'repeat.test' }],
  }))
  await wait(3500)
  for (const child of [first, second]) {
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)
    assert.doesNotThrow(() => process.kill(child.pid, 0))
  }
  const blocked = await readQueue(directory)
  assert.equal(blocked.jobs[0].status, 'queued')
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  for (const child of [first, second]) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await once(child, 'exit')
    }
  }
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  assert.ok(finished.jobs[0].runId)
})

test('a managed scan marked Completed closes its lingering process and starts the next target', async t => {
  const { directory, parent, kittyLog, kittyArgsLog, kittyOrderRules, kittyOrderLog } = await setup(t)
  const strix = join(parent, 'strix')
  const closed = join(parent, 'first-closed')
  const firstPid = join(parent, 'first-pid')
  await writeFile(strix, [
    '#!/usr/bin/env node',
    "const fs=require('node:fs')",
    "const path=require('node:path')",
    'const argv=process.argv.slice(2)',
    "const target=argv[argv.indexOf('--target')+1]",
    "const dir=path.join(process.cwd(),'strix_runs',target.replace(/[^a-z0-9]/gi,'-')+'-'+process.pid)",
    'fs.mkdirSync(dir)',
    'const started=new Date().toISOString()',
    "const record=status=>({status,start_time:started,targets_info:[{original:target}]})",
    "fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(record('running')))",
    "if(target==='first.test')fs.writeFileSync(" + JSON.stringify(firstPid) + ',String(process.pid))',
    "process.on('SIGTERM',()=>{if(target==='first.test')fs.writeFileSync(" + JSON.stringify(closed) + ",'closed');process.exit(0)})",
    'setTimeout(()=>{',
    " fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(record('Completed')))",
    " if(target!=='first.test')process.exit(2)",
    '},900)',
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  t.after(async () => {
    const pid = Number(await readFile(firstPid, 'utf8').catch(() => '0'))
    if (pid) {
      const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
      if (command.includes(strix)) { try { process.kill(pid, 'SIGKILL') } catch {} }
    }
  })
  await writeFile(kittyOrderRules, JSON.stringify({ 'Strix - second.test': [closed] }))
  await sendCommand(directory, { type: 'enqueue', targets: ['first.test', 'second.test'] })
  const first = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'running')
  assert.equal(first.jobs[1].status, 'queued')
  const finished = await until(() => readQueue(directory), queue => queue.jobs.every(job => job.status === 'completed'))
  assert.equal((await readFile(closed, 'utf8')), 'closed')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 2)
  const kittyArgs = (await readFile(kittyArgsLog, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(kittyArgs.length, 2)
  assert.ok(kittyArgs.every(args => !args.includes('--hold')))
  const launches = (await readFile(kittyOrderLog, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(launches, [
    { title: 'Strix - first.test', ready: true },
    { title: 'Strix - second.test', ready: true },
  ])
  assert.ok(finished.jobs[0].endedAt <= finished.jobs[1].startedAt)
  assert.ok(finished.jobs.every(job => job.runId))
})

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
  assert.equal(await readFile(join(parent, '.strix-ui', 'worker.lock', 'pid.json'), 'utf8').then(JSON.parse).then(v => v.pid), running.worker.pid)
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

test('SQLite migration preserves a running legacy job and its runtime handoff', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const legacy = join(directory, '.strix-ui')
  const runtime = join(legacy, 'runtime', 'legacy-active.json')
  const start = new Date().toISOString()
  const running = {
    id: 'legacy-active', target: 'legacy.test', baseCommand: 'strix -n', status: 'running',
    createdAt: start, startedAt: start, endedAt: null, runId: null, error: null, exitCode: null,
  }
  const waiting = {
    id: 'next-job', target: 'next.test', baseCommand: 'strix -n', status: 'queued',
    createdAt: start, startedAt: null, endedAt: null, runId: null, error: null, exitCode: null,
  }
  await mkdir(join(legacy, 'runtime'), { recursive: true })
  await writeFile(join(legacy, 'queue.json'), JSON.stringify({
    schemaVersion: 1, maxConcurrent: 2, jobs: [running, waiting], updatedAt: start,
  }))
  const run = join(directory, 'legacy-run')
  await mkdir(run)
  await writeFile(join(run, 'run.json'), JSON.stringify({
    status: 'running', start_time: start, targets_info: [{ original: 'legacy.test' }],
  }))
  await writeFile(runtime, JSON.stringify({
    pid: process.pid, strixPid: process.pid, runId: 'legacy-run', startedAt: start,
  }))
  const migrated = await readQueue(directory)
  assert.deepEqual(migrated.jobs.map(job => job.id), ['legacy-active', 'next-job'])
  await wait(1100)
  const blocked = await readQueue(directory)
  assert.equal(blocked.jobs[0].status, 'running')
  assert.equal(blocked.jobs[0].runId, 'legacy-run')
  assert.equal(blocked.jobs[1].status, 'queued')
  assert.equal(blocked.safety.blocked, true)
  await assert.rejects(() => readFile(kittyLog), error => error.code === 'ENOENT')
  const database = new DatabaseSync(join(parent, '.strix-ui-queue.sqlite'), { readOnly: true })
  assert.equal(database.prepare('SELECT count(*) AS count FROM jobs').get().count, 2)
  database.close()
  const endedAt = new Date().toISOString()
  await writeFile(runtime, JSON.stringify({
    pid: process.pid, strixPid: process.pid, runId: 'legacy-run', startedAt: start,
    endedAt, exitCode: 2, recordedStatus: 'completed',
  }))
  await writeFile(join(run, 'run.json'), JSON.stringify({
    status: 'completed', start_time: start, end_time: endedAt,
    targets_info: [{ original: 'legacy.test' }],
  }))
  const complete = await until(() => readQueue(directory), queue => queue.jobs.every(job => job.status === 'completed'))
  assert.equal(complete.jobs[0].runId, 'legacy-run')
  assert.equal(complete.jobs[0].exitCode, 2)
  assert.ok(complete.jobs[1].runId)
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
})

test('SQLite migration retires a verified legacy manager before importing and keeps its scan child alive', async t => {
  const { directory, parent } = await setup(t)
  const legacy = join(directory, '.strix-ui')
  const lock = join(legacy, 'worker.lock')
  const databasePath = join(parent, '.strix-ui-queue.sqlite')
  const ready = join(parent, 'legacy-manager-ready.json')
  const order = join(parent, 'migration-order.txt')
  const oldJob = {
    id: 'legacy-finished', target: 'finished.test', baseCommand: 'strix -n', status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:01.000Z',
    endedAt: '2026-01-01T00:00:02.000Z', runId: 'finished-run', error: null, exitCode: 2,
  }
  await mkdir(lock, { recursive: true })
  await writeFile(join(legacy, 'queue.json'), JSON.stringify({
    schemaVersion: 1, maxConcurrent: 2, jobs: [oldJob], updatedAt: oldJob.endedAt,
  }))
  const workerScript = fileURLToPath(new URL('../server/worker.mjs', import.meta.url))
  const legacyManager = spawn(process.execPath, [
    '-e', [
      "const fs=require('node:fs')",
      "const {spawn}=require('node:child_process')",
      'const child=spawn(process.execPath,["-e","setInterval(() => {}, 1000)"],{cwd:' + JSON.stringify(parent) + ",detached:true,stdio:'ignore'})",
      'child.unref()',
      'fs.writeFileSync(' + JSON.stringify(ready) + ',JSON.stringify({pid:process.pid,scanPid:child.pid}))',
      "process.on('SIGTERM',()=>{",
      'fs.writeFileSync(' + JSON.stringify(order) + ',fs.existsSync(' + JSON.stringify(databasePath) + ') ? "database-existed" : "manager-exited-first")',
      'process.exit(0)',
      '})',
      'setInterval(() => {}, 1000)',
    ].join('\n'), workerScript, '--manager', directory,
  ], { cwd: parent, stdio: 'ignore' })
  let scanPid
  t.after(() => {
    if (legacyManager.exitCode === null) legacyManager.kill('SIGKILL')
    if (scanPid) { try { process.kill(scanPid, 'SIGKILL') } catch {} }
  })
  const started = await until(() => readFile(ready, 'utf8').then(JSON.parse).catch(() => null), Boolean)
  scanPid = started.scanPid
  assert.equal(started.pid, legacyManager.pid)
  await writeFile(join(lock, 'pid.json'), JSON.stringify({ pid: legacyManager.pid }))
  const migrated = await readQueue(directory)
  assert.equal((await readFile(order, 'utf8')), 'manager-exited-first')
  await until(() => Promise.resolve(legacyManager.exitCode), value => value !== null)
  await assert.rejects(() => readFile(join(lock, 'pid.json')), error => error.code === 'ENOENT')
  assert.equal(migrated.jobs.length, 1)
  assert.equal(migrated.jobs[0].id, oldJob.id)
  assert.equal(migrated.jobs[0].status, 'completed')
  assert.equal(migrated.maxConcurrent, 2)
  assert.doesNotThrow(() => process.kill(scanPid, 0))
  const database = new DatabaseSync(databasePath, { readOnly: true })
  assert.equal(database.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  assert.equal(database.prepare('SELECT count(*) AS count FROM jobs').get().count, 1)
  database.close()
})

test('state directory cannot escape through a symlink', async t => {
  const { directory, parent } = await setup(t)
  const outside = join(parent, 'outside')
  await mkdir(outside)
  const { symlink } = await import('node:fs/promises')
  await symlink(outside, join(directory, '.strix-ui'))
  await assert.rejects(() => readQueue(directory), e => e.status === 422)
  await assert.rejects(() => sendCommand(directory, { type: 'settings', maxConcurrent: 2 }), e => e.status === 422)
  await rm(join(directory, '.strix-ui'))
  const outsideDatabase = join(outside, 'queue.sqlite')
  await writeFile(outsideDatabase, '')
  await symlink(outsideDatabase, join(parent, '.strix-ui-queue.sqlite'))
  await assert.rejects(() => readQueue(directory), e => e.status === 422)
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

test('even with multiple configured slots, queued scans launch serially', async t => {
  const { directory, kittyLog } = await setup(t)
  await sendCommand(directory, { type: 'settings', maxConcurrent: 2 })
  await sendCommand(directory, { type: 'enqueue', targets: ['one.test', 'two.test', 'three.test'] })
  const active = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'running')
  assert.equal(active.jobs.filter(job => ['running', 'starting'].includes(job.status)).length, 1)
  assert.equal(active.jobs[1].status, 'queued')
  assert.equal(active.jobs[2].status, 'queued')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  const finished = await until(() => readQueue(directory), queue =>
    queue.jobs.every(job => job.status === 'completed'))
  assert.equal((await readFile(kittyLog, 'utf8')).length, 3)
  assert.ok(finished.jobs[0].endedAt <= finished.jobs[1].startedAt)
  assert.ok(finished.jobs[1].endedAt <= finished.jobs[2].startedAt)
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

test('launch instructions combine a selected agent limit with custom text', async t => {
  const { directory } = await setup(t)
  const queued = await sendCommand(directory, {
    type: 'enqueue', targets: ['example.test'],
    instructionPreset: 'two', customPrompt: 'Focus on the login flow.\nCheck authorization.',
  })
  assert.equal(queued.jobs[0].instructionPreset, 'two')
  assert.equal(queued.jobs[0].customPrompt, 'Focus on the login flow.\nCheck authorization.')
  const finished = await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed')
  const run = JSON.parse(await readFile(join(directory, finished.jobs[0].runId, 'run.json'), 'utf8'))
  const at = run.argv.indexOf('--instruction')
  assert.ok(at >= 0)
  assert.equal(run.argv[at + 1], 'Use a maximum of two agents at a time.\n\nFocus on the login flow.\nCheck authorization.')
  await assert.rejects(() => sendCommand(directory, {
    type: 'enqueue', targets: ['bad.test'], instructionPreset: 'unlimited',
  }), error => error.status === 400)
  await assert.rejects(() => sendCommand(directory, {
    type: 'enqueue', targets: ['bad.test'], customPrompt: '   ',
  }), error => error.status === 400)
})

test('a managed running scan can pause and resume without handing off the queue', async t => {
  const { directory, parent, kittyLog } = await setup(t)
  const strix = join(parent, 'strix')
  await writeFile(strix, [
    '#!/usr/bin/env node',
    "const fs=require('node:fs')",
    "const path=require('node:path')",
    "const argv=process.argv.slice(2)",
    "const target=argv[argv.indexOf('--target')+1]",
    "const dir=path.join(process.cwd(),'strix_runs',target+'-'+process.pid)",
    'fs.mkdirSync(dir)',
    'const start_time=new Date().toISOString()',
    "const record=status=>({status,start_time,targets_info:[{original:target}]})",
    "fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(record('running')))",
    "setTimeout(()=>{fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(record('completed')));process.exit(0)},4000)",
  ].join('\n'))
  const queued = await sendCommand(directory, { type: 'enqueue', targets: ['first.test', 'second.test'] })
  const first = await until(() => readQueue(directory), queue =>
    queue.jobs[0].status === 'running' && !!queue.jobs[0].runId)
  const runId = first.jobs[0].runId
  assert.equal((await runControl(directory, runId)).controllable, true)
  await sendCommand(directory, { type: 'pause', runId })
  assert.equal((await runControl(directory, runId)).paused, true)
  await wait(4500)
  const paused = await readQueue(directory)
  assert.equal(paused.jobs[0].status, 'running')
  assert.equal(paused.jobs[0].paused, true)
  assert.equal(paused.jobs[1].status, 'queued')
  assert.equal((await readFile(kittyLog, 'utf8')).length, 1)
  await sendCommand(directory, { type: 'resume', runId })
  assert.equal((await runControl(directory, runId)).paused, false)
  await until(() => readQueue(directory), queue => queue.jobs.every(job => job.status === 'completed'), 12000)
  assert.equal((await readFile(kittyLog, 'utf8')).length, 2)
  assert.equal((await runControl(directory, runId)).controllable, false)
  assert.equal(queued.jobs.length, 2)
})

test('interactive scan accepts an acknowledged instruction through its viewer', async t => {
  const { directory, parent } = await setup(t)
  const kitty = join(parent, 'kitty')
  const strix = join(parent, 'strix')
  let delivered = null
  const viewer = createServer(async (request, response) => {
    if (request.url === '/?token=live-test-token') {
      response.writeHead(302, { Location: '/', 'Set-Cookie':
        'strix_viewer_session_123=live-test-token; HttpOnly; SameSite=Strict' })
      return response.end()
    }
    if (request.headers.cookie !== 'strix_viewer_session_123=live-test-token') {
      response.writeHead(401).end()
      return
    }
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/capabilities') return response.end(JSON.stringify({ can_steer: true }))
    if (request.url === '/api/transcript') return response.end(JSON.stringify({
      agents: [{ id: 'root-agent', parent_id: null, status: 'running' }],
    }))
    if (request.url === '/api/agents/steer' && request.method === 'POST') {
      let body = ''
      for await (const part of request) body += part
      delivered = JSON.parse(body)
      return response.end(JSON.stringify({ ok: true }))
    }
    response.writeHead(404).end()
  })
  viewer.listen(0, '127.0.0.1')
  await once(viewer, 'listening')
  const url = `http://127.0.0.1:${viewer.address().port}/?token=live-test-token`
  process.env.STRIX_UI_TEST_VIEWER_URL = url
  const socket = createSocket()
  t.after(async () => {
    delete process.env.STRIX_UI_TEST_VIEWER_URL
    await new Promise(resolve => socket.close(resolve))
    await new Promise(resolve => viewer.close(resolve))
  })
  await writeFile(kitty, [
    '#!/usr/bin/env node',
    "const {spawn,spawnSync}=require('node:child_process')",
    'const args=process.argv.slice(2)',
    "if(args[0]==='@') process.exit(spawnSync(process.env.BROWSER,[process.env.STRIX_UI_TEST_VIEWER_URL]).status??1)",
    'const at=args.indexOf(process.execPath)',
    "const child=spawn(process.execPath,args.slice(at+1),{cwd:args[args.indexOf('--directory')+1],env:process.env,detached:true,stdio:'ignore'})",
    'child.unref()',
  ].join('\n'))
  await writeFile(strix, [
    '#!/usr/bin/env node',
    "const fs=require('node:fs')",
    "const path=require('node:path')",
    "const args=process.argv.slice(2)",
    "const target=args[args.indexOf('--target')+1]",
    "const dir=path.join(process.cwd(),'strix_runs',target+'-'+process.pid)",
    'fs.mkdirSync(dir)',
    'const start_time=new Date().toISOString()',
    "const record=status=>({status,start_time,targets_info:[{original:target}]})",
    "fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(record('running')))",
    "setTimeout(()=>{fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(record('completed')));process.exit(0)},8000)",
  ].join('\n'))
  const queued = await sendCommand(directory, { type: 'enqueue', targets: ['interactive.test'] })
  assert.equal(queued.jobs[0].baseCommand, 'strix')
  const jobId = queued.jobs[0].id
  const running = await until(() => readQueue(directory), queue =>
    queue.jobs[0].status === 'running' && !!queue.jobs[0].runId)
  const runId = running.jobs[0].runId
  socket.listen(viewerSocketPath(join(parent, '.strix-ui', 'runtime'), jobId))
  await once(socket, 'listening')
  const ready = await until(() => runControl(directory, runId), control => control.canInstruct, 5000)
  assert.equal(ready.instructionMode, 'interactive')
  await sendCommand(directory, { type: 'instruction', runId, prompt: 'Focus on auth.' })
  assert.deepEqual(delivered, { agent_id: 'root-agent', message: 'Focus on auth.' })
  await until(() => readQueue(directory), queue => queue.jobs[0].status === 'completed', 12000)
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
  const { directory, parent } = await setup(t)
  const jobs = Array.from({ length: 3000 }, (_, index) => ({
    id: String(index), target: 'past-' + index, baseCommand: 'strix -n', status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:01.000Z',
    endedAt: '2026-01-01T00:00:02.000Z', runId: 'past-' + index, error: null, exitCode: 0,
  }))
  jobs.at(-1).status = 'failed'
  jobs.at(-1).error = 'pre-migration failure'
  jobs.at(-1).runId = null
  await mkdir(join(directory, '.strix-ui'))
  await writeFile(join(directory, '.strix-ui', 'queue.json'), JSON.stringify({
    schemaVersion: 1, maxConcurrent: 1, jobs, updatedAt: '2026-01-01T00:00:02.000Z',
  }))
  const pid = await ensureWorker(directory)
  const queue = await until(() => readQueue(directory), value => !value.worker.running)
  assert.equal(queue.jobs.length, jobs.length)
  assert.equal(queue.jobs[0].position, null)
  assert.equal(queue.jobs.at(-1).position, null)
  assert.equal(queue.jobs.at(-1).status, 'failed')
  assert.equal(queue.jobs.at(-1).error, 'pre-migration failure')
  assert.ok(pid > 0)
  const database = new DatabaseSync(join(parent, '.strix-ui-queue.sqlite'), { readOnly: true })
  assert.equal(database.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  assert.equal(database.prepare('SELECT count(*) AS count FROM jobs').get().count, jobs.length)
  database.close()
})

test('SQLite pending-job probe recognizes queued and active jobs without creating a database', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'strix-pending-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const database = join(parent, '.strix-ui-queue.sqlite')
  assert.equal(await hasPendingQueueJobs(database), false)
  const state = await readQueueStore(database, join(parent, 'missing-legacy.json'))
  const job = { id: 'probe', status: 'completed' }
  state.jobs = [job]
  await writeQueueStore(database, state)
  assert.equal(await hasPendingQueueJobs(database), false)
  for (const status of ['queued', 'starting', 'running']) {
    job.status = status
    await writeQueueStore(database, state)
    assert.equal(await hasPendingQueueJobs(database), true)
  }
  job.status = 'failed'
  await writeQueueStore(database, state)
  assert.equal(await hasPendingQueueJobs(database), false)
})
