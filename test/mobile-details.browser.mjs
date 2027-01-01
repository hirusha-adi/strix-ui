import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'
import { chooseOption } from './select.mjs'

test('keeps run details, sorting, reports and coverage usable by touch at phone widths', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-mobile-details-'))
  const older = join(directory, 'older')
  const newer = join(directory, 'newer')
  await mkdir(older)
  await mkdir(join(newer, '.state'), { recursive: true })
  await mkdir(join(newer, 'vulnerabilities'))
  const run = async (path, date, findings) => {
    await writeFile(join(path, 'run.json'), JSON.stringify({
      status: 'completed', start_time: date, end_time: date,
      targets_info: [{ original: 'example.org' }],
    }))
    await writeFile(join(path, 'vulnerabilities.json'), JSON.stringify(findings))
    await writeFile(join(path, 'coverage.json'), JSON.stringify({
      entries: [{ surface: 'Login form', risk_area: 'authorization', outcome: 'reported',
        recorded_at: date }], gaps: [], summary: { surfaces_reviewed: 1, gaps: 0 },
      completeness: { complete: true },
    }))
    await writeFile(join(path, 'penetration_test_report.md'), '# Scan report\n\n## Scope\n\nexample.org')
  }
  const finding = (id, date, extra = {}) => ({ id, title: 'Long finding title that should remain readable on a phone',
    severity: 'high', cvss: 7.5, cwe: 'CWE-79', method: 'GET', endpoint: '/login',
    target: 'example.org', timestamp: date, ...extra })
  await run(older, '2027-01-01T10:00:00Z', [finding('vuln-0001', '2027-01-01T10:00:00Z')])
  await run(newer, '2027-01-02T10:00:00Z', [
    finding('vuln-0001', '2027-01-02T10:00:00Z', { severity: 'medium',
      update_history: [{ timestamp: '2027-01-02 11:00:00 UTC', fields: ['severity'],
        reason: 'Verified on a second pass.' }],
    }),
    finding('vuln-0002', '2027-01-02T11:00:00Z', { endpoint: '/settings' }),
  ])
  await writeFile(join(newer, 'vulnerabilities', 'vuln-0001.md'), '# Finding details\n\n## Evidence\n\nVerified.')
  await writeFile(join(newer, '.state', 'coverage.json'), JSON.stringify({ a: {
    surface: 'Login form', risk_area: 'authorization', outcome: 'reported',
    recorded_at: '2027-01-02T10:00:00Z', evidence: 'Current evidence',
    history: [{ outcome: 'needs_follow_up', recorded_at: '2027-01-01T10:00:00Z',
      evidence: 'Earlier evidence' }],
  } }))

  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const context = await browser.newContext({
    viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true,
  })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = `http://127.0.0.1:${server.address().port}`
  const open = route => page.goto(origin + '/#/' + route)
  const noOverflow = async () => assert.ok(await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth), `Horizontal overflow at ${page.url()}`)

  await open('findings')
  await page.locator('.findings-table tbody tr').first().waitFor()
  assert.ok(await page.locator('.findings-mobile-sort').isVisible())
  assert.ok(await page.locator('.findings-table tbody tr').first().locator('.finding-link').evaluate(
    element => element.getBoundingClientRect().width > 180))
  assert.ok(await page.locator('.findings-table tbody tr').first().locator('.date-col').isVisible())
  await chooseOption(page, 'Sort findings', 'Title')
  await page.waitForURL(/sort=title/)
  await chooseOption(page, 'Sort findings', 'Found date')
  await page.waitForURL(/sort=date/)
  await page.getByRole('button', { name: 'Sort direction: descending' }).tap()
  assert.match(page.url(), /sort=date/)
  assert.match(page.url(), /order=asc/)
  await noOverflow()

  await open('reports')
  await page.locator('.report-entry').first().waitFor()
  assert.ok(await page.locator('.report-entry > span').first().isVisible())
  assert.ok(await page.locator('.report-entry time').first().isVisible())
  await page.getByRole('link', { name: 'Read report' }).first().tap()
  const outline = page.getByRole('button', { name: 'On this page' })
  await outline.waitFor()
  await outline.tap()
  assert.equal(await outline.getAttribute('aria-expanded'), 'true')
  await page.getByRole('navigation', { name: 'On this page' }).getByRole('button', { name: 'Scope' }).tap()
  assert.equal(await outline.getAttribute('aria-expanded'), 'false')
  await noOverflow()

  await open('runs/newer/coverage')
  await page.locator('.cov-list summary time').first().waitFor()
  assert.ok(await page.locator('.cov-list summary time').first().isVisible())
  await page.getByRole('button', { name: 'With history' }).tap()
  await page.locator('.cov-list summary').first().tap()
  await page.getByText('Earlier evidence').waitFor()
  await noOverflow()

  await open('runs/newer/compare?with=older')
  await page.getByRole('heading', { name: 'Compare scan results' }).waitFor()
  assert.equal(await page.locator('.compare-summary .card').count(), 4)
  await noOverflow()

  await open('runs/newer/findings/vuln-0001')
  await page.getByRole('heading', { name: 'Revision history 1' }).waitFor()
  await page.getByText('Verified on a second pass.').waitFor()
  await noOverflow()

  const tabs = page.getByRole('navigation', { name: 'Run sections' })
  await page.getByText('Swipe to browse sections').waitFor()
  await tabs.getByRole('link', { name: /Files/ }).tap()
  await page.waitForURL('**/#/runs/newer/files')
  await page.waitForFunction(() => document.querySelector('.run-nav a[href*="/files"]')?.getAttribute('aria-current') === 'page')
  assert.equal(await tabs.getByRole('link', { name: /Files/ }).getAttribute('aria-current'), 'page')
  assert.ok(await tabs.evaluate(element => element.scrollLeft > 0))
  await noOverflow()

  for (const width of [360, 390, 768]) {
    await page.setViewportSize({ width, height: 800 })
    for (const route of ['findings', 'reports', 'runs/newer/coverage', 'runs/newer/compare?with=older']) {
      await open(route)
      await page.locator('main.shell').waitFor()
      await noOverflow()
    }
  }
  assert.deepEqual(errors, [])
})
