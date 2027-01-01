import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

test('activity, database rows, and finished queue jobs page at fifteen', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-pagination-'))
  const run = join(directory, 'scan')
  await mkdir(join(run, '.state'), { recursive: true })
  await writeFile(join(run, 'run.json'), JSON.stringify({
    status: 'completed', targets_info: [{ original: 'example.org' }],
  }))
  const notes = Object.fromEntries(Array.from({ length: 18 }, (_, index) => [
    `note-${index}`, { title: `Note ${index}`,
      created_at: new Date(Date.UTC(2027, 0, 1, 0, index)).toISOString(),
      ...(index === 0 ? { updated_at: '2027-01-03T00:00:00Z' } : {}),
    },
  ]))
  notes.undated = { title: 'Undated note' }
  await writeFile(join(run, '.state/notes.json'), JSON.stringify(notes))
  const db = new DatabaseSync(join(run, '.state/agents.db'))
  db.exec('CREATE TABLE agent_sessions (session_id TEXT, created_at TEXT, updated_at TEXT)')
  db.exec('CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, session_id TEXT, message_data TEXT, created_at TEXT)')
  const insert = db.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?)')
  for (let index = 0; index < 17; index++) {
    const time = `2027-01-01 12:00:${String(index).padStart(2, '0')}`
    insert.run(`agent-${index}`, time, time)
  }
  db.close()

  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const queue = { maxConcurrent: 1, worker: { running: false, pid: null },
    jobs: Array.from({ length: 18 }, (_, index) => ({
      id: `finished-${index}`, target: `Completed ${index}`, status: 'completed',
      createdAt: `2027-01-01T00:${String(index).padStart(2, '0')}:00Z`,
      startedAt: null, endedAt: `2027-01-01T01:${String(index).padStart(2, '0')}:00Z`,
      baseCommand: 'strix -n', runId: null, error: null, position: null,
    })) }
  await page.route('**/api/queue', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(queue),
  }))
  const origin = `http://127.0.0.1:${server.address().port}`

  await page.goto(origin + '/#/runs/scan/activity?type=notes')
  await page.getByText('Note 0', { exact: true }).waitFor()
  assert.equal(await page.locator('.activity-entry').count(), 15)
  assert.equal(await page.getByText('Note 1', { exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Next page' }).tap()
  await page.getByText('Undated note', { exact: true }).waitFor()
  assert.equal(await page.locator('.activity-entry').count(), 4)
  assert.equal(await page.getByText('Note 0', { exact: true }).count(), 0)

  await page.goto(origin + '/#/runs/scan/files/.state%2Fagents.db')
  await page.locator('.fx-table tbody tr').first().waitFor()
  assert.equal(await page.locator('.fx-table tbody tr').count(), 15)
  await page.locator('.fx-pager button[title="Next page"]').tap()
  await page.getByText('agent-16', { exact: true }).waitFor()
  assert.equal(await page.locator('.fx-table tbody tr').count(), 2)

  await page.goto(origin + '/#/launch')
  await page.getByText('Completed 17', { exact: true }).waitFor()
  assert.equal(await page.locator('.launch-job[data-status="completed"]').count(), 15)
  assert.equal(await page.getByText('Completed 0', { exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Next recent scans page' }).tap()
  await page.getByText('Completed 0', { exact: true }).waitFor()
  assert.equal(await page.locator('.launch-job[data-status="completed"]').count(), 3)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
