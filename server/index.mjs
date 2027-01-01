#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { basename, dirname, extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { invalid, listRuns, openFile, runStatus } from './runs.mjs'
import { readLog } from './log.mjs'
import { readLogSearch } from './log-search.mjs'
import { readAgentTimeline } from './agents.mjs'
import { readTable } from './table.mjs'
import { ensureWorker, hasLocalStrixProcess, readQueue, runControl, sendCommand } from './worker.mjs'
import { hasPendingQueueJobs } from './queue-db.mjs'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const mime = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

// Avoid a second, potentially very large, copy of the entire run index or
// SQLite page. pipeline observes HTTP backpressure and stops on disconnect.
async function jsonRows(res, metadata, key, rows) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  if (res.req.method === 'HEAD') return res.end()
  await pipeline(function* () {
    yield JSON.stringify(metadata).slice(0, -1) + ',"' + key + '":['
    let separator = ''
    for (const row of rows) {
      yield separator + JSON.stringify(row)
      separator = ','
    }
    yield ']}'
  }, res)
}

async function serveFile(res, file, type) {
  res.setHeader('Content-Type', type)
  await pipeline(file.createReadStream(), res)
}

function checkRun(id) {
  if (!id || id.startsWith('.') || /[/\\\0:]/.test(id)) throw invalid('Invalid run ID')
}

function addressedToServer(req) {
  if (typeof req.headers.host !== 'string') return false
  let address
  try { address = new URL('http://' + req.headers.host) }
  catch { return false }
  if (address.username || address.password || address.pathname !== '/' ||
      address.search || address.hash ||
      (address.port && Number(address.port) !== req.socket.localPort)) return false
  const host = address.hostname
  const local = req.socket.localAddress
  return host === local || (host === 'localhost' && local === '127.0.0.1')
}

async function readBody(req) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw invalid('Expected application/json')
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw invalid('Request body is too large', 413)
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
    return body
  } catch {
    throw invalid('Expected a JSON object')
  }
}

