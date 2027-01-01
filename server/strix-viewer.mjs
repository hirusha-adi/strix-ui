import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const fail = (message, status = 503) => Object.assign(new Error(message), { status })

function checkId(jobId) {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw fail('Invalid scan job ID.', 400)
}

function paths(runtimeDir, jobId) {
  checkId(jobId)
  const socketDir = join(tmpdir(), 'strix-ui-kitty-' + (process.getuid?.() ?? 'user'))
  return {
    socketDir,
    socketPath: join(socketDir, jobId + '.sock'),
    browserPath: join(socketDir, jobId + '.mjs'),
    urlPath: join(runtimeDir, jobId + '.viewer-url.json'),
  }
}

export function viewerSocketPath(runtimeDir, jobId) {
  return paths(runtimeDir, jobId).socketPath
}

// Kitty's Unix socket is short enough for AF_UNIX even when the project path
// is long. The owner-only parent protects its remote-control endpoint.
async function privateSocketDirectory(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() ||
      (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077)) {
    throw fail('Kitty control directory is not private.', 422)
  }
}

export async function prepareViewer(runtimeDir, jobId) {
  const p = paths(runtimeDir, jobId)
  await privateSocketDirectory(p.socketDir)
  if (Buffer.byteLength(p.socketPath) > 100) throw fail('Kitty control socket path is too long.', 422)
  await rm(p.socketPath, { force: true })
  await rm(p.urlPath, { force: true })
  const source = `#!/usr/bin/env node
import { renameSync, writeFileSync } from 'node:fs'
const path = ${JSON.stringify(p.urlPath)}
try {
  const url = new URL(process.argv[2] || '')
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
      !url.port || url.pathname !== '/' || !url.searchParams.get('token')) process.exit(1)
  const temporary = path + '.' + process.pid + '.tmp'
  writeFileSync(temporary, JSON.stringify({ url: url.href }), { mode: 0o600, flag: 'wx' })
  renameSync(temporary, path)
} catch { process.exit(1) }
`
  await writeFile(p.browserPath, source, { mode: 0o700 })
  return { browserPath: p.browserPath, socketPath: p.socketPath }
}

async function viewerUrl(runtimeDir, jobId) {
  const { urlPath } = paths(runtimeDir, jobId)
  let info
  try { info = await lstat(urlPath) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) {
    throw fail('Invalid Strix viewer connection file.', 422)
  }
  let value
  try { value = JSON.parse(await readFile(urlPath, 'utf8')).url }
  catch { throw fail('Invalid Strix viewer connection file.', 422) }
  let url
  try { url = new URL(value) }
  catch { throw fail('Invalid Strix viewer address.', 422) }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.pathname !== '/' || url.username || url.password || url.hash ||
      !url.searchParams.get('token')) throw fail('Invalid Strix viewer address.', 422)
  return url
}

async function request(url, options = {}) {
  try {
    return await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2500), ...options })
  } catch { throw fail('Strix viewer is unavailable.') }
}

async function viewerSession(runtimeDir, jobId) {
  const url = await viewerUrl(runtimeDir, jobId)
  if (!url) throw fail('Strix viewer is not ready.')
  const response = await request(url)
  if (response.status !== 200 && response.status !== 302 && response.status !== 303) {
    throw fail('Strix viewer rejected its connection token.')
  }
  const cookie = (response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie') || ''])
    .map(value => value.split(';', 1)[0])
    .find(value => /^strix_viewer_session_\d+=/.test(value))
  if (!cookie) throw fail('Strix viewer did not establish a session.')
  return { origin: url.origin, cookie }
}

async function viewerJSON(session, path, options = {}) {
  const response = await request(session.origin + path, {
    ...options,
    headers: { Cookie: session.cookie, ...options.headers },
  })
  if (!response.ok) throw fail('Strix viewer request failed (' + response.status + ').')
  try { return await response.json() }
  catch { throw fail('Strix viewer returned an invalid response.') }
}

export async function viewerAvailable(runtimeDir, jobId) {
  try {
    const session = await viewerSession(runtimeDir, jobId)
    return (await viewerJSON(session, '/api/capabilities')).can_steer === true
  } catch { return false }
}

export async function startViewer(socketPath, kittyBinaryPath, runtimeDir, jobId) {
  if (await viewerAvailable(runtimeDir, jobId)) return true
  const { socketPath: expected, urlPath } = paths(runtimeDir, jobId)
  if (socketPath !== expected) throw fail('Invalid Kitty control socket.', 400)
  await rm(urlPath, { force: true })
  let connected = false
  for (let attempt = 0; attempt < 80; attempt++) {
    const info = await lstat(socketPath).catch(() => null)
    if (info?.isSocket()) { connected = true; break }
    await wait(125)
  }
  if (!connected) throw fail('Kitty control socket did not open.')
  const deadline = Date.now() + 15_000
  for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
    try {
      await run(kittyBinaryPath, ['@', '--to', 'unix:' + socketPath,
        'send-key', '--match', 'all', 'ctrl+o'], { timeout: 5000 })
    } catch { /* The TUI may still be starting; retry after a short wait. */ }
    for (let poll = 0; poll < 32 && Date.now() < deadline; poll++) {
      if (await viewerAvailable(runtimeDir, jobId)) return true
      await wait(125)
    }
  }
  throw fail('Could not open the live Strix session controls.')
}

export async function steerViewer(runtimeDir, jobId, agentId, message) {
  if (typeof message !== 'string' || !message.trim() || message.length > 4000) {
    throw fail('Instruction must be 1 to 4000 characters.', 400)
  }
  const session = await viewerSession(runtimeDir, jobId)
  if ((await viewerJSON(session, '/api/capabilities')).can_steer !== true) {
    throw fail('This Strix session cannot accept instructions.', 409)
  }
  const transcript = await viewerJSON(session, '/api/transcript')
  const agents = Array.isArray(transcript.agents) ? transcript.agents : []
  const agent = agentId ? agents.find(item => item.id === agentId) :
    agents.find(item => item.parent_id == null && !['completed', 'failed', 'stopped'].includes(item.status)) ??
    agents.find(item => item.parent_id == null)
  if (!agent?.id) throw fail('The Strix coordinator is not available.', 409)
  const result = await viewerJSON(session, '/api/agents/steer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_id: agent.id, message: message.trim() }),
  })
  if (result.ok !== true) throw fail('Strix did not accept the instruction.', 409)
  return { ok: true, agentId: agent.id }
}

export async function cleanupViewer(runtimeDir, jobId) {
  const { socketPath, browserPath, urlPath } = paths(runtimeDir, jobId)
  await Promise.all([socketPath, browserPath, urlPath].map(path => rm(path, { force: true })))
}
