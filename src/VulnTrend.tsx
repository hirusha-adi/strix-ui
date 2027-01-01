import { useEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesCombined } from 'lucide-react'
import { severities, titleCase, type Run } from './model'
import './vuln-trend.css'

type Bucket = { start: number; end: number; total: number; counts: Map<string, number> }
type Timeline = { buckets: Bucket[]; dated: number; older: number; undated: number; severities: string[] }

const hour = 3_600_000
const hoursShown = 24

function buildTimeline(runs: Run[], now: number): Timeline {
  const first = Math.floor(now / hour) * hour - (hoursShown - 1) * hour
  const buckets = Array.from({ length: hoursShown }, (_, index) => ({
    start: first + index * hour, end: first + (index + 1) * hour,
    total: 0, counts: new Map<string, number>(),
  }))
  let dated = 0
  let older = 0
  let undated = 0
  const names = new Set<string>()
  for (const run of runs) for (const finding of run.findings) {
    const time = Date.parse(finding.timestamp || '')
    if (!Number.isFinite(time)) { undated++; continue }
    if (time < first) { older++; continue }
    if (time > now) continue
    const bucket = buckets[Math.floor((time - first) / hour)]
    if (!bucket) continue
    const severity = severities.includes(finding.severity) ? finding.severity : 'unknown'
    names.add(severity)
    dated++
    bucket.total++
    bucket.counts.set(severity, (bucket.counts.get(severity) || 0) + 1)
  }
  return { buckets, dated, older, undated,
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
  const [currentHour, setCurrentHour] = useState(() => Math.floor(Date.now() / hour) * hour)
  useEffect(() => {
    const timeout = window.setTimeout(() => setCurrentHour(Math.floor(Date.now() / hour) * hour),
      hour - Date.now() % hour + 100)
    return () => window.clearTimeout(timeout)
  }, [currentHour])
  const data = useMemo(() => buildTimeline(runs, Date.now()), [runs, currentHour])
  const [selectedStart, setSelectedStart] = useState<number | null>(null)
  const [scrollable, setScrollable] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const update = () => {
      const element = scrollRef.current
      setScrollable(!!element && element.scrollWidth > element.clientWidth + 1)
    }
    update()
    if (scrollRef.current) scrollRef.current.scrollLeft = scrollRef.current.scrollWidth
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [data.buckets.at(-1)?.start])
  const selected = data.buckets.find(item => item.start === selectedStart) ?? data.buckets.at(-1)
  const peak = Math.max(0, ...data.buckets.map(bucket => bucket.total))
  const points = data.buckets.map((bucket, index) => {
    return {
      x: (index + .5) * 1000 / data.buckets.length,
      y: 90 - bucket.total / Math.max(1, peak) * 80,
    }
  })
  const linePath = points.length ? `M 0 90 ${points.map(point => `L ${point.x} ${point.y}`).join(' ')} L 1000 ${points.at(-1)!.y}` : ''
  const areaPath = linePath ? `${linePath} L 1000 100 L 0 100 Z` : ''
  const chartWidth = Math.max(260, data.buckets.length * 44)
  return <section className="card vuln-trend" aria-labelledby="vuln-trend-title">
    <div className="trend-heading">
      <div><h2 id="vuln-trend-title"><ChartNoAxesCombined size={18} />Vulnerabilities over time</h2>
        <p>Hourly detections across all {runs.length} scans · last 24 hours · UTC</p></div>
      <strong>{data.dated.toLocaleString()} <span>findings in 24h</span></strong>
    </div>
    {data.buckets.length ? <>
      <div className="trend-plot">
        <span className="trend-y-label trend-y-max" aria-hidden="true">{peak}</span>
        <span className="trend-y-label trend-y-zero" aria-hidden="true">0</span>
        <div className="trend-scroll" ref={scrollRef} role="region" tabIndex={0} aria-label="Detection timeline; scroll horizontally to browse hours">
          <div className="trend-chart" style={{ minWidth: `${chartWidth}px`,
            gridTemplateColumns: `repeat(${data.buckets.length}, minmax(0, 1fr))` }}>
            <svg className="trend-line" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <path className="trend-area-path" d={areaPath} />
              <path className="trend-line-path" d={linePath} />
            </svg>
            {data.buckets.map((bucket, index) => <button type="button" className="trend-slot" key={bucket.start}
              aria-label={`${rangeLabel(bucket)}: ${bucket.total} ${bucket.total === 1 ? 'finding' : 'findings'}`}
              aria-pressed={selected?.start === bucket.start} title={`${rangeLabel(bucket)} · ${bucket.total} ${bucket.total === 1 ? 'finding' : 'findings'}`}
              onClick={() => setSelectedStart(bucket.start)}>
              <span className="trend-point" style={{ top: `${points[index].y}%` }} />
            </button>)}
          </div>
          <div className="trend-axis" style={{ minWidth: `${chartWidth}px` }}>
            <span>{axisFormat.format(data.buckets[0].start)}</span>
            <span>{axisFormat.format(data.buckets.at(-1)!.start)}</span>
          </div>
        </div>
      </div>
      {scrollable && <p className="trend-swipe">Swipe or scroll to browse the full timeline →</p>}
      {selected && <div className="trend-selection">
        <div><strong>{rangeLabel(selected)}</strong><span>{selected.total} {selected.total === 1 ? 'finding' : 'findings'}</span></div>
        <div className="trend-breakdown">
          {data.severities.map(name => {
            const count = selected.counts.get(name) || 0
            return count ? <span data-severity={name} key={name}><i className="dot" />{count} {titleCase(name)}</span> : null
          })}
          {!selected.total && <span>No findings in this hour</span>}
        </div>
      </div>}
    </> : <div className="trend-empty">No findings have a recorded detection time yet.</div>}
    {data.older > 0 && <p className="trend-undated">{data.older} earlier dated {data.older === 1 ? 'finding is' : 'findings are'} outside this 24-hour view.</p>}
    {data.undated > 0 && <p className="trend-undated">{data.undated} {data.undated === 1 ? 'finding has' : 'findings have'} no recorded detection time and {data.undated === 1 ? 'is' : 'are'} not plotted.</p>}
  </section>
}
