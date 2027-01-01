import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'
import { chooseOption } from './select.mjs'

const json = (route, value) => route.fulfill({
  status: 200, contentType: 'application/json', body: JSON.stringify(value),
})

test('phone and tablet keep run fields, queue controls, settings, API and navigation usable', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-mobile-browser-'))
  const longTarget = 'https://very-long-subdomain.example.org/applications/important-path'
  for (const [id, target, start] of [
    ['recent-run', longTarget, '2027-01-01T12:00:00Z'],
    ['older-run', 'example.net', '2026-12-31T12:00:00Z'],
  ]) {
    const path = join(directory, id)
    await mkdir(path)
    await writeFile(join(path, 'run.json'), JSON.stringify({
      status: 'completed', start_time: start, end_time: '2027-01-01T15:30:00Z',
      scan_mode: 'deep', targets_info: [{ original: target }],
    }))
  }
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
  const context = await browser.newContext({
    viewport: { width: 320, height: 820 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
  })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (!request.url().startsWith(origin + '/')) errors.push(`Unexpected request to ${request.url()}`)
  })
  const jobs = [
    { id: 'queued-one', target: longTarget, status: 'queued', runId: null, position: 0 },
    { id: 'queued-two', target: 'example.net', status: 'queued', runId: null, position: 1 },
  ]
  let maxConcurrent = 1
  const moved = []
  const queue = () => ({
    maxConcurrent, worker: { running: true, pid: 1234 },
    jobs: jobs.map((job, index) => ({
      ...job, position: index, baseCommand: 'strix -n',
      createdAt: '2027-01-01T12:00:00Z', startedAt: null, endedAt: null, error: null,
    })),
  })
  await page.route('**/api/queue', route => json(route, queue()))
  await page.route('**/api/settings', route => {
    if (route.request().method() === 'PATCH') maxConcurrent = route.request().postDataJSON().maxConcurrent
    return json(route, queue())
  })
  await page.route('**/api/jobs/*', route => {
    const id = new URL(route.request().url()).pathname.split('/').pop()
    const current = jobs.findIndex(job => job.id === id)
    if (route.request().method() === 'PATCH') {
      const [job] = jobs.splice(current, 1)
      const destination = route.request().postDataJSON().toIndex
      moved.push({ id, destination })
      jobs.splice(destination, 0, job)
    }
    return json(route, queue())
  })
  const noOverflow = async width => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    `Page overflows at ${width}px: ${page.url()}`)
  const touchSize = async (locator, name) => {
    const box = await locator.boundingBox()
    assert.ok(box && box.width >= 43 && box.height >= 43, `${name} is smaller than 44px: ${JSON.stringify(box)}`)
  }
  const visit = async (route, heading, width) => {
    await page.goto(origin + '/#/' + route)
    await page.getByRole('heading', { name: heading }).waitFor()
    await noOverflow(width)
  }

  await visit('runs', 'Scan runs', 320)
  const opener = page.getByRole('button', { name: 'Open navigation' })
  await touchSize(opener, 'Navigation opener')
  assert.equal(await opener.getAttribute('aria-expanded'), 'false')
  await touchSize(page.getByRole('button', { name: 'Star recent-run' }), 'Run star')
  for (const label of ['Status', 'Mode', 'Findings', 'Started', 'Duration']) {
    assert.equal(await page.locator('.run-table tbody tr').first().getByText(label, { exact: true }).isVisible(), true)
  }
  assert.equal(await page.locator('.run-table tbody tr').count(), 2)
  await page.getByRole('button', { name: 'Star recent-run' }).tap()
  await page.getByRole('button', { name: 'Starred' }).tap()
  assert.equal(await page.locator('.run-table tbody tr').count(), 1)
  await page.getByRole('button', { name: 'Grid view' }).tap()
  assert.equal(await page.locator('.run-tile').count(), 1)
  await page.getByRole('button', { name: 'List view' }).tap()
  const sortRuns = page.getByRole('combobox', { name: 'Sort runs' })
  await sortRuns.tap()
  await page.getByRole('listbox').waitFor()
  await noOverflow(320)
  const targetOption = page.getByRole('option', { name: 'Target', exact: true })
  await touchSize(targetOption, 'Sort option')
  await targetOption.tap()
  await page.getByRole('button', { name: 'Reverse run sort' }).tap()
  assert.match(new URL(page.url()).hash, /sort=target/)
  assert.match(new URL(page.url()).hash, /order=asc/)
  await opener.tap()
  assert.equal(await opener.getAttribute('aria-expanded'), 'true')
  await touchSize(page.getByRole('button', { name: 'Close navigation' }), 'Navigation close')
  await page.keyboard.press('Escape')
  assert.equal(await opener.getAttribute('aria-expanded'), 'false')
  await opener.tap()
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'New scan' }).tap()
  assert.equal(await opener.getAttribute('aria-expanded'), 'false')
  await page.getByRole('heading', { name: 'New scans' }).waitFor()
  await touchSize(page.getByRole('button', { name: `Move ${longTarget} down` }), 'Queue move')
  await page.getByRole('button', { name: 'Move example.net to top' }).tap()
  assert.deepEqual(moved, [{ id: 'queued-two', destination: 0 }])
  await page.getByRole('textbox', { name: 'Targets' }).fill('example.com')
  await page.getByText('strix --target example.com', { exact: true }).waitFor()
  await noOverflow(320)

  for (const width of [320, 360, 390, 568, 768, 1024]) {
    await page.setViewportSize({ width, height: 820 })
    await visit('runs', 'Scan runs', width)
    for (const label of ['Status', 'Mode', 'Findings', 'Started', 'Duration']) {
      assert.equal(await page.locator('.run-table tbody tr').first().getByText(label, { exact: true }).isVisible(), true)
    }
    await visit('launch', 'New scans', width)
    await touchSize(page.getByRole('button', { name: 'Move example.net down' }), 'Queue move')
    await visit('settings', 'Settings', width)
    await chooseOption(page, 'Maximum simultaneous runs', '1 run')
    await page.waitForFunction(() => document.querySelector('#launch-concurrency')?.getAttribute('data-value') === '1')
    await chooseOption(page, 'Maximum simultaneous runs', '2 runs')
    await page.waitForFunction(() => document.querySelector('#launch-concurrency')?.getAttribute('data-value') === '2')
    assert.equal(maxConcurrent, 2)
    await visit('api', 'Local API', width)
    await touchSize(page.getByRole('button', { name: 'Copy URL' }).first(), 'Copy URL')
    await noOverflow(width)
  }
  assert.deepEqual(errors, [])
})
