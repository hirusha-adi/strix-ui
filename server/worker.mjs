#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, readlink, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readIndexJson } from './index-json.mjs'
import { openFile } from './runs.mjs'
import { readQueueStore, writeQueueStore } from './queue-db.mjs'

const script = fileURLToPath(import.meta.url)
const now = () => new Date().toISOString()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const failure = (message, status = 400) => Object.assign(new Error(message), { status })
const layout = directory => {
  const root = join(dirname(directory), '.strix-ui')
  const legacyRoot = join(directory, '.strix-ui')
  return {
    root,
    queue: join(dirname(directory), '.strix-ui-queue.sqlite'),
    legacyRoot,
    legacyQueue: join(legacyRoot, 'queue.json'),
    legacyRuntime: join(legacyRoot, 'runtime'),
    legacyLock: join(legacyRoot, 'worker.lock'),
    lock: join(root, 'worker.lock'),
    inbox: join(root, 'inbox'),
    replies: join(root, 'replies'),
    runtime: join(root, 'runtime'),
    claims: join(root, 'claims'),
  }
}
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === 'EPERM' }
}
async function activeManager(pid, directory) {
  if (!alive(pid)) return false
  if (process.platform !== 'linux') return true
  try {
    const command = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0')
    return command.includes(script) && command.includes('--manager') && command.includes(directory)
  } catch { return false }
}
async function retireLegacyManager(pid, directory) {
  if (!(await activeManager(pid, directory))) return
  // Only signal a verified queue manager. Its SIGTERM handler stops the queue
  // loop while detached Kitty and Strix processes keep running.
  try { process.kill(pid, 'SIGTERM') }
  catch (error) { if (error.code !== 'ESRCH') throw error }
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!(await activeManager(pid, directory))) return
    await wait(100)
  }
  throw failure('The previous queue worker did not stop; queue migration is paused.', 503)
}
async function readJSON(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error }
}
async function atomicJSON(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}
async function privateDirectory(path) {
  try { await mkdir(path, { mode: 0o700 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw failure('Queue state path is not a private directory.', 422)
}
async function inspectStateDirectory(directory) {
  const p = layout(directory)
  for (const path of [p.root, p.legacyRoot]) {
    try {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink()) throw failure('Queue state path is not a private directory.', 422)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}
async function initialize(directory) {
  await inspectStateDirectory(directory)
  const p = layout(directory)
  const oldPid = await lockPid({ lock: p.legacyLock })
  await retireLegacyManager(oldPid, directory)
  // A recycled PID must never make a later initialization signal an unrelated
  // manager. Keep legacy runtime files for in-flight scans, but clear its lock.
  if (oldPid && await lockPid({ lock: p.legacyLock }) === oldPid &&
      !(await activeManager(oldPid, directory))) {
    await rm(join(p.legacyLock, 'pid.json'), { force: true })
  }
  for (const path of [p.root, p.inbox, p.replies, p.runtime, p.claims]) await privateDirectory(path)
  p.state = await readQueueStore(p.queue, p.legacyQueue)
  return p
}
const terminalRunStates = new Set([
  'completed', 'complete', 'success', 'succeeded', 'done', 'failed', 'error',
  'aborted', 'stopped', 'cancelled', 'canceled', 'interrupted', 'timed_out',
  'timeout', 'terminated', 'finished',
])
const runSafetyCache = new Map()

function runTarget(record) {
  const targets = Array.isArray(record?.targets_info) ? record.targets_info : []
  return targets.map(target => target?.original || target?.details?.target_url).find(Boolean) || ''
}

async function inspectRun(directory, name) {
  const path = join(directory, name, 'run.json')
  let info
  try { info = await lstat(path) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    const folder = await lstat(join(directory, name))
    return Date.now() - folder.mtimeMs < 60_000 ?
      { id: name, target: name, status: 'starting' } : null
  }
  if (!info.isFile() || info.isSymbolicLink()) throw failure('Run metadata is not a regular file.', 422)
  const cached = runSafetyCache.get(path)
  if (cached?.size === info.size && cached?.modified === info.mtimeMs) return cached.active
  const file = await openFile(directory, `${name}/run.json`)
  let record
  try { record = await readIndexJson(file, 'run.json') }
  finally { await file.close() }
  const status = String(record?.status || 'unknown').toLowerCase()
  const active = terminalRunStates.has(status) || record?.end_time ? null :
    { id: name, target: runTarget(record) || name, status }
  runSafetyCache.set(path, { size: info.size, modified: info.mtimeMs, active })
  return active
}

function strixTarget(args) {
  const at = args.findIndex(arg => arg === '--target' || arg === '-t')
  if (at >= 0) return args[at + 1] || ''
  return args.find(arg => arg.startsWith('--target='))?.slice(9) || ''
}

function strixCommand(args, comm) {
  if (/^strix(?:-tui)?$/.test(comm)) return true
  if (args.slice(0, 3).some(arg => basename(arg) === 'strix')) return true
  return args.some((arg, index) => arg === '-m' && /^strix(?:\.|$)/.test(args[index + 1] || ''))
}

async function runningStrixProcesses(directory, knownTargets) {
  if (process.platform !== 'linux') return []
  const parent = dirname(directory)
  const entries = await readdir('/proc', { withFileTypes: true })
  const active = []
  const seen = new Set(knownTargets)
  for (const entry of entries) {
    if (!/^\d+$/.test(entry.name)) continue
    const folder = '/proc/' + entry.name
    const cwd = await readlink(folder + '/cwd').catch(() => '')
    if (cwd !== parent && cwd !== directory) continue
    const [command, comm] = await Promise.all([
      readFile(folder + '/cmdline', 'utf8').catch(() => ''),
      readFile(folder + '/comm', 'utf8').catch(() => ''),
    ])
    const args = command.split('\0').filter(Boolean)
    if (!strixCommand(args, comm.trim())) continue
    if (comm.trim() === 'strix-tui' && knownTargets.size) continue
    const target = strixTarget(args) || `Strix process ${entry.name}`
    if (seen.has(target)) continue
    seen.add(target)
    active.push({ id: '', target, status: 'running' })
  }
  return active
}

export async function scanSafety(directory, state) {
  const activeRuns = []
  const knownTargets = new Set()
  let reason
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      try {
        const active = await inspectRun(directory, entry.name)
        if (active) { activeRuns.push(active); knownTargets.add(active.target) }
      } catch {
        reason = 'Could not verify all scan statuses in strix_runs.'
      }
    }
  } catch {
    reason = 'Could not inspect the scan directory.'
  }
  try { activeRuns.push(...await runningStrixProcesses(directory, knownTargets)) }
  catch { reason = 'Could not verify running Strix processes.' }
  for (const job of state.jobs) {
    if (!['starting', 'running'].includes(job.status)) continue
    if (!activeRuns.some(run => run.id && run.id === job.runId || run.target === job.target)) {
      activeRuns.push({ id: job.runId || '', target: job.target, status: job.status })
    }
  }
  return { blocked: !!reason || activeRuns.length > 0, activeRuns, ...(reason ? { reason } : {}) }
}
function expose(state, pid, safety) {
  const running = alive(pid)
  let position = 0
  return {
    maxConcurrent: state.maxConcurrent,
    jobs: state.jobs.map(job => ({ ...job, position: job.status === 'queued' ? position++ : null })),
    worker: { running, pid: running ? pid : null },
    safety,
  }
}
async function lockPid(p) {
  const value = await readJSON(join(p.lock, 'pid.json'), null)
  return Number(value?.pid) || null
}
async function recoverLock(p, directory) {
  const pid = await lockPid(p)
  if (await activeManager(pid, directory)) return pid
  const age = await stat(p.lock).then(info => Date.now() - info.mtimeMs).catch(() => Infinity)
  if (age < 2000) return null
  await rm(p.lock, { recursive: true, force: true })
  return null
}
export async function ensureWorker(directory) {
  const p = await initialize(directory)
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await mkdir(p.lock, { mode: 0o700 })
      const worker = spawn(process.execPath, [script, '--manager', directory], {
        cwd: dirname(directory), detached: true, stdio: 'ignore', env: process.env,
      })
      worker.unref()
      await atomicJSON(join(p.lock, 'pid.json'), { pid: worker.pid, startedAt: now() })
      return worker.pid
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const pid = await recoverLock(p, directory)
      if (pid) return pid
      await wait(160)
    }
  }
  throw failure('Queue worker did not start.', 503)
}
export async function readQueue(directory) {
  const p = await initialize(directory)
  const state = p.state
  let pid = await lockPid(p)
  if (!(await activeManager(pid, directory))) pid = null
  if (!pid && state.jobs.some(job => ['queued', 'starting', 'running'].includes(job.status))) {
    pid = await ensureWorker(directory)
  }
  return expose(state, pid, await scanSafety(directory, state))
}
export async function sendCommand(directory, command) {
  const p = await initialize(directory)
  const id = randomUUID()
  const requestPath = join(p.inbox, id + '.json')
  await atomicJSON(requestPath, command)
  try { await ensureWorker(directory) }
  catch (error) { await rm(requestPath, { force: true }); throw error }
  const responsePath = join(p.replies, id + '.json')
  for (let attempt = 0; attempt < 100; attempt++) {
    await wait(100)
    const response = await readJSON(responsePath, null)
    if (!response) {
      // The manager may have become idle just before this command arrived.
      if (attempt % 10 === 9) await ensureWorker(directory)
      continue
    }
    await rm(responsePath, { force: true })
    if (response.error) throw failure(response.error, response.status)
    return response.result
  }
  throw failure('Queue worker did not respond.', 503)
}
export function parseBaseCommand(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) {
    throw failure('Base command must be a non-empty line of at most 4096 characters.')
  }
  const args = []
  let current = ''
  let quoted = null
  let escaped = false
  let started = false
  for (const char of input) {
    if (escaped) { current += char; escaped = false; started = true; continue }
    if (quoted === "'") {
      if (char === "'") quoted = null
      else current += char
      continue
    }
    if (char === '\\') { escaped = true; started = true; continue }
    if (quoted) {
      if (char === quoted) quoted = null
      else current += char
      continue
    }
    if (char === "'" || char === '"') { quoted = char; started = true; continue }
    if (/\s/.test(char)) {
      if (started) { args.push(current); current = ''; started = false }
      continue
    }
    if (/[;&|><\x60$]/.test(char)) throw failure('Base command cannot contain shell operators. Quote literal argument characters.')
    current += char
    started = true
  }
  if (quoted || escaped) throw failure('Base command has an unclosed quote or escape.')
  if (started) args.push(current)
  if (!args[0] || args[0].includes('{target}')) throw failure('Base command needs an executable before its arguments.')
  return args
}
async function resolveBinary(name, override, cwd) {
  if (override) {
    await access(override, constants.X_OK).catch(() => { throw failure(name + ' executable is unavailable: ' + override, 422) })
    return override
  }
  if (name.includes('/')) {
    const path = resolve(cwd, name)
    await access(path, constants.X_OK).catch(() => { throw failure('Executable is unavailable: ' + path, 422) })
    return path
  }
  const options = (process.env.PATH || '').split(':').filter(Boolean).map(dir => join(dir, name))
  if (name === 'strix' && process.env.HOME) options.push(join(process.env.HOME, '.strix/bin/strix'))
  for (const path of options) {
    try { await access(path, constants.X_OK); return path } catch {}
  }
  throw failure(name + ' executable was not found on PATH.', 422)
}
async function kittyBinary(directory) {
  return resolveBinary('kitty', process.env.STRIX_UI_KITTY_BIN, dirname(directory))
}
async function commandForJob(directory, job) {
  const words = parseBaseCommand(job.baseCommand || 'strix -n')
  const name = words.shift()
  const executable = await resolveBinary(name, name === 'strix' ? process.env.STRIX_UI_STRIX_BIN : null, dirname(directory))
  const hasPlaceholder = words.some(word => word.includes('{target}'))
  let args
  if (hasPlaceholder) args = words.map(word => word.replaceAll('{target}', job.target))
  else if (['--target', '-t'].includes(words.at(-1))) args = [...words, job.target]
  else if (words.at(-1) === '--target=') args = [...words.slice(0, -1), '--target=' + job.target]
  else args = [...words, '--target', job.target]
  return { executable, args }
}
function validateTarget(value) {
  if (typeof value !== 'string') throw failure('Targets must be strings.')
  const target = value.trim()
  if (!target || target.length > 2048 || /[\x00-\x1f\x7f]/.test(target)) {
    throw failure('Each target must be one non-empty line of at most 2048 characters.')
  }
  return target
}
function moveQueued(jobs, id, toIndex) {
  const queued = jobs.filter(job => job.status === 'queued')
  const moving = queued.find(job => job.id === id)
  if (!moving) throw failure('Only queued jobs can be moved.', 409)
  if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= queued.length) throw failure('Invalid queue position.')
  queued.splice(queued.indexOf(moving), 1)
  queued.splice(toIndex, 0, moving)
  const iterator = queued[Symbol.iterator]()
  return jobs.map(job => job.status === 'queued' ? iterator.next().value : job)
}
async function applyCommand(directory, state, command) {
  const type = command?.type
  if (type === 'enqueue') {
    if (basename(directory) !== 'strix_runs') throw failure('Launch requires a directory named strix_runs.', 422)
    if (!Array.isArray(command.targets) || command.targets.length < 1 || command.targets.length > 500) throw failure('Provide 1 to 500 targets.')
    const targets = command.targets.map(validateTarget)
    const baseCommand = command.baseCommand === undefined ? 'strix -n' : command.baseCommand
    parseBaseCommand(baseCommand)
    await kittyBinary(directory)
    await commandForJob(directory, { baseCommand, target: targets[0] })
    for (const target of targets) {
      state.jobs.push({
        id: randomUUID(), target, baseCommand, status: 'queued', createdAt: now(),
        startedAt: null, endedAt: null, runId: null, error: null, exitCode: null,
      })
    }
  } else if (type === 'settings') {
    if (!Number.isInteger(command.maxConcurrent) || command.maxConcurrent < 1 || command.maxConcurrent > 16) throw failure('Concurrency must be between 1 and 16.')
    state.maxConcurrent = command.maxConcurrent
  } else if (type === 'move') {
    state.jobs = moveQueued(state.jobs, command.id, command.toIndex)
  } else if (type === 'remove') {
    const index = state.jobs.findIndex(job => job.id === command.id)
    if (index < 0) throw failure('Queue job not found.', 404)
    if (state.jobs[index].status !== 'queued') throw failure('Only queued jobs can be removed.', 409)
    state.jobs.splice(index, 1)
  } else throw failure('Unknown queue command.')
  state.updatedAt = now()
  const p = layout(directory)
  await writeQueueStore(p.queue, state)
  return expose(state, process.pid, await scanSafety(directory, state))
}
async function drainCommands(directory, state) {
  const p = layout(directory)
  const names = (await readdir(p.inbox)).filter(name => name.endsWith('.json')).sort()
  for (const name of names) {
    const path = join(p.inbox, name)
    let response
    try {
      const command = await readJSON(path, null)
      if (!command) continue
      response = { result: await applyCommand(directory, state, command) }
    } catch (error) {
      response = { error: error.message, status: error.status ?? 500 }
    }
    await atomicJSON(join(p.replies, name), response)
    await rm(path, { force: true })
  }
}
async function claimRun(directory, job, existing) {
  const p = layout(directory)
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || existing.has(entry.name)) continue
    let run
    try { run = await readJSON(join(directory, entry.name, 'run.json'), null) }
    catch { continue }
    if (!run || !Array.isArray(run.targets_info) || !run.targets_info.some(target =>
      target?.original === job.target || target?.details?.target_url === job.target)) continue
    try {
      await mkdir(join(p.claims, entry.name), { mode: 0o700 })
      return entry.name
    } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  return null
}
async function runJob(directory, id) {
  const p = await initialize(directory)
  const state = p.state
  const job = state.jobs.find(item => item.id === id)
  if (!job) throw failure('Queue job missing.', 404)
  const { executable, args } = await commandForJob(directory, job)
  const existing = new Set((await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name))
  const runtimePath = join(p.runtime, id + '.json')
  let runId = null
  const child = spawn(executable, args, {
    cwd: dirname(directory), stdio: 'inherit', env: process.env,
  })
  const began = { pid: process.pid, strixPid: child.pid, startedAt: now() }
  await atomicJSON(runtimePath, began)
  let scanning = false
  const findRun = async () => {
    if (runId || scanning) return
    scanning = true
    try {
      const found = await claimRun(directory, job, existing)
      if (found) {
        runId = found
        await atomicJSON(runtimePath, { ...began, runId })
      }
    } finally { scanning = false }
  }
  const watcher = setInterval(() => { findRun().catch(() => {}) }, 400)
  const outcome = await new Promise(resolve => {
    child.once('error', error => resolve({ exitCode: 1, error: error.message }))
    child.once('exit', (code, signal) => resolve({ exitCode: code ?? 1, error: signal ? 'Strix received ' + signal : null }))
  })
  clearInterval(watcher)
  if (!runId) await findRun().catch(() => {})
  let recordedStatus = null
  if (runId) {
    const record = await readJSON(join(directory, runId, 'run.json'), null).catch(() => null)
    recordedStatus = record?.status ?? null
  }
  await atomicJSON(runtimePath, {
    ...began, runId, recordedStatus, endedAt: now(), ...outcome,
  })
  process.exitCode = outcome.exitCode === 2 ? 0 : outcome.exitCode
}
async function reconcile(directory, state) {
  const p = layout(directory)
  let changed = false
  for (const job of state.jobs) {
    if (!['starting', 'running'].includes(job.status)) continue
    const runtime = await readJSON(join(p.runtime, job.id + '.json'), null).catch(() => null) ??
      await readJSON(join(p.legacyRuntime, job.id + '.json'), null).catch(() => null)
    if (runtime?.runId && job.runId !== runtime.runId) {
      job.runId = runtime.runId
      changed = true
    }
    if (runtime?.endedAt) {
      job.endedAt = runtime.endedAt
      job.exitCode = runtime.exitCode
      const reported = String(runtime.recordedStatus || '').toLowerCase()
      const failed = ['failed', 'error', 'stopped', 'aborted', 'cancelled', 'canceled'].includes(reported)
      job.status = failed || ![0, 2].includes(runtime.exitCode) ? 'failed' : 'completed'
      job.error = runtime.error || (job.status === 'failed' ? 'Strix ended with status ' + (reported || runtime.exitCode) : null)
      changed = true
      continue
    }
    if ((runtime?.pid && alive(runtime.pid)) || (runtime?.strixPid && alive(runtime.strixPid))) {
      if (job.status !== 'running') { job.status = 'running'; changed = true }
      continue
    }
    if (job.status === 'running' || Date.now() - Date.parse(job.startedAt) > 15_000) {
      job.status = 'failed'
      job.endedAt = now()
      job.error = 'Kitty or the scan process stopped without recording completion.'
      changed = true
    }
  }
  if (changed) {
    state.updatedAt = now()
    await writeQueueStore(p.queue, state)
  }
}
async function launch(directory, state) {
  const count = state.jobs.filter(job => ['starting', 'running'].includes(job.status)).length
  const candidates = state.jobs.filter(job => job.status === 'queued')
  if (!candidates.length) return false
  // The safety policy is stricter than the stored concurrency ceiling: wait
  // until no managed or external Strix scan remains active in this directory.
  if (count) return true
  if ((await scanSafety(directory, state)).blocked) return true
  let kittyBinaryPath
  try { kittyBinaryPath = await kittyBinary(directory) }
  catch (error) {
    for (const job of candidates) {
      job.status = 'failed'
      job.endedAt = now()
      job.error = error.message
    }
    state.updatedAt = now()
    await writeQueueStore(layout(directory).queue, state)
    return false
  }
  for (const job of candidates) {
    let executable
    try { ({ executable } = await commandForJob(directory, job)) }
    catch (error) {
      job.status = 'failed'
      job.endedAt = now()
      job.error = error.message
      state.updatedAt = now()
      await writeQueueStore(layout(directory).queue, state)
      continue
    }
    if ((await scanSafety(directory, state)).blocked) return true
    job.status = 'starting'
    job.startedAt = now()
    state.updatedAt = now()
    await writeQueueStore(layout(directory).queue, state)
    // Recheck after the database write as well: an independent Strix process
    // may have appeared while the job was being prepared.
    if ((await scanSafety(directory, { jobs: state.jobs.filter(item => item.id !== job.id) })).blocked) {
      job.status = 'queued'
      job.startedAt = null
      state.updatedAt = now()
      await writeQueueStore(layout(directory).queue, state)
      return true
    }
    const title = 'Strix - ' + job.target.slice(0, 85)
    try {
      const kitty = spawn(kittyBinaryPath, [
        '--detach', '--hold', '--directory', dirname(directory), '--title', title,
        process.execPath, script, '--run-job', directory, job.id,
      ], {
        cwd: dirname(directory), detached: true, stdio: 'ignore',
        env: { ...process.env, STRIX_UI_STRIX_BIN: executable },
      })
      kitty.unref()
      kitty.once('error', async error => {
        job.status = 'failed'
        job.endedAt = now()
        job.error = 'Could not open Kitty: ' + error.message
        await writeQueueStore(layout(directory).queue, state).catch(() => {})
      })
    } catch (error) {
      job.status = 'failed'
      job.endedAt = now()
      job.error = 'Could not open Kitty: ' + error.message
      await writeQueueStore(layout(directory).queue, state)
    }
    // Never create a second Kitty window in the same pass, even if the user
    // previously saved a concurrency setting larger than one.
    break
  }
  return false
}
async function manage(directory) {
  const p = await initialize(directory)
  let pid
  for (let attempt = 0; attempt < 25; attempt++) {
    pid = await lockPid(p)
    if (pid) break
    await wait(40)
  }
  if (pid !== process.pid) throw failure('Another worker manages this directory.', 409)
  let stopping = false
  const stop = () => { stopping = true }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  try {
    // This process is the only queue writer. Keep its state in memory rather
    // than parsing the full job history on every poll.
    const state = p.state
    while (!stopping) {
      await drainCommands(directory, state)
      await reconcile(directory, state)
      const blocked = await launch(directory, state)
      // Retire the worker when there is no work. A later command starts a new
      // manager, so completed histories do not keep a Node process alive.
      if (!state.jobs.some(job => ['queued', 'starting', 'running'].includes(job.status))) break
      await wait(blocked ? 2500 : 450)
    }
  } finally {
    if (await lockPid(p) === process.pid) await rm(p.lock, { recursive: true, force: true })
  }
}
if (process.argv[1] === script) {
  const [, , mode, directory, id] = process.argv
  const operation = mode === '--manager' ? manage(directory) :
    mode === '--run-job' ? runJob(directory, id) : Promise.reject(failure('Unknown worker mode'))
  operation.catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
