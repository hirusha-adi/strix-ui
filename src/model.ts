import { useEffect, useState } from 'react'

export interface Finding {
  id: string
  title: string
  severity: string
  cvss: number | null
  target: string
  timestamp: string | null
  endpoint: string
  cwe: string
  confidence: string
  fixEffort: string
  method: string
  findingClass: string
  agentId: string
  fingerprint: string
}

export interface Run {
  id: string
  name: string
  targets: string[]
  status: string
  mode: string
  hasSummary: boolean
  startTime: string | null
  endTime: string | null
  usage: { requests: number; tokens: number; cost: number }
  coverage: { surfacesReviewed: number | null; gaps: number | null; complete: boolean | null }
  findings: Finding[]
  files: { path: string; size: number; modified: string }[]
  warnings: string[]
}

export type Index = { directory: string; runs: Run[] }
export type RecordData = Record<string, unknown>

export const severities = ['critical', 'high', 'medium', 'low', 'info']

export function distribution(items: Finding[]) {
  const counts: Record<string, number> = Object.fromEntries(severities.map(s => [s, 0]))
  for (const item of items) {
    const name = severities.includes(item.severity) ? item.severity : 'unknown'
    counts[name] = (counts[name] || 0) + 1
  }
  return Object.entries(counts)
}

export const titleCase = (value: string) =>
  value ? value.replace(/_/g, ' ').replace(/^./, letter => letter.toUpperCase()) : 'Unknown'

export function target(run: Run) {
  return run.targets[0] || run.name || run.id
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  const n = Math.min(Math.floor(Math.log2(bytes) / 10), 4)
  return (bytes / 1024 ** n).toFixed(1) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][n]
}

export function dateParts(value: string | null) {
  const time = new Date(value || '')
  if (isNaN(time.getTime())) return ['—', '']
  return [
    time.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    time.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
  ]
}

export function elapsed(run: Run) {
  const start = Date.parse(run.startTime || '')
  const end = run.endTime ? Date.parse(run.endTime) : run.status === 'running' ? Date.now() : NaN
  return Math.max(0, end - start)
}

export function duration(run: Run) {
  const ms = elapsed(run)
  if (!Number.isFinite(ms)) return '—'
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor(ms / 60_000) % 60
  if (hours >= 24) return Math.floor(hours / 24) + 'd ' + hours % 24 + 'h'
  if (hours) return hours + 'h ' + minutes + 'm'
  return minutes + 'm ' + Math.floor(ms / 1000) % 60 + 's'
}

export function hasFile(run: Run, path: string) {
  return run.files.some(file => file.path === path)
}

export function fileUrl(id: string, path: string, download = false) {
  const params = new URLSearchParams({ run: id, path })
  if (download) params.set('download', '1')
  return '/api/file?' + params
}

export function useText(run: Run, path?: string) {
  const file = run.files.find(item => item.path === path)
  const url = file ? fileUrl(run.id, file.path) : ''
  const [request, setRequest] = useState<{ url: string; text: string | null; error: string | null }>()
  useEffect(() => {
    if (!url) return
    const abort = new AbortController()
    fetch(url, { signal: abort.signal })
      .then(async res => {
        if (!res.ok) throw new Error('Could not read file (' + res.status + ').')
        return res.text()
      })
      .then(text => setRequest({ url, text, error: null }))
      .catch(err => {
        if (!abort.signal.aborted) setRequest({ url, text: null, error: err.message })
      })
    return () => abort.abort()
  }, [url, file?.modified, file?.size])
  if (url && request?.url === url) return request
  return { text: null, error: path && !file ? 'File unavailable.' : null }
}

export function parseJSON(text: string | null) {
  if (!text) return null
  try { return JSON.parse(text) as unknown } catch { return null }
}

export function record(value: unknown): RecordData {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordData : {}
}

export function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)
}

export function runHref(id: string, section = 'findings', sub?: string) {
  return '#/runs/' + encodeURIComponent(id) + '/' + section + (sub ? '/' + encodeURIComponent(sub) : '')
}

function readRoute() {
  const hash = location.hash.slice(1)
  const path = hash.split('?')[0]
  const parts = path.split('/').filter(Boolean).map(s => {
    try { return decodeURIComponent(s) } catch { return s }
  })
  const params = new URLSearchParams(hash.slice(path.length))
  return { parts, params, path }
}

export function useRoute() {
  const [route, setRoute] = useState(readRoute)
  useEffect(() => {
    const change = () => {
      const next = readRoute()
      setRoute(next)
      if (next.path !== route.path) window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [route.path])
  function update(values: Record<string, string>) {
    const params = new URLSearchParams(route.params)
    if (!('page' in values)) params.delete('page')
    for (const [key, val] of Object.entries(values)) {
      if (val) params.set(key, val)
      else params.delete(key)
    }
    history.replaceState(null, '', '#' + (route.path || '/runs') + (params.size ? '?' + params : ''))
    setRoute(readRoute())
  }
  return { ...route, update }
}

export type Route = ReturnType<typeof useRoute>

export function openRunHref(run: Run) {
  return runHref(run.id, run.status === 'running' ? 'logs' : 'findings')
}
