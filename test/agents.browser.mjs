import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'
import { chooseOption } from './select.mjs'

test('browses agent history and follows related notes, tasks and findings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-agent-browser-'))
  const run = join(directory, 'scan 1')
  await mkdir(join(run, '.state'), { recursive: true })
  const write = (path, data) => writeFile(join(run, path), JSON.stringify(data))
  await write('run.json', { status: 'completed', targets_info: [{ original: 'example.org' }] })
  await write('.state/agents.json', {
    names: { main: 'Coordinator', child: 'Documentation reviewer' },
    statuses: { main: 'completed', child: 'completed' },
    parent_of: { child: 'main' }, metadata: { child: { task: 'Summarize notes.' } },
  })
  await write('.state/notes.json', {
    a: { title: 'Related note', agent_id: 'child' }, b: { title: 'Other note', agent_id: 'main' },
  })
  await write('.state/todos.json', { child: { task1: { title: 'Related task', status: 'completed' } } })
  await write('vulnerabilities.json', [{ id: 'vuln-001', title: 'Related finding', agent_id: 'child', severity: 'low' }])
  const db = new DatabaseSync(join(run, '.state/agents.db'))
  db.exec('CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, session_id TEXT, message_data TEXT, created_at TEXT)')
  const add = db.prepare("INSERT INTO agent_messages VALUES (NULL, ?, ?, '2027-01-01 12:00:00')")
  for (let i = 1; i <= 22; i++) add.run('main', JSON.stringify({ role: 'user', content: 'Entry ' + i }))
  add.run('child', JSON.stringify({ type: 'message', role: 'assistant', content: [{ text: 'Review complete' }] }))
  add.run('child', JSON.stringify({ type: 'function_call_output', output: 'x'.repeat(34000) + 'matching text' }))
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
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  const text = name => page.getByText(name, { exact: true }).first()
  const button = name => page.getByRole('button', { name, exact: true })
  await page.goto('http://127.0.0.1:' + server.address().port + '/#/runs/scan%201/activity')
  await text('24 events').waitFor()
  const feed = page.locator('.agent-feed')
  await feed.waitFor()
  assert.equal(await feed.locator('.agent-event').count(), 15)
  assert.match(await feed.locator('.agent-event').first().locator('summary').innerText(), /Tool result/)
  assert.equal(await feed.evaluate(element => element.classList.contains('card')), false)
  const rowAppearance = await feed.locator('.agent-event').nth(1).evaluate(element => {
    const style = getComputedStyle(element)
    const background = style.backgroundColor
    return { top: style.borderTopWidth, bottom: style.borderBottomWidth,
      transparent: background === 'transparent' || background === 'rgba(0, 0, 0, 0)' }
  })
  assert.deepEqual(rowAppearance, { top: '0px', bottom: '0px', transparent: true })
  await button('Next page').click()
  await text('Entry 1').waitFor()
  await page.getByLabel('Timeline page').fill('1')
  await page.getByLabel('Timeline page').press('Enter')
  await text('Tool result').waitFor()
  await button('Newest first').click()
  await text('Entry 1').waitFor()
  assert.match(await page.locator('.agent-event').first().locator('summary').innerText(), /Entry 1/)
  await page.getByPlaceholder('Filter agents...').fill('review')
  await page.getByRole('button', { name: /Documentation reviewer/ }).click()
  await text('2 events').waitFor()
  await page.locator('.agent-detail summary').click()
  await text('Summarize notes.').waitFor()
  await text('Review complete').click()
  await page.locator('.agent-body pre').getByText('Review complete').waitFor()
  await chooseOption(page, 'All events', 'Tool results')
  await text('1 event').waitFor()
  await page.getByPlaceholder('Search timeline...').fill('matching')
  await text('Tool result').click()
  await page.locator('.agent-body mark').getByText('matching').waitFor()
  await text('Part 2 / 2').waitFor()
  await button('Previous part').click()
  await text('Part 1 / 2').waitFor()
  await page.setViewportSize({ width: 360, height: 840 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.ok(await feed.evaluate(element => element.getBoundingClientRect().width <= innerWidth))
  await text('1 note').click()
  await text('Related note').waitFor()
  assert.equal(await text('Other note').count(), 0)
  await text('Agent timeline').click()
  await text('1 task').click()
  await text('Related task').waitFor()
  await text('Agent timeline').click()
  await text('vuln-001').click()
  await text('Related finding').waitFor()
  assert.deepEqual(errors, [])
})
