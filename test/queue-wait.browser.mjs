import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

test('queued scans explain the active-run safety hold on a phone', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-queue-wait-'))
  await mkdir(join(directory, 'active-run'))
  await writeFile(join(directory, 'active-run', 'run.json'), JSON.stringify({
    status: 'running', targets_info: [{ original: 'active.example' }],
  }))
  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let browser
  t.after(async () => {
    await browser?.close()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let blocked = true
  await page.route('**/api/queue', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({
      maxConcurrent: 4, worker: { running: true, pid: 1234 },
      jobs: [{ id: 'queued-1', target: 'next.example', status: 'queued', position: 0,
        createdAt: '2027-01-01T00:00:00Z', startedAt: null, endedAt: null,
        runId: null, error: null, baseCommand: 'strix -n' }],
      safety: { blocked, activeRuns: blocked ?
        [{ id: 'active-run', target: 'active.example', status: 'running' }] : [] },
    }),
  }))
  const origin = `http://127.0.0.1:${server.address().port}`
  await page.goto(origin + '/#/launch')
  await page.getByText('Waiting for scan handoff').waitFor()
  assert.match(await page.locator('.launch-wait-note').innerText(), /Processes tied to Completed scans close automatically/)
  assert.match(await page.locator('.launch-wait-note a').getAttribute('href'), /active-run\/logs/)
  assert.equal(await page.locator('.launch-job[data-status="queued"]').count(), 1)
  blocked = false
  await page.getByRole('button', { name: 'Refresh queue' }).tap()
  await page.locator('.launch-wait-note').waitFor({ state: 'hidden' })
  await page.goto(origin + '/#/settings')
  await page.getByText('Queued scans wait until no Strix run is active in this directory.').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