async function artifact(res, directory, route, params) {
  const run = params.get('run')
  const path = params.get('path')
  checkRun(run)
  if (!path) throw invalid('Expected a file path')
  const file = await openFile(directory, `${run}/${path}`)
  try {
    if (route === '/api/table') {
      if (path !== '.state/agents.db') throw invalid('Expected .state/agents.db')
      return await readTable(join(directory, run, path), params,
        (metadata, rows) => jsonRows(res, metadata, 'rows', rows))
    }
    if (params.get('download') === '1') {
      const name = encodeURIComponent(basename(path)).replaceAll("'", '%27')
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${name}`)
    }
    // Never let the browser interpret an artifact as a script or a web page.
    const head = Buffer.alloc(1024)
    const { bytesRead } = await file.read(head, 0, head.length, 0)
    const binary = path.endsWith('.db') || head.subarray(0, bytesRead).includes(0)
    await serveFile(res, file, binary ? 'application/octet-stream' : 'text/plain; charset=utf-8')
  } finally {
    await file.close()
  }
}

export function createApp(directory, assets = dist) {
  let previous = []
  let indexing
  const status = id => runStatus(directory, id, previous.find(run => run.id === id))
  // Tabs polling the same directory share the in-flight filesystem walk.
  async function refresh() {
    indexing ??= listRuns(directory, previous).finally(() => { indexing = null })
    previous = (await indexing).runs
    return previous
  }
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'", "font-src 'self' data:", "img-src 'self' data:",
      "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'",
    ].join('; '))

    try {
      if (!addressedToServer(req)
          || (req.headers['sec-fetch-site'] === 'cross-site' && req.url !== '/')) {
        throw invalid('Requests must use this server address', 403)
      }
      const { pathname, searchParams } = new URL(req.url, 'http://localhost')
      if (pathname === '/api/queue' && req.method === 'GET') {
        return json(res, await readQueue(directory))
      }
      if (pathname === '/api/settings' && req.method === 'GET') {
        const queue = await readQueue(directory)
        return json(res, { maxConcurrent: queue.maxConcurrent, worker: queue.worker, safety: queue.safety })
      }
      if (pathname === '/api/jobs' && req.method === 'GET') {
        return json(res, { jobs: (await readQueue(directory)).jobs })
      }
      if (pathname === '/api/settings' && req.method === 'PATCH') {
        const body = await readBody(req)
        return json(res, await sendCommand(directory, { type: 'settings', maxConcurrent: body.maxConcurrent }))
      }
      if (pathname === '/api/jobs' && req.method === 'POST') {
        const body = await readBody(req)
        const targets = body.targets ?? (typeof body.target === 'string' ? [body.target] : undefined)
        return json(res, await sendCommand(directory, {
          type: 'enqueue', targets, baseCommand: body.baseCommand,
          instructionPreset: body.instructionPreset, customPrompt: body.customPrompt,
        }), 201)
      }
      const controlRoute = pathname.match(/^\/api\/runs\/([^/]+)\/(control|instructions|pause|resume)$/)
      if (controlRoute) {
        const id = decodeURIComponent(controlRoute[1])
        checkRun(id)
        if (controlRoute[2] === 'control' && req.method === 'GET') {
          return json(res, await runControl(directory, id))
        }
        if (['pause', 'resume'].includes(controlRoute[2]) && req.method === 'POST') {
          await sendCommand(directory, { type: controlRoute[2], runId: id })
          return json(res, await runControl(directory, id))
        }
        if (controlRoute[2] === 'instructions' && req.method === 'POST') {
          const body = await readBody(req)
          await sendCommand(directory, { type: 'instruction', runId: id, prompt: body.prompt })
          return json(res, { ok: true })
        }
      }
      const jobRoute = pathname.match(/^\/api\/jobs\/([^/]+)$/)
      if (jobRoute) {
        const id = decodeURIComponent(jobRoute[1])
        if (!/^[0-9a-f-]{36}$/i.test(id)) throw invalid('Invalid job ID')
        if (req.method === 'GET') {
          const queue = await readQueue(directory)
          const job = queue.jobs.find(job => job.id === id)
          if (!job) throw invalid('Job unavailable', 404)
          const progress = job.runId ? await status(job.runId).catch(() => null) : null
          return json(res, { ...job, progress })
        }
        if (req.method === 'PATCH') {
          const body = await readBody(req)
          return json(res, await sendCommand(directory, { type: 'move', id, toIndex: body.toIndex }))
        }
        if (req.method === 'DELETE') {
          return json(res, await sendCommand(directory, { type: 'remove', id }))
        }
      }
      if (pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
        throw invalid('Method not allowed', 405)
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw invalid('Method not allowed', 405)
      if (pathname === '/api/runs') {
        return await jsonRows(res, { directory }, 'runs', await refresh())
      }
      const agentsRoute = pathname.match(/^\/api\/runs\/([^/]+)\/agents$/)
      if (agentsRoute) {
        const id = decodeURIComponent(agentsRoute[1])
        checkRun(id)
        return json(res, await readAgentTimeline(directory, id, searchParams))
      }
      const logSearchRoute = pathname.match(/^\/api\/runs\/([^/]+)\/log\/search$/)
      if (logSearchRoute) {
        const id = decodeURIComponent(logSearchRoute[1])
        checkRun(id)
        return json(res, await readLogSearch(directory, id, searchParams))
      }
      const progress = pathname.match(/^\/api\/runs\/([^/]+)\/(status|log)$/)
      if (progress) {
        const id = decodeURIComponent(progress[1])
        checkRun(id)
        if (progress[2] === 'log') return json(res, await readLog(directory, id, searchParams))
        return json(res, await status(id))
      }
      if (pathname === '/api/file' || pathname === '/api/table') {
        return await artifact(res, directory, pathname, searchParams)
      }
      const path = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1))
      const file = await openFile(assets, path)
      await serveFile(res, file, mime[extname(path)] ?? 'application/octet-stream')
    } catch (error) {
      if (res.destroyed || res.headersSent) return
      if (error.status) return json(res, { error: error.message }, error.status)
      if (error instanceof URIError || error.code === 'ERR_INVALID_URL') {
        return json(res, { error: 'Invalid URL' }, 400)
      }
      if (['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES'].includes(error.code)) {
        return json(res, { error: 'File unavailable' }, 404)
      }
      console.error(error)
      json(res, { error: 'Unable to read scan data' }, 500)
    }
  })
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      port: { type: 'string', short: 'p', default: '4173' },
      host: { type: 'string', default: '0.0.0.0' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  })
  const usage = 'Usage: strix-ui /path/to/strix_runs [--port 4173] [--host 0.0.0.0]'
  if (values.help) return console.log(usage)
  if (positionals.length !== 1) throw new Error(usage)
  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected a port from 1 to 65535')
  const host = values.host
  if (isIP(host) !== 4) throw new Error('Expected --host to be an IPv4 address')
  const directory = await realpath(positionals[0])
  if (!(await stat(directory)).isDirectory()) throw new Error(`Expected a directory: ${directory}`)
  const app = createApp(directory)
  try {
    app.listen(port, host)
    await once(app, 'listening')
    await ensureWorker(directory)
  } catch (error) {
    if (app.listening) await new Promise(resolve => app.close(resolve))
    if (error.code === 'EADDRINUSE') throw new Error(`Port ${port} is busy. Use --port to choose another.`)
    throw error
  }
  console.log(`Strix UI  http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/\nListening ${host}:${port}\nReading   ${directory}`)
  // Wake an idle manager for queued work or for a scan started outside this
  // UI. The SQLite probe avoids loading the full queue on each heartbeat.
  let checking = false
  const monitor = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      if (await hasPendingQueueJobs(join(dirname(directory), '.strix-ui-queue.sqlite')) ||
          await hasLocalStrixProcess(directory)) await ensureWorker(directory)
    } catch (error) { console.error('Could not supervise local Strix processes:', error) }
    finally { checking = false }
  }, 15_000)
  monitor.unref()
  app.once('close', () => clearInterval(monitor))
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
