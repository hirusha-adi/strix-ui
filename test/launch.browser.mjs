import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createApp } from '../server/index.mjs'

const payload = (route, value, status = 200) => route.fulfill({
  status,
  contentType: 'application/json; charset=utf-8',
  body: JSON.stringify(value),
})

test('queues targets, reorders them, opens a run, and saves concurrency on desktop and mobile', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'strix-launch-browser-'))
  const run = join(directory, 'synthetic-run')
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
  page.on('request', request => {
    if (!request.url().startsWith(origin + '/')) errors.push(`Unexpected request to ${request.url()}`)
  })
  const queue = {
    maxConcurrent: 1,
    jobs: [],
    worker: { running: true, pid: 12345 },
  }
  const accepted = []
  const moved = []
  let nextId = 1
  const snapshot = () => ({
    ...queue,
    jobs: queue.jobs.map(job => ({ ...job, position: job.status === 'queued'
      ? queue.jobs.filter(other => other.status === 'queued').indexOf(job) : null })),
  })
  await page.route('**/api/queue', async route => payload(route, snapshot()))
  await page.route('**/api/jobs', async route => {
    const { targets: submitted, baseCommand } = route.request().postDataJSON()
    accepted.push({ targets: submitted, baseCommand })
    for (const target of submitted) {
      queue.jobs.push({
        id: `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`,
        target,
        baseCommand,
        status: 'queued',
        createdAt: '2027-01-01T00:00:00Z',
        startedAt: null,
        endedAt: null,
        runId: null,
        error: null,
        position: queue.jobs.length,
      })
    }
    await payload(route, snapshot(), 201)
  })
  await page.route('**/api/jobs/*', async route => {
    const id = new URL(route.request().url()).pathname.split('/').pop()
    const index = queue.jobs.findIndex(job => job.id === id)
    if (index < 0) return payload(route, { error: 'Unknown job' }, 404)
    if (route.request().method() === 'DELETE') queue.jobs.splice(index, 1)
    else {
      const [job] = queue.jobs.splice(index, 1)
      const destination = route.request().postDataJSON().toIndex
      moved.push({ target: job.target, destination })
      queue.jobs.splice(destination, 0, job)
    }
    await payload(route, snapshot())
  })
  await page.route('**/api/settings', async route => {
    if (route.request().method() === 'PATCH') {
      queue.maxConcurrent = route.request().postDataJSON().maxConcurrent
      return payload(route, snapshot())
    }
    return payload(route, { maxConcurrent: queue.maxConcurrent, worker: queue.worker })
  })
  const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  try {
    await page.goto(origin + '/#/launch')
    await page.getByRole('heading', { name: 'New scans' }).waitFor()
    assert.equal(await page.getByRole('textbox', { name: 'Base command' }).inputValue(), 'strix -n')
    await page.getByRole('textbox', { name: 'Targets' }).fill('example.org\nhttps://app.example.org\n./project')
    await page.getByText('strix -n --target example.org', { exact: true }).waitFor()
    await page.getByRole('textbox', { name: 'Base command' }).fill('strix -n --target')
    await page.getByText('strix -n --target example.org', { exact: true }).waitFor()
    await page.getByRole('textbox', { name: 'Base command' }).fill('strix -n --scan-mode deep {target}')
    await page.getByText('strix -n --scan-mode deep example.org', { exact: true }).waitFor()
    await page.locator('input[type=file]').setInputFiles({
      name: 'more-targets.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('target\n./another-project\n'),
    })
    await page.getByText('4 targets', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Queue 4 scans' }).click()
    await page.getByText('4 targets were added to the queue.').waitFor()
    assert.deepEqual(accepted, [{
      targets: ['example.org', 'https://app.example.org', './project', './another-project'],
      baseCommand: 'strix -n --scan-mode deep {target}',
    }])
    await page.locator('.launch-job-command').first().getByText('strix -n --scan-mode deep {target}').waitFor()
    await page.reload()
    await page.waitForFunction(() => document.querySelector('#launch-base-command')?.value === 'strix -n --scan-mode deep {target}')
    assert.equal(await page.getByRole('textbox', { name: 'Base command' }).inputValue(), 'strix -n --scan-mode deep {target}')
    await page.getByRole('button', { name: 'Move ./another-project to top' }).click()
    assert.deepEqual(moved, [{ target: './another-project', destination: 0 }])
    await page.getByRole('button', { name: 'Remove ./project from queue' }).click()
    assert.deepEqual(queue.jobs.map(job => job.target), ['./another-project', 'example.org', 'https://app.example.org'])
    await noOverflow()

    await mkdir(run)
    await writeFile(join(run, 'run.json'), JSON.stringify({
      run_name: 'synthetic-run',
      status: 'running',
      start_time: '2027-01-01T00:00:00Z',
      targets_info: [{ original: 'example.org' }],
      scan_mode: 'deep',
    }))
    await writeFile(join(run, 'strix.log'), '2027-01-01 00:00:01.000 INFO    Synthetic scan started\n')
    queue.jobs[0].status = 'running'
    queue.jobs[0].runId = 'synthetic-run'
    queue.jobs[0].startedAt = '2027-01-01T00:00:00Z'
    await page.getByRole('button', { name: 'Refresh queue' }).click()
    await page.getByRole('link', { name: 'Open run' }).click()
    await page.getByText('Synthetic scan started').waitFor()
    assert.ok(page.url().endsWith('#/runs/synthetic-run/logs'))

    await page.getByRole('link', { name: 'Settings' }).click()
    await page.getByLabel('Maximum simultaneous runs').selectOption('2')
    await page.getByText('Concurrency limit saved.').waitFor()
    assert.equal(queue.maxConcurrent, 2)
    await page.reload()
    await page.waitForFunction(() => document.querySelector('#launch-concurrency')?.value === '2')
    assert.equal(await page.getByLabel('Maximum simultaneous runs').inputValue(), '2')
    await noOverflow()

    await page.setViewportSize({ width: 360, height: 840 })
    await noOverflow()
    await page.getByRole('link', { name: 'View queue' }).click()
    await page.getByRole('heading', { name: 'New scans' }).waitFor()
    queue.jobs[1].baseCommand = '<img src=x onerror=alert(1)>'
    await page.getByRole('button', { name: 'Refresh queue' }).click()
    await page.locator('.launch-job-command').getByText('<img src=x onerror=alert(1)>').waitFor()
    assert.equal(await page.locator('.launch-job-main img').count(), 0)
    await noOverflow()

    const batch = Array.from({ length: 205 }, (_, index) => `batch-${index}.example.org`)
    await page.getByRole('textbox', { name: 'Targets' }).fill(batch.join('\n'))
    await page.getByRole('button', { name: 'Queue 205 scans' }).click()
    await page.getByText('205 targets were added to the queue.').waitFor()
    assert.equal(await page.locator('.launch-job[data-status="queued"]').count(), 15)
    await page.getByRole('button', { name: 'Next waiting targets page' }).click()
    assert.equal(await page.locator('.launch-job[data-status="queued"]').count(), 15)
    await page.getByRole('spinbutton', { name: 'waiting targets page number' }).fill('14')
    await page.getByRole('spinbutton', { name: 'waiting targets page number' }).press('Enter')
    await page.getByText('196–207 of 207 waiting targets').waitFor()
    assert.equal(await page.locator('.launch-job[data-status="queued"]').count(), 12)
    await page.getByRole('button', { name: 'Move batch-204.example.org to top' }).click()
    assert.deepEqual(moved.at(-1), { target: 'batch-204.example.org', destination: 0 })
    await noOverflow()
    assert.deepEqual(errors, [])
  } finally { await page.close() }
})
