import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

test('draws hourly findings for the last 24 hours and pages newest runs in both layouts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-trend-'))
  const now = new Date('2027-01-02T12:15:00.000Z')
  const hour = 3_600_000
  const currentHour = Math.floor(now.getTime() / hour) * hour
  for (let number = 1; number <= 18; number++) {
    const id = `scan-${String(number).padStart(2, '0')}`
    const run = join(directory, id)
    await mkdir(run)
    const timestamp = new Date(currentHour - (18 - number) * hour + 5 * 60_000).toISOString()
    await writeFile(join(run, 'run.json'), JSON.stringify({
      status: 'completed', start_time: timestamp, scan_mode: 'deep',
      targets_info: [{ original: `${id}.example` }],
    }))
    const findings = number === 9 ? [] : [{ id: 'vuln-1', title: `Finding in ${id}`,
      severity: number % 2 ? 'high' : 'low', timestamp }]
    if (number === 1) findings.push(
      { id: 'vuln-old', title: 'Older finding', severity: 'medium',
        timestamp: new Date(currentHour - 26 * hour + 5 * 60_000).toISOString() },
      { id: 'vuln-undated', title: 'Undated finding', severity: 'medium', timestamp: null },
    )
    if (number === 18) findings.push(
      { id: 'vuln-2', title: 'Current hour finding 2', severity: 'high',
        timestamp: new Date(currentHour + 10 * 60_000).toISOString() },
      { id: 'vuln-3', title: 'Current hour finding 3', severity: 'critical',
        timestamp: new Date(currentHour + 12 * 60_000).toISOString() },
      { id: 'vuln-future', title: 'Future finding', severity: 'critical',
        timestamp: new Date(currentHour + hour + 5 * 60_000).toISOString() },
    )
    await writeFile(join(run, 'vulnerabilities.json'), JSON.stringify(findings))
  }
  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const url = `http://127.0.0.1:${server.address().port}/#/runs`
  const page = await browser.newPage()
  await page.clock.install({ time: now })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.getByText('Vulnerabilities over time').waitFor()
  assert.match(await page.locator('.trend-heading').innerText(), /19\s+findings in 24h/)
  assert.match(await page.locator('.trend-heading').innerText(), /last 24 hours/)
  assert.equal(await page.locator('.trend-y-max').innerText(), '3')
  assert.match(await page.locator('.trend-undated').filter({ hasText: 'no recorded detection time' }).innerText(), /1 finding has no recorded detection time/)
  assert.match(await page.locator('.trend-undated').filter({ hasText: 'outside this 24-hour view' }).innerText(), /1 earlier dated finding/)
  const line = page.locator('.trend-line-path')
  await line.waitFor()
  const path = await line.getAttribute('d')
  assert.match(path, /^M/)
  assert.ok((path.match(/[Ll]/g) || []).length >= 2)
  assert.equal(await page.locator('.trend-area-path').count(), 1)
  assert.equal(await page.locator('.trend-stack').count(), 0)
  assert.equal(await page.locator('.trend-slot').count(), 24)
  assert.match(await page.locator('.trend-slot').first().getAttribute('aria-label'), /0 findings/)
  assert.match(await page.locator('.trend-slot').nth(14).getAttribute('aria-label'), /0 findings/)
  assert.match(await page.locator('.trend-slot').last().getAttribute('aria-label'), /3 findings/)
  assert.doesNotMatch(await page.locator('.trend-slot').last().getAttribute('aria-label'), /total so far/)
  assert.equal(await page.locator('.trend-slot').last().getAttribute('aria-pressed'), 'true')
  assert.equal(await page.locator('.run-table tbody tr').count(), 15)
  assert.equal(await page.locator('.run-table tbody tr').first().locator('.run-label small').innerText(), 'scan-18')
  assert.match(await page.locator('.runs-footer').innerText(), /1–15 of 18 runs/)
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.equal(await page.locator('.run-table tbody tr').count(), 3)
  assert.equal(await page.locator('.run-table tbody tr').first().locator('.run-label small').innerText(), 'scan-03')
  await page.getByRole('button', { name: 'Grid view' }).click()
  assert.equal(await page.locator('.run-tile').count(), 15)
  assert.equal(await page.locator('.run-tile').first().locator('.run-label small').innerText(), 'scan-18')
  assert.match(await page.locator('.trend-heading').innerText(), /19\s+findings in 24h/)
  await page.locator('.trend-slot').last().click()
  assert.equal(await page.locator('.trend-slot').last().getAttribute('aria-pressed'), 'true')
  assert.match(await page.locator('.trend-selection').innerText(), /3 findings/)
  assert.doesNotMatch(await page.locator('.trend-selection').innerText(), /total so far/)
  await page.locator('.trend-slot').nth(14).click()
  assert.match(await page.locator('.trend-selection').innerText(), /No findings in this hour/)

  const touch = await browser.newContext({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true })
  t.after(() => touch.close())
  const mobile = await touch.newPage()
  await mobile.clock.install({ time: now })
  await mobile.goto(url)
  await mobile.getByText('Vulnerabilities over time').waitFor()
  await mobile.getByText('Swipe or scroll to browse the full timeline').waitFor()
  assert.equal(await mobile.locator('.trend-line-path').count(), 1)
  assert.equal(await mobile.locator('.trend-slot').last().getAttribute('aria-pressed'), 'true')
  assert.ok(await mobile.locator('.trend-scroll').evaluate(element => element.scrollWidth > element.clientWidth))
  await mobile.waitForFunction(() => document.querySelector('.trend-scroll')?.scrollLeft > 0)
  await mobile.locator('.trend-scroll').evaluate(element => { element.scrollLeft = 0 })
  await mobile.locator('.trend-slot').first().tap()
  assert.equal(await mobile.locator('.trend-slot').first().getAttribute('aria-pressed'), 'true')
  assert.match(await mobile.locator('.trend-selection').innerText(), /No findings in this hour/)
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
