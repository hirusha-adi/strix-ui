import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { prepareViewer, startViewer, steerViewer, viewerAvailable } from '../server/strix-viewer.mjs'

test('opens an authenticated Strix viewer and confirms live instruction delivery', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'strix viewer '))
  const jobId = randomUUID()
  const { browserPath, socketPath } = await prepareViewer(runtime, jobId)
  const cookie = 'strix_viewer_session_12345=secret-token'
  let delivered = null
  let acceptSteering = true
  const viewer = createServer(async (req, res) => {
    if (req.url === '/?token=secret-token') {
      res.writeHead(302, { Location: '/', 'Set-Cookie': cookie + '; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    if (req.headers.cookie !== cookie) {
      res.writeHead(401).end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/capabilities') return res.end(JSON.stringify({ can_steer: true }))
    if (req.url === '/api/transcript') return res.end(JSON.stringify({
      agents: [{ id: 'child-2', parent_id: 'root-1', status: 'running' },
        { id: 'root-1', parent_id: null, status: 'running' }],
    }))
    if (req.url === '/api/agents/steer' && req.method === 'POST') {
      let body = ''
      for await (const part of req) body += part
      delivered = JSON.parse(body)
      return res.end(JSON.stringify({ ok: acceptSteering }))
    }
    res.writeHead(404).end()
  })
  viewer.listen(0, '127.0.0.1')
  await once(viewer, 'listening')
  const socket = createSocket()
  socket.listen(socketPath)
  await once(socket, 'listening')
  const url = `http://127.0.0.1:${viewer.address().port}/?token=secret-token`
  const kitty = join(runtime, 'kitty.mjs')
  await writeFile(kitty, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
if (process.argv.slice(2).join(' ') !== ${JSON.stringify(`@ --to unix:${socketPath} send-key --match all ctrl+o`)}) process.exit(2)
process.exit(spawnSync(${JSON.stringify(browserPath)}, [${JSON.stringify(url)}]).status ?? 3)
`)
  await chmod(kitty, 0o700)
  t.after(async () => {
    await new Promise(resolve => socket.close(resolve))
    await new Promise(resolve => viewer.close(resolve))
    await rm(socketPath, { force: true })
    await rm(browserPath, { force: true })
    await rm(runtime, { recursive: true, force: true })
  })

  assert.equal(await viewerAvailable(runtime, jobId), false)
  assert.equal(await startViewer(socketPath, kitty, runtime, jobId), true)
  assert.equal(await viewerAvailable(runtime, jobId), true)
  assert.deepEqual(await steerViewer(runtime, jobId, null, 'Focus on auth.'), {
    ok: true, agentId: 'root-1',
  })
  assert.deepEqual(delivered, { agent_id: 'root-1', message: 'Focus on auth.' })
  acceptSteering = false
  await assert.rejects(() => steerViewer(runtime, jobId, null, 'One more task.'),
    error => error.status === 409)
  await assert.rejects(() => steerViewer(runtime, jobId, null, ' '), error => error.status === 400)
})
