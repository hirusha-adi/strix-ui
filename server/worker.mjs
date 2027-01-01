#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, readlink, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readIndexJson } from './index-json.mjs'
import { openFile } from './runs.mjs'
import { readQueueStore, writeQueueStore } from './queue-db.mjs'
import { cleanupViewer, prepareViewer, startViewer, steerViewer, viewerAvailable } from './strix-viewer.mjs'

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

function runTargets(record) {
  const targets = Array.isArray(record?.targets_info) ? record.targets_info : []
  return targets.map(target => typeof target === 'string' ? target :
    target?.original || target?.details?.target_url)
    .filter(target => typeof target === 'string' && !!target)
}

async function inspectRun(directory, name) {
  const path = join(directory, name, 'run.json')
  let info
  try { info = await lstat(path) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    const folder = await lstat(join(directory, name))
    return Date.now() - folder.mtimeMs < 60_000 ?
      { id: name, target: name, status: 'starting', active: true, startedAt: NaN, endedAt: NaN } : null
  }
  if (!info.isFile() || info.isSymbolicLink()) throw failure('Run metadata is not a regular file.', 422)
  const cached = runSafetyCache.get(path)
  if (cached?.size === info.size && cached?.modified === info.mtimeMs) return cached.run
  const file = await openFile(directory, `${name}/run.json`)
  let record
  try { record = await readIndexJson(file, 'run.json') }
  finally { await file.close() }
  const status = String(record?.status || 'unknown').trim().toLowerCase()
  const recordedEnd = Date.parse(record?.end_time || '')
  const targets = runTargets(record)
  const run = {
    id: name, target: targets[0] || name, targets, status,
    // Completed is authoritative for queue handoff. An end timestamp alone
    // does not prove that the scan's recorded status reached completion.
    active: !terminalRunStates.has(status),
    startedAt: Date.parse(record?.start_time || ''),
    // Some Strix revisions set Completed before recording end_time. The
    // metadata write itself supplies a conservative cutoff for attribution.
    endedAt: Number.isFinite(recordedEnd) ? recordedEnd : status === 'completed' ? info.mtimeMs : NaN,
  }
  runSafetyCache.set(path, { size: info.size, modified: info.mtimeMs, run })
  return run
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

let clockInfo
async function linuxClock() {
  if (clockInfo !== undefined) return clockInfo
  try {
    const ticks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 2000 }).trim())
    const boot = Number((await readFile('/proc/stat', 'utf8')).match(/^btime (\d+)$/m)?.[1])
    clockInfo = ticks > 0 && Number.isFinite(boot) ? { ticks, boot } : null
  } catch { clockInfo = null }
  return clockInfo
}

async function processInfo(pid, cwd) {
  if (process.platform !== 'linux') return null
  const folder = '/proc/' + pid
  try {
    const [command, comm, detail, folderInfo, working, clock] = await Promise.all([
      readFile(folder + '/cmdline', 'utf8'), readFile(folder + '/comm', 'utf8'),
      readFile(folder + '/stat', 'utf8'), stat(folder),
      cwd === undefined ? readlink(folder + '/cwd').catch(() => '') : cwd,
      linuxClock(),
    ])
    // `comm` may contain spaces or parentheses, so parse fields after its
    // final closing parenthesis. Field 22 is the immutable process start tick.
    const fields = detail.slice(detail.lastIndexOf(')') + 2).trim().split(/\s+/)
    const startedTick = fields[19]
    if (!startedTick || !/^\d+$/.test(startedTick)) return null
    return {
      pid, ppid: Number(fields[1]), state: fields[0], startedTick,
      startedAt: clock ? (clock.boot + Number(startedTick) / clock.ticks) * 1000 : NaN,
      folderModifiedAt: folderInfo.mtimeMs,
      cwd: working, comm: comm.trim(),
      args: command.split('\0').filter(Boolean),
    }
  } catch { return null }
}

