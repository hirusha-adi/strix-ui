import { useEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesCombined } from 'lucide-react'
import { severities, titleCase, type Run } from './model'
import './vuln-trend.css'

type Unit = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year'
type Bucket = { start: number; end: number; total: number; counts: Map<string, number> }
type Timeline = { buckets: Bucket[]; unit: Unit; dated: number; undated: number; severities: string[] }

const units: Unit[] = ['hour', 'day', 'week', 'month', 'quarter', 'year']
const hour = 3_600_000
const day = hour * 24

function floorTime(time: number, unit: Unit, years = 1) {
  const date = new Date(time)
  const year = Math.floor(date.getUTCFullYear() / years) * years
  if (unit === 'year') return Date.UTC(year, 0, 1)
  const month = date.getUTCMonth()
  if (unit === 'quarter') return Date.UTC(year, Math.floor(month / 3) * 3, 1)
  if (unit === 'month') return Date.UTC(year, month, 1)
  const midnight = Date.UTC(date.getUTCFullYear(), month, date.getUTCDate())
  if (unit === 'week') return midnight - ((date.getUTCDay() + 6) % 7) * day
  if (unit === 'day') return midnight
  return midnight + date.getUTCHours() * hour
}

function advance(time: number, unit: Unit, years = 1) {
  const date = new Date(time)
  if (unit === 'hour') return time + hour
  if (unit === 'day') return time + day
  if (unit === 'week') return time + 7 * day
  if (unit === 'month') return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
  if (unit === 'quarter') return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 3, 1)
  return Date.UTC(date.getUTCFullYear() + years, 0, 1)
}

function times(min: number, max: number, unit: Unit, years = 1) {
  const starts: number[] = []
  for (let start = floorTime(min, unit, years); start <= max && starts.length <= 36;
    start = advance(start, unit, years)) starts.push(start)
  return starts
}

function buildTimeline(runs: Run[]): Timeline {
  const observations: { time: number; severity: string }[] = []
  let undated = 0
  const names = new Set<string>()
  for (const run of runs) for (const finding of run.findings) {
    const time = Date.parse(finding.timestamp || '')
    if (!Number.isFinite(time)) { undated++; continue }
    const severity = severities.includes(finding.severity) ? finding.severity : 'unknown'
    names.add(severity)
    observations.push({ time, severity })
  }
  if (!observations.length) return { buckets: [], unit: 'day', dated: 0, undated, severities: [] }
  let first = Infinity
  let last = -Infinity
  for (const item of observations) {
    if (item.time < first) first = item.time
    if (item.time > last) last = item.time
  }
  let unit: Unit = 'year'
  let years = 1
  let starts: number[] = []
  for (const candidate of units) {
    const values = times(first, last, candidate)
    if (values.length <= 32) { unit = candidate; starts = values; break }
  }
  if (!starts.length) {
    years = Math.ceil((new Date(last).getUTCFullYear() - new Date(first).getUTCFullYear() + 1) / 32)
    starts = times(first, last, 'year', years)
  }
  const buckets = starts.map((start, index) => ({
    start, end: starts[index + 1] ?? advance(start, unit, years), total: 0, counts: new Map<string, number>(),
  }))
  for (const observation of observations) {
    const bucket = buckets.find(item => observation.time >= item.start && observation.time < item.end)
    if (!bucket) continue
    bucket.total++
    bucket.counts.set(observation.severity, (bucket.counts.get(observation.severity) || 0) + 1)
  }
  return { buckets, unit, dated: observations.length, undated,
    severities: [...severities, 'unknown'].filter(name => names.has(name)) }
}

const axisFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', month: 'short', day: 'numeric', hour: '2-digit', hourCycle: 'h23',
})
const fullFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function rangeLabel(bucket: Bucket) {
  return `${fullFormat.format(bucket.start)} to ${fullFormat.format(bucket.end)} UTC`
}

