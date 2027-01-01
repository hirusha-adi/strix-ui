#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { invalid, listRuns, openFile, runStatus } from './runs.mjs'
import { readLog } from './log.mjs'
import { readTable } from './table.mjs'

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

async function serveFile(res, file, type) {
  res.setHeader('Content-Type', type)
  await pipeline(file.createReadStream(), res)
}

function checkRun(id) {
  if (!id || id.startsWith('.') || /[/\\\0:]/.test(id)) throw invalid('Invalid run ID')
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
      return json(res, await readTable(join(directory, run, path), params))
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
      if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(req.headers.host)
          || (req.headers['sec-fetch-site'] === 'cross-site' && req.url !== '/')) {
        throw invalid('Local requests only', 403)
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw invalid('Read-only server', 405)
      const { pathname, searchParams } = new URL(req.url, 'http://localhost')
      if (pathname === '/api/runs') {
        const index = await listRuns(directory, previous)
        previous = index.runs
        return json(res, index)
      }
      const progress = pathname.match(/^\/api\/runs\/([^/]+)\/(status|log)$/)
      if (progress) {
        const id = decodeURIComponent(progress[1])
        checkRun(id)
        if (progress[2] === 'log') return json(res, await readLog(directory, id, searchParams))
        return json(res, await runStatus(directory, id, previous.find(run => run.id === id)))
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
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  })
  const usage = 'Usage: strix-ui /path/to/strix_runs [--port 4173]'
  if (values.help) return console.log(usage)
  if (positionals.length !== 1) throw new Error(usage)
  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected a port from 1 to 65535')
  const directory = await realpath(positionals[0])
  if (!(await stat(directory)).isDirectory()) throw new Error(`Expected a directory: ${directory}`)
  const app = createApp(directory)
  app.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `Port ${port} is busy. Use --port to choose another.` : error.message)
    process.exitCode = 1
  })
  app.listen(port, '127.0.0.1', () => {
    console.log(`Strix UI  http://127.0.0.1:${port}/\nReading   ${directory}`)
  })
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