async function localStrixProcesses(directory) {
  if (process.platform !== 'linux') return []
  const parent = dirname(directory)
  const entries = await readdir('/proc', { withFileTypes: true })
  const processes = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry.name)) continue
    const cwd = await readlink('/proc/' + entry.name + '/cwd').catch(() => '')
    if (cwd !== parent && cwd !== directory) continue
    const process = await processInfo(Number(entry.name), cwd)
    if (process && process.state !== 'Z' && strixCommand(process.args, process.comm)) processes.push(process)
  }
  return processes
}

export async function hasLocalStrixProcess(directory) {
  return (await localStrixProcesses(directory)).length > 0
}

function sameProcess(left, right) {
  return left.pid === right.pid && left.startedTick === right.startedTick
}

async function childPids(pid) {
  const tasks = await readdir('/proc/' + pid + '/task').catch(() => [])
  const children = new Set()
  for (const task of tasks) {
    if (!/^\d+$/.test(task)) continue
    const content = await readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')
    for (const value of content.trim().split(/\s+/)) if (/^\d+$/.test(value)) children.add(Number(value))
  }
  return [...children]
}

async function processTree(root) {
  const tree = [root]
  const seen = new Set([root.pid])
  for (let index = 0; index < tree.length && tree.length < 256; index++) {
    const parent = tree[index]
    for (const pid of await childPids(parent.pid)) {
      if (seen.has(pid)) continue
      seen.add(pid)
      const child = await processInfo(pid)
      if (child && child.ppid === parent.pid && child.state !== 'Z' &&
          child.startedAt >= root.startedAt - 1000) tree.push(child)
    }
  }
  if (tree.length >= 256) throw failure('Scan process tree is too large to close safely.', 503)
  return tree
}

async function signalKnownProcess(expected, signal) {
  if (expected.pid === process.pid) return false
  const current = await processInfo(expected.pid)
  if (!current || !sameProcess(expected, current) || current.state === 'Z') return false
  try { process.kill(expected.pid, signal); return true }
  catch (error) { if (error.code === 'ESRCH') return false; throw error }
}

async function closeProcessTree(root, closing) {
  const current = await processInfo(root.pid)
  if (!current || !sameProcess(root, current)) return
  // Capture the parent chain before signalling its root. Never signal a shell,
  // a process group, or another PID merely because it shares a target or cwd.
  const tree = await processTree(current)
  for (const process of tree.reverse()) {
    if (closing.has(process.pid)) continue
    // SIGTERM cannot be handled by a stopped Strix process. This also lets
    // completion cleanup recover a scan that finished just before a pause.
    if (process.state === 'T') await signalKnownProcess(process, 'SIGCONT')
    if (await signalKnownProcess(process, 'SIGTERM')) {
      closing.set(process.pid, { ...process, sentAt: Date.now(), forced: false })
    }
  }
}

async function hasMatchingAncestor(process, candidates) {
  let parentPid = process.ppid
  const seen = new Set([process.pid])
  for (let depth = 0; parentPid > 1 && depth < 32 && !seen.has(parentPid); depth++) {
    seen.add(parentPid)
    const parent = await processInfo(parentPid)
    if (!parent) return false
    const candidate = candidates.get(parentPid)
    if (candidate && sameProcess(candidate, parent)) return true
    parentPid = parent.ppid
  }
  return false
}

async function advanceClosures(closing) {
  for (const [pid, process] of closing) {
    const current = await processInfo(pid)
    if (!current || !sameProcess(process, current) || current.state === 'Z') {
      closing.delete(pid)
    } else if (!process.forced && Date.now() - process.sentAt >= 3000) {
      await signalKnownProcess(process, 'SIGKILL')
      process.forced = true
    }
  }
  return closing.size > 0
}

