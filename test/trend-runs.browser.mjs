import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

test('draws a finding line timeline and pages newest runs in both layouts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-trend-'))
  for (let number = 1; number <= 18; number++) {
    const id = `scan-${String(number).padStart(2, '0')}`
    const run = join(directory, id)
    await mkdir(run)
    const timestamp = new Date(Date.UTC(2027, 0, 1, number - 1)).toISOString()
    await writeFile(join(run, 'run.json'), JSON.stringify({
      status: 'completed', start_time: timestamp, scan_mode: 'deep',
      targets_info: [{ original: `${id}.example` }],
    }))
    const findings = [{ id: 'vuln-1', title: `Finding in ${id}`, severity: number % 2 ? 'high' : 'low',
      timestamp }]
    if (number === 1) findings.push({ id: 'vuln-2', title: 'Undated finding', severity: 'medium' })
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
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.getByText('Vulnerabilities over time').waitFor()
  assert.match(await page.locator('.trend-heading').innerText(), /18\s+dated findings/)
  assert.match(await page.locator('.trend-heading').innerText(), /all 18 scans/)
  assert.match(await page.locator('.trend-undated').innerText(), /1 finding has no recorded detection time/)
  const line = page.locator('.trend-line-path')
  await line.waitFor()
  const path = await line.getAttribute('d')
  assert.match(path, /^M/)
  assert.ok((path.match(/[Ll]/g) || []).length >= 2)
  assert.equal(await page.locator('.trend-area-path').count(), 1)
  assert.equal(await page.locator('.trend-stack').count(), 0)
  assert.equal(await page.locator('.trend-slot').count(), 18)
  assert.match(await page.locator('.trend-slot').last().getAttribute('aria-label'), /18 total so far/)
  assert.equal(await page.locator('.run-table tbody tr').count(), 15)
  assert.equal(await page.locator('.run-table tbody tr').first().locator('.run-label small').innerText(), 'scan-18')
  assert.match(await page.locator('.runs-footer').innerText(), /1–15 of 18 runs/)
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.equal(await page.locator('.run-table tbody tr').count(), 3)
  assert.equal(await page.locator('.run-table tbody tr').first().locator('.run-label small').innerText(), 'scan-03')
  await page.getByRole('button', { name: 'Grid view' }).click()
  assert.equal(await page.locator('.run-tile').count(), 15)
  assert.equal(await page.locator('.run-tile').first().locator('.run-label small').innerText(), 'scan-18')
  assert.match(await page.locator('.trend-heading').innerText(), /18\s+dated findings/)
  await page.locator('.trend-slot').last().click()
  assert.equal(await page.locator('.trend-slot').last().getAttribute('aria-pressed'), 'true')
  assert.match(await page.locator('.trend-selection').innerText(), /1 finding · 18 total so far/)

  const touch = await browser.newContext({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true })
  t.after(() => touch.close())
  const mobile = await touch.newPage()
  await mobile.goto(url)
  await mobile.getByText('Vulnerabilities over time').waitFor()
  await mobile.getByText('Swipe or scroll to browse the full timeline').waitFor()
  assert.equal(await mobile.locator('.trend-line-path').count(), 1)
  assert.equal(await mobile.locator('.trend-slot').first().getAttribute('aria-pressed'), 'true')
  assert.ok(await mobile.locator('.trend-scroll').evaluate(element => element.scrollWidth > element.clientWidth))
  await mobile.locator('.trend-scroll').evaluate(element => { element.scrollLeft = element.scrollWidth })
  await mobile.locator('.trend-slot').last().tap()
  assert.equal(await mobile.locator('.trend-slot').last().getAttribute('aria-pressed'), 'true')
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
