import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'
import { chooseOption } from './select.mjs'

test('browses results and picks up new files in an initially empty directory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-browser-'))
  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let browser
  t.after(async () => {
    await browser?.close()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${server.address().port}/`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('request', req => {
    if (!req.url().startsWith(url)) errors.push('External request: ' + req.url())
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const tab = name => page.getByRole('navigation', { name: 'Run sections' }).getByText(name)
  const text = value => page.getByText(value, { exact: true }).first()
  const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  await page.goto(url)
  await text('No runs yet').waitFor()
  const run = join(directory, 'example #1')
  await mkdir(join(run, '.state'), { recursive: true })
  const write = (path, data) => writeFile(join(run, path), typeof data === 'string' ? data : JSON.stringify(data))
  await write('strix.log', '2027-01-01 12:00:00.123 INFO    Example run started\n')
  await write('run.json', {
    status: 'running', start_time: new Date(), scan_mode: 'deep',
    targets_info: [{ original: 'example.org' }],
    scan_results: { executive_summary: 'An embedded summary' },
  })
  await write('vulnerabilities.json', [
    { id: 'vuln-0001', title: 'First finding', severity: 'low', description: 'Example description' },
    { id: 'vuln-0002', title: 'Second finding', severity: 'high', cvss: 7.4 },
  ])
  await write('coverage.json', {
    entries: [{ surface: 'Example surface', outcome: 'reported' }],
    gaps: [{ risk_area: 'Example gap', kind: 'needs_follow_up' }],
  })
  await write('.state/coverage.json', { example: {
    surface: 'Example surface', risk_area: '', outcome: 'reported',
    updated_at: '2027-01-01T12:00:00Z', agent_name: 'Agent B', evidence: 'Validated',
    history: [{ outcome: 'needs_follow_up', recorded_at: '2027-01-01T11:00:00Z',
      agent_name: 'Agent A', evidence: 'Earlier concern' }],
  } })
  await write('.state/notes.json', { a: { title: 'First note', content: 'Note text' } })
  await write('test_objects.csv', 'id,name\n1,"Example, object"\n2,Other')
  await button('Refresh').click()
  await text('example.org').waitFor()
  await page.getByRole('button', { name: 'Star example #1' }).click()
  await page.getByRole('button', { name: 'Starred' }).click()
  await chooseOption(page, 'Any date', 'Custom dates')
  await page.getByLabel('Runs from date').fill(new Date().toISOString().slice(0, 10))
  await page.getByPlaceholder('Search runs...').fill('example.org')
  await button('Grid view').click()
  await page.locator('.run-tile').click()
  await tab('Coverage').click()
  await page.locator('.back-link').click()
  assert.match(new URL(page.url()).hash, /star=1/)
  assert.match(new URL(page.url()).hash, /range=custom/)
  assert.match(new URL(page.url()).hash, /q=example.org/)
  await page.reload()
  assert.equal(await page.getByRole('button', { name: 'Unstar example #1' }).getAttribute('aria-pressed'), 'true')
  await page.locator('.run-tile').click()
  await text('Example run started').waitFor()
  await button('Pause').click()
  await appendFile(join(run, 'strix.log'), 'A new log line\n')
  await button('Resume').click()
  await text('A new log line').waitFor()
  await page.getByPlaceholder('Filter recent lines...').fill('new log')
  await text('Example run started').waitFor({ state: 'hidden' })
  await button('Clear search').click()
  await text('Example run started').waitFor()
  await write('strix.log', 'Log reset\n')
  await text('Log reset').waitFor()
  await text('A new log line').waitFor({ state: 'hidden' })
  await button('Pause').click()
  await write('run.json', {
    status: 'completed', end_time: new Date(), scan_mode: 'deep',
    targets_info: [{ original: 'example.org' }],
    scan_results: { executive_summary: 'An embedded summary' },
  })
  await appendFile(join(run, 'strix.log'), 'Last line\n')
  await button('Refresh').click()
  await text('End of log').waitFor()
  await text('Last line').waitFor()
  await tab('Findings').click()
  await text('First finding').waitFor()
  const severitySelect = page.getByRole('combobox', { name: 'All severities' })
  await severitySelect.click()
  await page.keyboard.press('l')
  await page.waitForFunction(() => document.querySelector('[role="option"][data-highlighted]')?.textContent?.trim() === 'Low')
  await page.keyboard.press('Enter')
  assert.equal(await severitySelect.getAttribute('data-value'), 'low')
  await severitySelect.click()
  await page.keyboard.press('Escape')
  assert.equal(await severitySelect.getAttribute('aria-expanded'), 'false')
  assert.equal(await severitySelect.evaluate(element => document.activeElement === element), true)
  assert.equal(await page.locator('.finding-link').count(), 1)
  await text('First finding').click()
  await text('Example description').waitFor()
  await text('Run findings').click()
  assert.equal(await page.getByRole('combobox', { name: 'All severities' }).getAttribute('data-value'), 'low')

  await tab('Report').click()
  await text('An embedded summary').waitFor()
  await write('penetration_test_report.md',
    '# Final report\n\n![image](https://example.org/image.jpg)\n\n<script>throw Error()</script>\n\n## Summary')
  await button('Refresh').click()
  await text('Final report').waitFor()
  await button('Summary').click()
  assert.equal(await page.locator('.prose img, .prose script').count(), 0)
  await tab('Coverage').click()
  await text('Example surface').waitFor()
  await page.getByRole('button', { name: 'With history' }).click()
  await text('Example surface').click()
  await text('Assessment history').waitFor()
  await text('Earlier concern').waitFor()
  await page.getByRole('button', { name: /Gaps/ }).click()
  await text('Example gap').waitFor()
  await tab('Activity').click()
  await text('First note').click()
  await text('Note text').waitFor()

  await page.setViewportSize({ width: 360, height: 840 })
  await noOverflow()
  await tab('Files').click()
  await page.getByRole('button', { name: /Browse files/ }).click()
  await text('test_objects.csv').click()
  await text('Example, object').waitFor()
  await page.getByPlaceholder('Filter rows').fill('object')
  await text('Other').waitFor({ state: 'hidden' })
  await noOverflow()
  await button('Open navigation').click()
  await page.getByRole('navigation', { name: 'Main' }).getByText('Scan runs').click()
  await text('Total runs').waitFor()
  await noOverflow()
  await button('Open navigation').click()
  await text('Local API').click()
  await text('Run status').waitFor()
  await noOverflow()
  await button('Open navigation').click()
  await text('Settings').click()
  await chooseOption(page, 'Refresh live logs', 'Every 5s')
  const wrapLogs = page.getByRole('checkbox', { name: 'Wrap log lines' })
  assert.equal(await wrapLogs.isChecked(), true)
  await wrapLogs.click()
  assert.equal(await wrapLogs.isChecked(), false)
  await page.reload()
  assert.equal(await page.getByRole('combobox', { name: 'Refresh live logs' }).getAttribute('data-value'), '5')
  assert.equal(await page.getByRole('checkbox', { name: 'Wrap log lines' }).isChecked(), false)
  await noOverflow()
  assert.deepEqual(errors, [])
})
