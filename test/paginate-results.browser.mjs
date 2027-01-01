import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

const stamp = day => `2027-01-${String(day).padStart(2, '0')}T10:00:00Z`
const issue = (prefix, number, day) => ({
  id: `${prefix}-${number}`, title: `${prefix} issue ${number}`, target: 'example.org',
  severity: 'medium', cwe: 'CWE-79', method: 'GET', endpoint: `/${prefix}/${number}`,
  timestamp: day ? stamp(day) : undefined,
})

test('findings, reports, coverage and comparison page newest records in groups of 15', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-page-results-'))
  for (let runNumber = 0; runNumber < 18; runNumber++) {
    const run = join(directory, `scan-${String(runNumber).padStart(2, '0')}`)
    await mkdir(run)
    const day = runNumber + 1
    const target = runNumber >= 16 ? 'example.org' : `other-${runNumber}.test`
    await writeFile(join(run, 'run.json'), JSON.stringify({
      status: 'completed', start_time: stamp(day), end_time: stamp(day),
      targets_info: [{ original: target }],
    }))
    await writeFile(join(run, 'penetration_test_report.md'), `# Report for scan ${runNumber}`)
    const findings = runNumber === 16
      ? Array.from({ length: 18 }, (_, i) => issue('Older', i, day))
      : runNumber === 17
        ? [...Array.from({ length: 18 }, (_, i) => issue('Newer', i, day)), issue('Undated', 0)]
        : [issue('Regular', runNumber, day)]
    await writeFile(join(run, 'vulnerabilities.json'), JSON.stringify(findings))
    if (runNumber >= 16) await writeFile(join(run, 'coverage.json'), JSON.stringify({
      entries: Array.from({ length: 18 }, (_, i) => ({
        surface: `Surface ${i}`, risk_area: 'authorization', outcome: 'reported', recorded_at: stamp(i + 1),
      })),
      gaps: Array.from({ length: 18 }, (_, i) => ({
        surface: `Gap ${i}`, risk_area: 'authorization', kind: 'needs_follow_up', recorded_at: stamp(i + 1),
      })),
      completeness: { complete: true },
    }))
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
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = `http://127.0.0.1:${server.address().port}`
  const open = route => page.goto(origin + '/#/' + route)

  await open('findings')
  await page.locator('.findings-table tbody tr').first().waitFor()
  assert.equal(await page.locator('.findings-mobile-sort .ui-select-trigger').getAttribute('data-value'), 'date')
  assert.equal(await page.locator('.findings-table tbody tr').count(), 15)
  assert.match(await page.locator('.findings-table tbody tr').first().innerText(), /Newer issue/)
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.match(page.url(), /page=2/)
  assert.equal(await page.locator('.findings-table tbody tr').count(), 15)
  await page.getByRole('link', { name: 'Newer issue 15' }).click()
  await page.getByRole('link', { name: 'All findings' }).click()
  await page.locator('.findings-table tbody tr').first().waitFor()
  assert.match(page.url(), /page=2/)
  assert.equal(await page.locator('.findings-table tbody tr').count(), 15)
  await page.getByPlaceholder('Search findings...').fill('Newer issue 17')
  assert.doesNotMatch(page.url(), /page=2/)
  assert.equal(await page.locator('.findings-table tbody tr').count(), 1)
  await page.getByPlaceholder('Search findings...').fill('')
  await page.getByRole('button', { name: 'Next page' }).click()
  await page.getByRole('button', { name: 'Next page' }).click()
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.match(await page.locator('.findings-table tbody tr').last().innerText(), /Undated issue/)

  await open('reports')
  await page.locator('.report-entry').first().waitFor()
  assert.equal(await page.locator('.report-entry').count(), 15)
  assert.match(await page.locator('.report-entry').first().innerText(), /scan-17/)
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.equal(await page.locator('.report-entry').count(), 3)
  assert.match(await page.locator('.report-entry').first().innerText(), /scan-02/)
  await page.locator('.report-entry').first().getByRole('link', { name: 'Read report' }).click()
  await page.locator('.back-link').click()
  await page.locator('.report-entry').first().waitFor()
  assert.match(page.url(), /page=2/)
  assert.equal(await page.locator('.report-entry').count(), 3)

  await open('runs/scan-17/coverage')
  await page.locator('.cov-list details').first().waitFor()
  assert.equal(await page.locator('.cov-list details').count(), 15)
  assert.match(await page.locator('.cov-list details').first().innerText(), /Surface 17/)
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.equal(await page.locator('.cov-list details').count(), 3)
  await page.getByRole('button', { name: /Gaps/ }).click()
  assert.doesNotMatch(page.url(), /page=2/)
  assert.equal(await page.locator('.cov-list details').count(), 15)
  assert.match(await page.locator('.cov-list details').first().innerText(), /Gap 17/)
  await page.getByRole('button', { name: 'Next page' }).click()
  assert.equal(await page.locator('.cov-list details').count(), 3)

  await open('runs/scan-17/compare?with=scan-16')
  await page.getByRole('heading', { name: 'Compare scan results' }).waitFor()
  const added = page.locator('.compare-group[data-group=added]')
  assert.equal(await added.locator('.compare-finding').count(), 15)
  await added.getByRole('button', { name: 'Next added page' }).click()
  assert.match(page.url(), /addedPage=2/)
  assert.equal(await added.locator('.compare-finding').count(), 4)
  await added.getByRole('link', { name: 'Newer issue 15' }).click()
  await page.getByRole('link', { name: 'Compare scans' }).click()
  await added.locator('.compare-finding').first().waitFor()
  assert.match(page.url(), /addedPage=2/)
  assert.equal(await added.locator('.compare-finding').count(), 4)
  const removed = page.locator('.compare-group[data-group=removed]')
  assert.equal(await removed.locator('.compare-finding').count(), 15)
  await removed.getByRole('button', { name: 'Next removed page' }).click()
  assert.equal(await removed.locator('.compare-finding').count(), 3)

  await page.setViewportSize({ width: 360, height: 800 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
