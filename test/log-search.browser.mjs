import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'
import { chooseOption } from './select.mjs'

test('searches old log lines, filters results, and pages through matches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-log-browser-'))
  const run = join(directory, 'search-run')
  await mkdir(run)
  await writeFile(join(run, 'run.json'), JSON.stringify({
    run_name: 'search-run', status: 'completed', start_time: '2027-01-01T00:00:00Z',
    targets_info: [{ original: 'example.org' }],
  }))
  const hits = Array.from({ length: 55 }, (_, index) =>
    `2027-01-01 12:00:${String(index).padStart(2, '0')}.000 ${index === 54 ? 'ERROR' : 'INFO'} needle ${index}${index === 0 ? ' <img src=x onerror=alert(1)>' : ''}\n`)
  await writeFile(join(run, 'strix.log'), hits[0] +
    '2027-01-01 12:00:00.100 DEBUG nearby detail\n' +
    '2027-01-01 12:00:00.200 DEBUG second nearby line\n' +
    '2027-01-01 12:00:00.300 DEBUG ' + 'x'.repeat(90_000) + '\n' + hits.slice(1).join(''))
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
  await page.goto(origin + '/#/runs/search-run/logs')
  await page.getByRole('tab', { name: 'Search all' }).click()
  await page.getByRole('searchbox', { name: 'Search entire log' }).fill('needle')
  await page.getByRole('button', { name: 'Search log' }).click()
  await page.getByText('15 matches on page 1').waitFor()
  assert.equal(await page.locator('.log-hit').count(), 15)
  assert.equal(await page.locator('.log-hit img').count(), 0)
  await page.locator('.log-hit-context summary').first().click()
  await page.getByText('nearby detail').waitFor()
  await page.getByRole('button', { name: 'Next' }).click()
  await page.getByText('15 matches on page 2').waitFor()
  assert.equal(await page.locator('.log-hit').count(), 15)
  await page.getByRole('button', { name: 'Previous' }).click()
  await page.getByText('15 matches on page 1').waitFor()
  await chooseOption(page, 'Level', 'ERROR')
  await page.getByRole('button', { name: 'Search log' }).click()
  await page.getByText('1 match on page 1').waitFor()
  assert.equal(await page.locator('.log-hit').count(), 1)
  assert.match(await page.locator('.log-hit').innerText(), /needle 54/)
  assert.ok((await page.getByRole('link', { name: 'Open raw log' }).getAttribute('href')).includes('strix.log'))
  await page.setViewportSize({ width: 360, height: 840 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
})
