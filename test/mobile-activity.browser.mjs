import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

test('activity, full logs, and file previews remain usable on touch phones', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-mobile-results-'))
  const run = join(directory, 'mobile-run')
  await mkdir(join(run, '.state'), { recursive: true })
  await writeFile(join(run, 'run.json'), JSON.stringify({
    status: 'completed', targets_info: [{ original: 'example.org' }],
  }))
  await writeFile(join(run, '.state/agents.json'), JSON.stringify({
    names: { agent1: 'Mobile agent' }, statuses: { agent1: 'completed' },
  }))
  const db = new DatabaseSync(join(run, '.state/agents.db'))
  db.exec('CREATE TABLE agent_sessions (session_id TEXT, created_at TEXT, updated_at TEXT)')
  db.exec('CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, session_id TEXT, message_data TEXT, created_at TEXT)')
  db.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?)').run('agent1', '2027-01-01 12:00:00', '2027-01-01 12:01:00')
  db.prepare('INSERT INTO agent_messages VALUES (NULL, ?, ?, ?)').run(
    'agent1', JSON.stringify({ role: 'assistant', content: 'Stored mobile event' }), '2027-01-01 12:01:00')
  db.close()
  const lines = Array.from({ length: 55 }, (_, index) =>
    `2027-01-01 12:00:${String(index).padStart(2, '0')}.000 INFO mobile needle ${index}\n`)
  await writeFile(join(run, 'strix.log'), lines.join(''))
  const longValue = 'x'.repeat(500)
  const csv = ['id,kind,details', ...Array.from({ length: 105 }, (_, index) =>
    `item-${index},example,${index === 0 ? longValue : 'value-' + index}`)]
  await writeFile(join(run, 'test_objects.csv'), csv.join('\n'))

  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const base = `http://127.0.0.1:${server.address().port}/#/runs/mobile-run/`
  const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  await page.goto(base + 'activity')
  await page.getByText('1 event', { exact: true }).waitFor()
  const agents = page.locator('.agent-list-toggle')
  assert.equal(await agents.getAttribute('aria-expanded'), 'false')
  await agents.tap()
  await page.getByLabel('Filter agents').fill('Mobile')
  await page.getByRole('button', { name: /Mobile agent/ }).tap()
  assert.equal(await agents.getAttribute('aria-expanded'), 'false')
  await page.locator('.agent-event summary').tap()
  await page.locator('.agent-body pre').getByText('Stored mobile event').waitFor()
  await noOverflow()

  await page.goto(base + 'logs')
  await page.getByRole('tab', { name: 'Search all' }).tap()
  const from = page.locator('input[type=datetime-local]').first()
  assert.ok(await from.evaluate(input => input.getBoundingClientRect().width >= 250))
  await page.getByRole('searchbox', { name: 'Search entire log' }).fill('needle')
  await page.getByRole('button', { name: 'Search log' }).tap()
  await page.locator('.log-hit').first().waitFor()
  assert.ok(await page.locator('.log-panel').evaluate(panel => panel.getBoundingClientRect().height > 740))
  await page.getByRole('button', { name: 'Next' }).tap()
  await page.getByText('Page 2', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Previous' }).tap()
  await noOverflow()

  await page.goto(base + 'files/test_objects.csv')
  const row = page.locator('.fx-table tbody tr').first()
  await row.waitFor()
  assert.equal(await page.locator('.fx-table tbody tr').count(), 15)
  assert.equal(await row.locator('td').count(), 3)
  assert.ok(await row.getByText('details', { exact: true }).isVisible())
  assert.ok(await row.getByText(longValue, { exact: true }).isVisible())
  assert.ok(await row.locator('.fx-cell-value').last().evaluate(cell => cell.scrollWidth <= cell.clientWidth))
  await page.locator('.fx-pager button[title="Next page"]').tap()
  assert.equal(await page.locator('.fx-table tbody tr').count(), 15)
  await page.locator('.fx-pager button[title="Last page"]').tap()
  assert.equal(await page.locator('.fx-table tbody tr').count(), 15)
  await page.getByText('item-104', { exact: true }).waitFor()
  await page.getByLabel('Filter rows').fill('item-104')
  await page.waitForFunction(() => document.querySelectorAll('.fx-table tbody tr').length === 1)
  assert.equal(await page.locator('.fx-table tbody tr').count(), 1)
  await page.getByRole('button', { name: /Browse files/ }).tap()
  await page.getByLabel('Filter files').fill('agents.db')
  await page.locator('.fx-entry[href*="agents.db"]').tap()
  await page.locator('.fx-name').getByText('.state/agents.db').waitFor()
  const session = page.locator('.fx-table tbody tr').first()
  await session.waitFor()
  assert.ok(await session.getByText('session_id', { exact: true }).isVisible())
  await session.locator('.fx-session').tap()
  await page.locator('.fx-message summary').tap()
  await page.locator('.fx-message pre').getByText(/Stored mobile event/).waitFor()
  await noOverflow()

  for (const width of [360, 390, 768]) {
    await page.setViewportSize({ width, height: 740 })
    await noOverflow()
  }
  assert.deepEqual(errors, [])
})
