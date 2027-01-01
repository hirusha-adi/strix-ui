import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

export function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

// All paths in the API are relative, slash-separated paths. Never follow a
// symlink in either the run directory or a nested artifact directory.
export async function openFile(root, relative) {
  const parts = relative.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\\0:]/.test(part))) {
    throw invalid('Invalid file path')
  }
  const name = parts.pop()
  for (const part of parts) {
    root = join(root, part)
    if (!(await lstat(root)).isDirectory()) throw invalid('Directory not found', 404)
  }
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) throw invalid('File not found', 404)
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

async function listFiles(root, warnings, dir = '') {
  const files = []
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name
    try {
      if (entry.isDirectory()) {
        files.push(...await listFiles(root, warnings, path))
      } else if (entry.isFile()) {
        const stat = await lstat(join(root, path))
        if (stat.isFile()) files.push({ path, size: stat.size, modified: stat.mtime.toISOString() })
      }
    } catch (error) {
      // A running scan may replace or remove files while we read the directory.
      if (error.code !== 'ENOENT') warnings.push(`Could not inspect ${path}`)
    }
  }
  return files
}

const text = value => typeof value === 'string' ? value.trim() : ''
const number = value => Number.isFinite(value) ? value : 0

function date(value) {
  const parsed = Date.parse(text(value).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/, '$1T$2Z'))
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

function finding(entry, index) {
  const id = text(entry?.id) || `vuln-${String(index + 1).padStart(4, '0')}`
  const severity = text(entry?.severity).toLowerCase()
  const score = Number.parseFloat(entry?.cvss)
  return {
    id,
    title: text(entry?.title) || id,
    severity: severity === 'informational' ? 'info' : severity || 'unknown',
    cvss: Number.isFinite(score) ? score : null,
    target: text(entry?.target),
    timestamp: date(entry?.timestamp),
    endpoint: text(entry?.endpoint),
  }
}

// Older runs can consist of the Markdown reports and a CSV index only.
function markdownFinding(path, body) {
  const header = body.split(/^## /m, 1)[0]
  const fields = Object.fromEntries(header.matchAll(/^\*\*([^:]+):\*\*[ \t]*(.*)$/gm)
    .map(([, key, value]) => [key.toLowerCase(), value]))
  return {
    ...fields,
    id: fields.id || basename(path, '.md'),
    title: header.match(/^# (.+)$/m)?.[1],
    timestamp: fields.found,
  }
}

function csvFindings(body) {
  const rows = body.trim().split(/\r?\n/).map(line =>
    Array.from(line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g),
      ([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain))
  const keys = rows.shift()
  return rows.filter(row => row.length > 1).map(row =>
    Object.fromEntries(keys.map((key, i) => [key, row[i]])))
}

async function describeRun(directory, id, previous) {
  const warnings = []
  const files = (await listFiles(join(directory, id), warnings))
    .sort((a, b) => a.path.localeCompare(b.path))
  // Re-stat the tree on each refresh, but avoid parsing large, unchanged
  // run.json files. Partial reads are always retried on the next poll.
  if (previous && !warnings.length && !previous.warnings.length &&
      previous.files.length === files.length && files.every((file, i) => {
        const old = previous.files[i]
        return old.path === file.path && old.size === file.size && old.modified === file.modified
      })) return previous
  const paths = new Set(files.map(file => file.path))
  const read = async path => {
    if (!paths.has(path)) return
    try {
      const file = await openFile(directory, `${id}/${path}`)
      try {
        const body = await file.readFile('utf8')
        return path.endsWith('.json') ? JSON.parse(body) : body
      } finally {
        await file.close()
      }
    } catch {
      warnings.push(`Could not read ${path}`)
    }
  }

  const run = await read('run.json') ?? {}
  const data = await read('vulnerabilities.json')
  let entries = Array.isArray(data) ? data : data?.vulnerabilities
  if (!Array.isArray(entries)) {
    if (data != null) warnings.push('Unrecognized vulnerabilities.json format')
    const reports = new Map()
    for (const path of paths) {
      if (!/^vulnerabilities\/[^/]+\.md$/i.test(path)) continue
      const entry = markdownFinding(path, await read(path) ?? '')
      reports.set(entry.id, entry)
    }
    for (const row of csvFindings(await read('vulnerabilities.csv') ?? '')) {
      if (row.id && !reports.has(row.id)) reports.set(row.id, row)
    }
    entries = [...reports.values()]
  }
  const findings = entries.map(finding)
  const targets = (Array.isArray(run.targets_info) ? run.targets_info : [])
    .map(target => text(target) || text(target?.original) || text(target?.details?.target_url))
    .filter(Boolean)
  const usage = run.llm_usage
  return {
    id,
    name: text(run.run_name) || id,
    targets: [...new Set(targets.length ? targets : findings.map(f => f.target).filter(Boolean))],
    status: text(run.status).toLowerCase() || (paths.has('penetration_test_report.md') ? 'completed' : 'unknown'),
    mode: text(run.scan_mode) || 'unknown',
    hasSummary: !!(run.scan_results?.executive_summary || run.scan_results?.technical_analysis),
    startTime: date(run.start_time),
    endTime: date(run.end_time),
    usage: {
      requests: number(usage?.requests),
      tokens: number(usage?.total_tokens),
      cost: number(usage?.cost ?? usage?.observed_cost),
    },
    findings,
    files,
    warnings,
  }
}

const completedStates = new Set(['completed', 'complete', 'success', 'succeeded', 'done'])
const terminalStates = new Set([
  'failed', 'error', 'aborted', 'stopped', 'cancelled', 'canceled',
  'interrupted', 'timed_out', 'timeout', 'terminated', 'finished',
])

export async function runStatus(directory, id, previous) {
  const folder = await lstat(join(directory, id))
  if (!folder.isDirectory()) throw invalid('Run unavailable', 404)
  const run = await describeRun(directory, id, previous)
  const { status, startTime, endTime, findings, files, warnings } = run
  const completed = completedStates.has(status)
  const lastUpdated = files.reduce((latest, file) => file.modified > latest ? file.modified : latest, '')
  return {
    id, status, completed,
    finished: completed || terminalStates.has(status) || !!endTime,
    startTime, endTime,
    lastUpdated: lastUpdated || folder.mtime.toISOString(),
    findings: findings.length,
    hasReport: files.some(file => file.path === 'penetration_test_report.md'),
    warnings,
  }
}

export async function listRuns(directory, previous = []) {
  const byId = new Map(previous.map(run => [run.id, run]))
  const runs = []
  for (const dir of await readdir(directory, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue
    try {
      runs.push(await describeRun(directory, dir.name, byId.get(dir.name)))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  runs.sort((a, b) => (b.startTime ?? '').localeCompare(a.startTime ?? '') || a.id.localeCompare(b.id))
  return { directory, runs }
}
