import { constants } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import Papa from 'papaparse'
import { readIndexJson } from './index-json.mjs'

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

async function listFiles(root, warnings, dir = '', files = []) {
  for await (const entry of await opendir(join(root, dir))) {
    const path = dir ? `${dir}/${entry.name}` : entry.name
    try {
      if (entry.isDirectory()) {
        await listFiles(root, warnings, path, files)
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
const count = value => Number.isFinite(value) && value >= 0 ? value : null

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
    cwe: text(entry?.cwe).toUpperCase(),
    confidence: text(entry?.confidence).toLowerCase(),
    fixEffort: text(entry?.fix_effort).toLowerCase(),
    method: text(entry?.method).toUpperCase(),
    findingClass: text(entry?.finding_class).toLowerCase(),
    agentId: text(entry?.agent_id),
    fingerprint: text(entry?.fingerprint),
  }
}

// Older runs can consist of the Markdown reports and a CSV index only.
async function markdownFinding(file, path) {
  const fields = {}
  for await (const line of file.readLines()) {
    if (line.startsWith('## ')) break
    if (!fields.title && line.startsWith('# ')) fields.title = line.slice(2)
    const match = line.match(/^\*\*([^:]+):\*\*[ \t]*(.*)$/)
    if (match) fields[match[1].toLowerCase()] = match[2]
  }
  return {
    ...fields,
    id: fields.id || basename(path, '.md'),
    timestamp: fields.found,
  }
}

async function csvFindings(file, reports) {
  const csv = Papa.parse(Papa.NODE_STREAM_INPUT, { header: true, delimiter: ',', skipEmptyLines: true })
  await pipeline(file.createReadStream({ encoding: 'utf8' }), csv, async rows => {
    for await (const row of rows) {
      if (row.id && !reports.has(row.id)) reports.set(row.id, finding(row, reports.size))
    }
  })
}

const markdownPath = /^vulnerabilities\/[^/]+\.md$/i
const indexFile = ({ path }) => path === 'run.json' || path === 'vulnerabilities.json' ||
  path === 'vulnerabilities.csv' || path === 'coverage.json' ||
  path === 'penetration_test_report.md' || markdownPath.test(path)

function unchanged(previous, files) {
  return previous.length === files.length && files.every((file, i) => {
    const old = previous[i]
    return old.path === file.path && old.size === file.size && old.modified === file.modified
  })
}

async function describeRun(directory, id, previous) {
  const warnings = []
  const files = (await listFiles(join(directory, id), warnings))
    .sort((a, b) => a.path.localeCompare(b.path))
  // A live log or agents.db write changes the file inventory, but does not
  // invalidate run metadata. Partial reads are retried on the next poll.
  if (previous && !warnings.length && !previous.warnings.length) {
    if (unchanged(previous.files, files)) return previous
    if (unchanged(previous.files.filter(indexFile), files.filter(indexFile))) return { ...previous, files }
  }
  const paths = new Set(files.map(file => file.path))
  const read = async (path, parse) => {
    if (!paths.has(path)) return
    try {
      const file = await openFile(directory, `${id}/${path}`)
      try {
        return await parse(file, path)
      } finally {
        await file.close()
      }
    } catch {
      warnings.push(`Could not read ${path}`)
    }
  }

  const run = await read('run.json', readIndexJson) ?? {}
  const coverage = await read('coverage.json', readIndexJson) ?? {}
  const data = await read('vulnerabilities.json', readIndexJson)
  const entries = Array.isArray(data) ? data : data?.vulnerabilities
  let findings
  if (Array.isArray(entries)) findings = entries.map(finding)
  else {
    if (data != null) warnings.push('Unrecognized vulnerabilities.json format')
    const reports = new Map()
    for (const path of paths) {
      if (!markdownPath.test(path)) continue
      const entry = await read(path, markdownFinding) ?? { id: basename(path, '.md') }
      reports.set(entry.id, finding(entry, reports.size))
    }
    await read('vulnerabilities.csv', file => csvFindings(file, reports))
    findings = [...reports.values()]
  }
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
    coverage: {
      surfacesReviewed: count(coverage.summary?.surfaces_reviewed),
      gaps: count(coverage.summary?.gaps),
      complete: typeof coverage.completeness?.complete === 'boolean' ? coverage.completeness.complete : null,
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
  for await (const dir of await opendir(directory)) {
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
