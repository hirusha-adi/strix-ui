import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'
import { chooseOption } from './select.mjs'

const target = 'https://example.org'
const strong = (id, title, cwe, endpoint, method, extra = {}) => ({
  id, title, cwe, endpoint, method, target, severity: 'medium', confidence: 'medium',
  fix_effort: 'low', cvss: 5, timestamp: '2027-01-01T12:00:00Z', ...extra,
})

test('filters findings, shows Strix revisions, and compares same-target scans conservatively', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-compare-browser-'))
  const before = join(directory, 'older')
  const after = join(directory, 'newer')
  await mkdir(before)
  await mkdir(join(after, 'vulnerabilities'), { recursive: true })
  const save = async (path, date, cost, coverage, findings) => {
    await writeFile(join(path, 'run.json'), JSON.stringify({
      status: 'completed', start_time: date, end_time: date,
      targets_info: [{ original: target }], llm_usage: { cost },
    }))
    await writeFile(join(path, 'coverage.json'), JSON.stringify({
      summary: { surfaces_reviewed: coverage[0], gaps: coverage[1] },
      completeness: { complete: true },
    }))
    await writeFile(join(path, 'vulnerabilities.json'), JSON.stringify(findings))
  }
  await save(before, '2027-01-01T08:00:00Z', 1.5, [20, 5], [
    strong('vuln-0001', 'Original title', 'CWE-79', '/a', 'GET'),
    strong('vuln-0002', 'Removed issue', 'CWE-89', '/b', 'POST'),
    strong('vuln-0003', 'Unchanged issue', 'CWE-22', '/d', 'GET'),
    strong('vuln-0004', 'Weak identity', 'CWE-79', '/weak', ''),
  ])
  await save(after, '2027-01-02T08:00:00Z', 2.25, [25, 3], [
    strong('vuln-0002', 'Revised title', 'CWE-79', '/a', 'GET', {
      severity: 'high', confidence: 'high', fix_effort: 'medium', cvss: 7.4,
      timestamp: '2027-01-02T09:00:00Z',
      update_history: [{ timestamp: '2027-01-02 10:00:00 UTC',
        agent_name: 'Root Agent', fields: ['title', 'severity'],
        reason: 'Independent verification changed the severity.', previous_severity: 'medium' }],
    }),
    strong('vuln-0005', 'New issue', 'CWE-284', '/c', 'GET', { timestamp: '2027-01-02T09:00:00Z' }),
    strong('vuln-0003', 'Unchanged issue', 'CWE-22', '/d', 'GET'),
    strong('vuln-0004', 'Weak identity', 'CWE-79', '/weak', ''),
  ])
  await writeFile(join(after, 'vulnerabilities', 'vuln-0002.md'), '# Revised title\n\nDetails here.')

  const server = createApp(directory)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.goto(origin + '/#/findings')
    await chooseOption(page, 'All CWEs', 'CWE-79')
    await chooseOption(page, 'All confidence levels', 'High')
    await chooseOption(page, 'All fix efforts', 'Medium')
    await page.getByLabel('Findings from date').fill('2027-01-02')
    await page.getByLabel('Findings to date').fill('2027-01-02')
    assert.equal(await page.locator('.findings-table tbody tr').count(), 1)
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.getByRole('link', { name: 'Revised title' }).click()
    await page.getByRole('heading', { name: 'Revision history 1' }).waitFor()
    await page.getByText('Independent verification changed the severity.').waitFor()
    await page.getByText('Previous severity medium').waitFor()
    await page.getByText('Details here.').waitFor()

    await page.goto(origin + '/#/runs/newer/compare?with=older')
    await page.getByRole('heading', { name: 'Compare scan results' }).waitFor()
    assert.equal(await page.locator('.compare-summary .card').nth(0).locator('strong').innerText(), '1')
    assert.equal(await page.locator('.compare-summary .card').nth(1).locator('strong').innerText(), '1')
    assert.equal(await page.locator('.compare-summary .card').nth(2).locator('strong').innerText(), '1')
    assert.equal(await page.locator('.compare-summary .card').nth(3).locator('strong').innerText(), '2')
    await page.getByText('Changed: Title, Severity, CVSS, Confidence, Fix effort').waitFor()
    await page.getByText('Surfaces reviewed').waitFor()
    assert.equal(await page.locator('.compare-deltas strong').first().innerText(), '+5')
    assert.equal(await page.locator('.compare-deltas strong').nth(1).innerText(), '-2')
    assert.equal(await page.locator('.compare-deltas strong').nth(2).innerText(), '$0.75')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    await page.goto(origin + '/#/runs?status=completed&after=2027-01-02')
    assert.equal(await page.locator('.run-table tbody tr').count(), 1)
    await page.locator('.run-table tbody tr').first().click()
    await page.getByRole('link', { name: 'Compare' }).click()
    await page.getByRole('heading', { name: 'Compare scan results' }).waitFor()
    await page.getByRole('link', { name: 'Scan runs' }).click()
    assert.ok(page.url().endsWith('#/runs?status=completed&after=2027-01-02'))
    await page.locator('.run-table tbody tr').first().click()
    await page.getByRole('navigation', { name: 'Run sections' }).getByRole('link', { name: /Findings/ }).click()
    await page.getByRole('link', { name: 'Revised title' }).click()
    await page.getByRole('link', { name: 'Run findings' }).click()
    await page.getByRole('link', { name: 'Scan runs' }).click()
    assert.ok(page.url().endsWith('#/runs?status=completed&after=2027-01-02'))
    assert.deepEqual(errors, [])
  } finally { await page.close() }
})