export function VulnTrend({ runs }: { runs: Run[] }) {
  const data = useMemo(() => buildTimeline(runs), [runs])
  const [selectedStart, setSelectedStart] = useState<number | null>(null)
  const [scrollable, setScrollable] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const update = () => {
      const element = scrollRef.current
      setScrollable(!!element && element.scrollWidth > element.clientWidth + 1)
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [data.buckets.length])
  const selected = data.buckets.find(item => item.start === selectedStart) ?? data.buckets[0]
  let cumulative = 0
  const points = data.buckets.map((bucket, index) => {
    cumulative += bucket.total
    return {
      x: (index + .5) * 1000 / data.buckets.length,
      y: 90 - cumulative / data.dated * 80,
      cumulative,
    }
  })
  const linePath = points.length ? `M 0 90 ${points.map(point => `L ${point.x} ${point.y}`).join(' ')} L 1000 ${points.at(-1)!.y}` : ''
  const areaPath = linePath ? `${linePath} L 1000 100 L 0 100 Z` : ''
  const selectedTotal = points[data.buckets.findIndex(item => item.start === selected?.start)]?.cumulative ?? 0
  const chartWidth = Math.max(260, data.buckets.length * 44)
  return <section className="card vuln-trend" aria-labelledby="vuln-trend-title">
    <div className="trend-heading">
      <div><h2 id="vuln-trend-title"><ChartNoAxesCombined size={18} />Vulnerabilities over time</h2>
        <p>Cumulative detections across all {runs.length} scans · UTC
          {data.buckets.length > 0 && ` · grouped by ${data.unit}`}</p></div>
      <strong>{data.dated.toLocaleString()} <span>dated findings</span></strong>
    </div>
    {data.buckets.length ? <>
      <div className="trend-scroll" ref={scrollRef} role="region" tabIndex={0} aria-label="Detection timeline; scroll horizontally to browse dates">
        <div className="trend-chart" style={{ minWidth: `${chartWidth}px`,
          gridTemplateColumns: `repeat(${data.buckets.length}, minmax(0, 1fr))` }}>
          <svg className="trend-line" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
            <path className="trend-area-path" d={areaPath} />
            <path className="trend-line-path" d={linePath} />
          </svg>
          <span className="trend-y-label trend-y-max" aria-hidden="true">{data.dated}</span>
          <span className="trend-y-label trend-y-zero" aria-hidden="true">0</span>
          {data.buckets.map((bucket, index) => <button type="button" className="trend-slot" key={bucket.start}
            aria-label={`${rangeLabel(bucket)}: ${bucket.total} ${bucket.total === 1 ? 'finding' : 'findings'}, ${points[index].cumulative} total so far`}
            aria-pressed={selected?.start === bucket.start} title={`${rangeLabel(bucket)} · ${bucket.total} findings`}
            onClick={() => setSelectedStart(bucket.start)}>
            <span className="trend-point" style={{ top: `${points[index].y}%` }} />
          </button>)}
        </div>
        <div className="trend-axis" style={{ minWidth: `${chartWidth}px` }}>
          <span>{axisFormat.format(data.buckets[0].start)}</span>
          <span>{axisFormat.format(data.buckets.at(-1)!.start)}</span>
        </div>
      </div>
      {scrollable && <p className="trend-swipe">Swipe or scroll to browse the full timeline →</p>}
      {selected && <div className="trend-selection">
        <div><strong>{rangeLabel(selected)}</strong><span>{selected.total} {selected.total === 1 ? 'finding' : 'findings'} · {selectedTotal} total so far</span></div>
        <div className="trend-breakdown">
          {data.severities.map(name => {
            const count = selected.counts.get(name) || 0
            return count ? <span data-severity={name} key={name}><i className="dot" />{count} {titleCase(name)}</span> : null
          })}
          {!selected.total && <span>No findings in this interval</span>}
        </div>
      </div>}
    </> : <div className="trend-empty">No findings have a recorded detection time yet.</div>}
    {data.undated > 0 && <p className="trend-undated">{data.undated} {data.undated === 1 ? 'finding has' : 'findings have'} no recorded detection time and {data.undated === 1 ? 'is' : 'are'} not plotted.</p>}
  </section>
}