async function closeCompletedScans(directory, closing) {
  await advanceClosures(closing)
  const processes = await localStrixProcesses(directory)
  if (!processes.length) return { closing: closing.size > 0, local: false }
  const runs = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      const run = await inspectRun(directory, entry.name)
      if (run) runs.push(run)
    } catch {
      // An incomplete run.json never grants permission to terminate a PID.
    }
  }
  const activeTargets = new Set(runs.filter(run => run.active).flatMap(run => run.targets))
  const completed = runs.filter(run => run.status === 'completed' &&
    Number.isFinite(run.startedAt) && Number.isFinite(run.endedAt))
  const candidates = new Map()
  for (const process of processes) {
    const target = strixTarget(process.args)
    if (!target || activeTargets.has(target) || !Number.isFinite(process.startedAt)) continue
    // /proc/stat btime has second precision. Require the independent proc
    // directory timestamp to agree and to predate the Completed write, so a
    // new same-target process born just afterwards cannot be terminated.
    if (!Number.isFinite(process.folderModifiedAt) ||
        Math.abs(process.folderModifiedAt - process.startedAt) > 5000) continue
    const birth = Math.max(process.startedAt, process.folderModifiedAt)
    const matches = completed.filter(run => run.targets.includes(target) &&
      birth >= run.startedAt - 30_000 &&
      birth <= Math.min(run.startedAt + 1000, run.endedAt))
    if (matches.length !== 1) continue
    const group = candidates.get(matches[0].id) || []
    group.push(process)
    candidates.set(matches[0].id, group)
  }
  for (const group of candidates.values()) {
    const byPid = new Map(group.map(process => [process.pid, process]))
    const roots = []
    for (const process of group) if (!(await hasMatchingAncestor(process, byPid))) roots.push(process)
    // Multiple independent roots could represent a newer scan of the same
    // target without its own run folder yet. Never guess which one to close.
    if (roots.length === 1 && !closing.has(roots[0].pid)) await closeProcessTree(roots[0], closing)
  }
  return { closing: closing.size > 0, local: processes.length > 0 }
}

async function runningStrixProcesses(directory, knownTargets) {
  const active = []
  const seen = new Set(knownTargets)
  for (const process of await localStrixProcesses(directory)) {
    if (process.comm === 'strix-tui' && knownTargets.size) continue
    const target = strixTarget(process.args) || `Strix process ${process.pid}`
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
        const run = await inspectRun(directory, entry.name)
        if (run?.active) {
          activeRuns.push({ id: run.id, target: run.target, status: run.status })
          knownTargets.add(run.target)
        }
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
  const words = parseBaseCommand(job.baseCommand || 'strix')
  const name = words.shift()
  const executable = await resolveBinary(name, name === 'strix' ? process.env.STRIX_UI_STRIX_BIN : null, dirname(directory))
  const hasPlaceholder = words.some(word => word.includes('{target}'))
  let args
  if (hasPlaceholder) args = words.map(word => word.replaceAll('{target}', job.target))
  else if (['--target', '-t'].includes(words.at(-1))) args = [...words, job.target]
  else if (words.at(-1) === '--target=') args = [...words.slice(0, -1), '--target=' + job.target]
  else args = [...words, '--target', job.target]
  const instruction = launchInstruction(job)
  if (instruction) args.push('--instruction', instruction)
  return { executable, args }
}
function interactiveStrix(job) {
  const words = parseBaseCommand(job.baseCommand || 'strix')
  return basename(words[0]) === 'strix' &&
    !words.includes('-n') && !words.includes('--non-interactive')
}
const instructionPresets = {
  one: 'Use only one agent at a time.',
  two: 'Use a maximum of two agents at a time.',
  three: 'Use a maximum of three agents at a time.',
}
function validatePrompt(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16_384 || /[\x00\x7f]/.test(value)) {
    throw failure('Instruction must be non-empty and at most 16384 characters.')
  }
  return value.trim()
}
function launchInstruction(job) {
  const preset = instructionPresets[job.instructionPreset] || ''
  const custom = job.customPrompt || ''
  return [preset, custom].filter(Boolean).join('\n\n')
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
    const baseCommand = command.baseCommand === undefined ? 'strix' : command.baseCommand
    parseBaseCommand(baseCommand)
    const instructionPreset = command.instructionPreset ?? ''
    if (typeof instructionPreset !== 'string' ||
        (instructionPreset && !Object.hasOwn(instructionPresets, instructionPreset))) {
      throw failure('Instruction preset must be one, two, three, or empty.')
    }
    const customPrompt = command.customPrompt === undefined || command.customPrompt === '' ? '' : validatePrompt(command.customPrompt)
    await kittyBinary(directory)
    await commandForJob(directory, { baseCommand, target: targets[0], instructionPreset, customPrompt })
    for (const target of targets) {
      state.jobs.push({
        id: randomUUID(), target, baseCommand, instructionPreset, customPrompt,
        status: 'queued', createdAt: now(),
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
  } else if (type === 'pause' || type === 'resume') {
    await setRunPaused(directory, state, command.runId, type === 'pause')
  } else if (type === 'instruction') {
    const job = state.jobs.find(item => item.runId === command.runId && item.status === 'running')
    if (!job || !interactiveStrix(job)) throw failure('This run cannot accept live instructions.', 409)
    const root = await activeControlledProcess(directory, job)
    if (!root || root.state === 'T') throw failure('Resume the active scan before sending instructions.', 409)
    const run = await inspectRun(directory, command.runId).catch(() => null)
    if (!run?.active) throw failure('This scan has already ended.', 409)
    await steerViewer(layout(directory).runtime, job.id, null, command.prompt)
  } else throw failure('Unknown queue command.')
  state.updatedAt = now()
  const p = layout(directory)
  await writeQueueStore(p.queue, state)
  return expose(state, process.pid, await scanSafety(directory, state))
}
async function activeControlledProcess(directory, job) {
  const p = layout(directory)
  const runtime = await readJSON(join(p.runtime, job.id + '.json'), null).catch(() => null)
  if (!runtime?.strixPid || !runtime.strixStartedTick || runtime.endedAt) return null
  const process = await processInfo(runtime.strixPid)
  return process && process.startedTick === runtime.strixStartedTick &&
    process.state !== 'Z' ? process : null
}
async function setRunPaused(directory, state, runId, paused) {
  const job = state.jobs.find(item => item.runId === runId && item.status === 'running')
  if (!job) throw failure('This run is not an active managed scan.', 409)
  const root = await activeControlledProcess(directory, job)
  if (!root) throw failure('Could not verify the active Strix process.', 409)
  const run = await inspectRun(directory, runId).catch(() => null)
  if (!run?.active) throw failure('This scan has already ended.', 409)
  const tree = await processTree(root)
  const order = paused ? tree : [...tree].reverse()
  const signaled = []
  try {
    for (const process of order) {
      if (await signalKnownProcess(process, paused ? 'SIGSTOP' : 'SIGCONT')) signaled.push(process)
      else if (sameProcess(process, root)) throw failure('The Strix process exited during the control request.', 409)
    }
    let confirmed = false
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = await processInfo(root.pid)
      if (!current || !sameProcess(root, current) || current.state === 'Z') {
        throw failure('The Strix process exited during the control request.', 409)
      }
      if ((current.state === 'T') === paused) { confirmed = true; break }
      await wait(50)
    }
    if (!confirmed) throw failure('Strix did not acknowledge the pause state.', 503)
  } catch (error) {
    for (const process of signaled.reverse()) {
      await signalKnownProcess(process, paused ? 'SIGCONT' : 'SIGSTOP').catch(() => {})
    }
    throw error
  }
  job.paused = paused
}
export async function runControl(directory, runId) {
  const p = await initialize(directory)
  const job = p.state.jobs.find(item => item.runId === runId && item.status === 'running')
  const root = job && await activeControlledProcess(directory, job)
  const run = root && await inspectRun(directory, runId).catch(() => null)
  const controllable = !!(root && run?.active)
  const paused = controllable && root.state === 'T'
  const instructionMode = job ? interactiveStrix(job) ? 'interactive' : 'headless' : 'unmanaged'
  const canInstruct = controllable && !paused && instructionMode === 'interactive' &&
    await viewerAvailable(p.runtime, job.id)
  const viewerError = instructionMode === 'interactive' && !canInstruct ?
    await readJSON(join(p.runtime, job.id + '.viewer-error.json'), null).catch(() => null) : null
  return {
    controllable,
    canInstruct,
    paused,
    instructionMode,
    instructionError: viewerError?.error || null,
    status: job?.status || 'unmanaged',
  }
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
async function runJob(directory, id, socketPath) {
  const p = await initialize(directory)
  const state = p.state
  const job = state.jobs.find(item => item.id === id)
  if (!job) throw failure('Queue job missing.', 404)
  const { executable, args } = await commandForJob(directory, job)
  const existing = new Set((await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name))
  const runtimePath = join(p.runtime, id + '.json')
  const viewerErrorPath = join(p.runtime, id + '.viewer-error.json')
  let runId = null
  const child = spawn(executable, args, {
    cwd: dirname(directory), stdio: 'inherit', env: process.env,
  })
  let strixProcess = null
  for (let attempt = 0; attempt < 20 && !strixProcess; attempt++) {
    strixProcess = await processInfo(child.pid)
    if (!strixProcess) await wait(50)
  }
  const began = {
    pid: process.pid, strixPid: child.pid,
    strixStartedTick: strixProcess?.startedTick || null,
    startedAt: now(),
  }
  await atomicJSON(runtimePath, began)
  let scanning = false
  let observing = false
  let completionTask = null
  let completionError = null
  let viewerTask = null
  let lastViewerAttempt = 0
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
  const closeCompletedChild = async () => {
    if (!alive(child.pid)) return
    const closing = new Map()
    const root = await processInfo(child.pid)
    if (!root) throw failure('Could not verify the scan process tree for shutdown.', 503)
    await closeProcessTree(root, closing)
    if (alive(child.pid) && !closing.has(child.pid)) {
      throw failure('Could not signal the verified scan process for shutdown.', 503)
    }
    while (true) {
      const pending = await advanceClosures(closing)
      if (!alive(child.pid) && !pending) break
      await wait(100)
    }
  }
  const observe = async () => {
    if (observing || completionTask) return
    observing = true
    try {
      await findRun()
      if (!runId) return
      const run = await inspectRun(directory, runId).catch(() => null)
      if (socketPath && !viewerTask && run?.active &&
          Date.now() - lastViewerAttempt >= 10_000 &&
          (await processInfo(child.pid))?.state !== 'T') {
        const socket = await lstat(socketPath).catch(() => null)
        if (socket?.isSocket()) {
          lastViewerAttempt = Date.now()
          viewerTask = startViewer(socketPath, await kittyBinary(directory), p.runtime, id)
            .then(async ready => { await rm(viewerErrorPath, { force: true }); return ready })
            .catch(async error => {
              await atomicJSON(viewerErrorPath, { error: error.message, at: now() }).catch(() => {})
              lastViewerAttempt = Date.now()
              viewerTask = null
              return false
            })
        }
      }
      if (run?.status === 'completed') {
        completionTask = closeCompletedChild().catch(error => { completionError = error })
      }
    } finally { observing = false }
  }
  const watcher = setInterval(() => { observe().catch(() => {}) }, 400)
  const outcome = await new Promise(resolve => {
    child.once('error', error => resolve({ exitCode: 1, error: error.message }))
    child.once('exit', (code, signal) => resolve({ exitCode: code ?? 1, error: signal ? 'Strix received ' + signal : null }))
  })
  clearInterval(watcher)
  if (completionTask) await completionTask
  if (completionError) {
    // Keep the runner alive so the manager cannot start another target while
    // closure of this scan's process tree is uncertain.
    await atomicJSON(runtimePath, { ...began, runId, closeError: completionError.message })
    await new Promise(() => { setInterval(() => {}, 60_000) })
  }
  if (!runId) await findRun().catch(() => {})
  const recordedStatus = runId ? (await inspectRun(directory, runId).catch(() => null))?.status ?? null : null
  const completed = recordedStatus === 'completed' || !!completionTask
  await atomicJSON(runtimePath, {
    ...began, runId, recordedStatus, endedAt: now(),
    ...(completed ? { exitCode: 2, error: null } : outcome),
  })
  if (viewerTask) await viewerTask
  if (socketPath) await cleanupViewer(p.runtime, id).catch(() => {})
  await rm(viewerErrorPath, { force: true })
  process.exitCode = completed || outcome.exitCode === 2 ? 0 : outcome.exitCode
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
    if (runtime?.closeError && job.error !== `Could not close completed scan: ${runtime.closeError}`) {
      job.error = `Could not close completed scan: ${runtime.closeError}`
      changed = true
    }
    if (runtime?.endedAt) {
      job.endedAt = runtime.endedAt
      job.exitCode = runtime.exitCode
      const reported = String(runtime.recordedStatus || '').toLowerCase()
      const failed = ['failed', 'error', 'stopped', 'aborted', 'cancelled', 'canceled'].includes(reported)
      job.status = reported === 'completed' ? 'completed' :
        failed || ![0, 2].includes(runtime.exitCode) ? 'failed' : 'completed'
      job.error = runtime.error || (job.status === 'failed' ? 'Strix ended with status ' + (reported || runtime.exitCode) : null)
      if (job.paused) job.paused = false
      changed = true
      continue
    }
    if ((runtime?.pid && alive(runtime.pid)) || (runtime?.strixPid && alive(runtime.strixPid))) {
      if (job.status !== 'running') { job.status = 'running'; changed = true }
      if (runtime?.strixStartedTick) {
        const root = await activeControlledProcess(directory, job)
        const paused = root?.state === 'T'
        if (job.paused !== paused) { job.paused = paused; changed = true }
      }
      continue
    }
    if (job.status === 'running' || Date.now() - Date.parse(job.startedAt) > 15_000) {
      job.status = 'failed'
      job.endedAt = now()
      job.error = 'Kitty or the scan process stopped without recording completion.'
      job.paused = false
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
      const viewer = interactiveStrix(job) ? await prepareViewer(layout(directory).runtime, job.id) : null
      const kitty = spawn(kittyBinaryPath, [
        ...(viewer ? ['-o', 'allow_remote_control=socket-only', '--listen-on', 'unix:' + viewer.socketPath] : []),
        '--detach', '--directory', dirname(directory), '--title', title,
        process.execPath, script, '--run-job', directory, job.id, ...(viewer ? [viewer.socketPath] : []),
      ], {
        cwd: dirname(directory), detached: true, stdio: 'ignore',
        env: { ...process.env, STRIX_UI_STRIX_BIN: executable,
          ...(viewer ? { BROWSER: viewer.browserPath } : {}) },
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
    const closing = new Map()
    while (!stopping) {
      await drainCommands(directory, state)
      await reconcile(directory, state)
      // A detached manager also supervises local Strix processes until their
      // run metadata reaches Completed. Browsing/API reads remain read-only.
      const cleanup = await closeCompletedScans(directory, closing)
      // A descendant can change cwd or command line during shutdown. Keep
      // the handoff closed until every PID in the verified tree is gone.
      const blocked = cleanup.closing ? true : await launch(directory, state)
      // Retire the worker when there is no work. A later command starts a new
      // manager, so completed histories do not keep a Node process alive.
      if (!state.jobs.some(job => ['queued', 'starting', 'running'].includes(job.status)) &&
          !cleanup.closing && !cleanup.local) break
      // Interactive controls travel through this inbox, so keep the manager
      // responsive while one of its own scans is active.
      await wait(cleanup.closing ? 250 :
        state.jobs.some(job => ['starting', 'running'].includes(job.status)) ? 450 :
        blocked || cleanup.local ? 2500 : 450)
    }
  } finally {
    if (await lockPid(p) === process.pid) await rm(p.lock, { recursive: true, force: true })
  }
}
if (process.argv[1] === script) {
  const [, , mode, directory, id, socketPath] = process.argv
  const operation = mode === '--manager' ? manage(directory) :
    mode === '--run-job' ? runJob(directory, id, socketPath) : Promise.reject(failure('Unknown worker mode'))
  operation.catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
