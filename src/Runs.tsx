import { useEffect, useMemo, useState } from 'react'
import {
  Activity, AlertTriangle, ArrowDownUp, ArrowUpRight, CalendarDays, ChevronRight, CircleDashed, Layers, LayoutGrid,
  List, ScanLine, ShieldAlert, Star,
} from 'lucide-react'
import {
  distribution, duration, elapsed, openRunHref, severities, target, titleCase,
  type Finding, type Route, type Run,
} from './model'
import { Empty, Filter, RunLabel, SearchBox, SeverityBar, SortHead, Stamp, Status, usePage } from './shared'
import { VulnTrend } from './VulnTrend'
import './runs.css'

function StatusRing({ runs, statuses }: { runs: Run[]; statuses: string[] }) {
  let start = 0
  return <svg className="status-ring" viewBox="0 0 112 112" aria-hidden="true">
    {statuses.map(status => {
      const length = runs.filter(r => r.status === status).length / runs.length * 100
      const offset = -start
      start += length
      const arc = statuses.length === 1 ? 100 : Math.max(0.2, length - 0.9)
      return <circle key={status} cx="56" cy="56" r="47" fill="none" data-status={status}
        pathLength="100" strokeDasharray={arc + ' ' + (100 - arc)} strokeDashoffset={offset} />
    })}
  </svg>
}

function Overview({ runs, route }: { runs: Run[]; route: Route }) {
  const statuses = [...new Set(runs.map(run => run.status))]
  const findings = runs.flatMap(run => run.findings)
  return <section className="overview" aria-label="Scan summary">
    <div className="card run-total">
      <StatusRing runs={runs} statuses={statuses} />
      <div className="metric-title"><ScanLine size={18} />Total runs</div>
      <div className="metric-total">{runs.length}</div>
      <div className="status-legend">
        {statuses.map(status =>
          <button key={status} data-status={status}
            aria-pressed={route.params.get('status') === status}
            onClick={() => route.update({ status: route.params.get('status') === status ? '' : status })}>
            <i className="dot" /><b>{runs.filter(r => r.status === status).length}</b> {titleCase(status)}
          </button>)}
      </div>
    </div>
    <div className="card finding-total">
      <div className="metric-title"><ShieldAlert size={18} />Total findings
        <a className="more-link" href="#/findings">View all <ArrowUpRight size={15} /></a>
      </div>
      <div className="metric-middle">
        <div className="metric-total">{findings.length}</div>
        <SeverityBar findings={findings} />
      </div>
      <div className="severity-legend">
        {distribution(findings).map(([name,n]) =>
          <a href={'#/findings?severity=' + name} key={name} data-severity={name}>
            <i className="dot" />{titleCase(name)} <b>{n}</b>
          </a>)}
      </div>
    </div>
  </section>
}

function FindingCount({ findings }: { findings: Finding[] }) {
  return <div className="finding-count"><strong>{findings.length}</strong>
    <SeverityBar findings={findings} /></div>
}

function Mode({ run }: { run: Run }) {
  return <span className="run-mode"><Layers size={16} />{titleCase(run.mode)}</span>
}

function RunTable({ runs, route, href, starred, toggleStar }: {
  runs: Run[]; route: Route; href: (run: Run) => string; starred: Set<string>; toggleStar: (id: string) => void
}) {
  return <div className="card table-panel">
    <table className="table data-table run-table">
      <thead><tr>
        <SortHead name="target" route={route}>Target</SortHead>
        <th>Status</th>
        <th className="mode-col">Mode</th>
        <SortHead name="findings" route={route}>Findings</SortHead>
        <SortHead name="started" defaultKey="started" className="date-col" route={route}>Started</SortHead>
        <SortHead name="duration" className="duration-col" route={route}>Duration</SortHead>
        <th className="go-col" />
      </tr></thead>
      <tbody>{runs.map(run => <tr key={run.id} onClick={() => location.hash = href(run)}>
        <td><div className="run-target-cell"><button type="button" className="run-star" aria-pressed={starred.has(run.id)}
          aria-label={`${starred.has(run.id) ? 'Unstar' : 'Star'} ${run.id}`}
          onClick={event => { event.stopPropagation(); toggleStar(run.id) }}>
          <Star size={16} fill={starred.has(run.id) ? 'currentColor' : 'none'} /></button>
          <RunLabel run={run} href={href(run)} /></div></td>
        <td><span className="mobile-run-field-label">Status</span><Status value={run.status} /></td>
        <td className="mode-col"><span className="mobile-run-field-label">Mode</span><Mode run={run} /></td>
        <td><span className="mobile-run-field-label">Findings</span><FindingCount findings={run.findings} /></td>
        <td className="date-col"><span className="mobile-run-field-label">Started</span><Stamp time={run.startTime} /></td>
        <td className="duration-col"><span className="mobile-run-field-label">Duration</span>{duration(run)}</td>
        <td className="go-col"><ChevronRight size={18} /></td>
      </tr>)}</tbody>
    </table>
  </div>
}

function RunCards({ runs, href, starred, toggleStar }: {
  runs: Run[]; href: (run: Run) => string; starred: Set<string>; toggleStar: (id: string) => void
}) {
  return <div className="run-grid">{runs.map(run =>
    <div key={run.id} className="card run-tile" onClick={() => location.hash = href(run)}>
      <div className="tile-heading"><RunLabel run={run} href={href(run)} />
        <button type="button" className="run-star" aria-pressed={starred.has(run.id)}
          aria-label={`${starred.has(run.id) ? 'Unstar' : 'Star'} ${run.id}`}
          onClick={event => { event.stopPropagation(); toggleStar(run.id) }}>
          <Star size={16} fill={starred.has(run.id) ? 'currentColor' : 'none'} /></button>
        <ChevronRight size={18} /></div>
      <div className="tile-row"><Status value={run.status} /><Mode run={run} /></div>
      <div className="tile-row"><span>Findings</span><FindingCount findings={run.findings} /></div>
      <div className="tile-row"><Stamp time={run.startTime} /><span>{duration(run)}</span></div>
    </div>
  )}</div>
}

function savedStars(directory: string): string[] {
  try {
    const values = JSON.parse(localStorage.getItem('strix.stars.' + directory) || '[]')
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : []
  } catch { return [] }
}

export function Runs({ runs, route, directory }: { runs: Run[]; route: Route; directory: string }) {
  const { params, update } = route
  const [starredIds, setStarredIds] = useState(() => savedStars(directory))
  useEffect(() => setStarredIds(savedStars(directory)), [directory])
  const starred = useMemo(() => new Set(starredIds), [starredIds])
  const toggleStar = (id: string) => {
    const next = starred.has(id) ? starredIds.filter(value => value !== id) : [...starredIds, id]
    setStarredIds(next)
    localStorage.setItem('strix.stars.' + directory, JSON.stringify(next))
  }
  const href = (run: Run) => {
    const context = new URLSearchParams({ from: 'runs', return: params.toString() })
    return openRunHref(run) + '?' + context
  }
  const query = params.get('q') || ''
  const status = params.get('status') || ''
  const severity = params.get('severity') || ''
  const grid = params.get('view') === 'grid'
  const starredOnly = params.get('star') === '1'
  const range = params.get('range') || ''
  const after = params.get('after') || ''
  const before = params.get('before') || ''
  const dateField = params.get('dateField') === 'ended' ? 'ended' : 'started'
  const days = range === 'day' ? 1 : range === 'week' ? 7 : range === 'month' ? 30 : 0
  const dateStart = days ? Date.now() - days * 86_400_000 : after ? Date.parse(after + 'T00:00:00') : NaN
  const dateEnd = days ? Date.now() : before ? Date.parse(before + 'T23:59:59.999') : NaN
  const customDates = range === 'custom' || (!range && !!(after || before))
  const sort = params.get('sort')
  const dir = params.get('order') === 'asc' ? 1 : -1
  const filtered = runs.filter(run =>
    (!status || run.status === status) &&
    (!starredOnly || starred.has(run.id)) &&
    (!severity || run.findings.some(f => f.severity === severity)) &&
    ((!Number.isFinite(dateStart) && !Number.isFinite(dateEnd)) || (() => {
      const value = Date.parse(dateField === 'ended' ? run.endTime || '' : run.startTime || '')
      return Number.isFinite(value) && (!Number.isFinite(dateStart) || value >= dateStart) &&
        (!Number.isFinite(dateEnd) || value <= dateEnd)
    })()) &&
    [run.id, run.name, run.mode, ...run.targets].join(' ').toLowerCase().includes(query.toLowerCase().trim())
  ).sort((a, b) => {
    if (sort === 'findings') return dir * (a.findings.length - b.findings.length)
    if (sort === 'duration') return dir * ((elapsed(a) || 0) - (elapsed(b) || 0))
    if (sort === 'target') return dir * target(a).localeCompare(target(b))
    return dir * ((a.startTime || '').localeCompare(b.startTime || '') || a.id.localeCompare(b.id))
  })
  const { visible, footer } = usePage(route, filtered, 'run', 15)
  if (!runs.length) return <Empty title="No runs yet">Scan folders will appear here as Strix creates them.</Empty>
  return <>
    <Overview runs={runs} route={route} />
    <VulnTrend runs={runs} />
    <div className="toolbar">
      <SearchBox placeholder="Search runs..." value={query} onChange={q => update({ q })} />
      <Filter label="All statuses" options={[...new Set(runs.map(run => run.status))].map(s => [s,titleCase(s)])}
        icon={<CircleDashed size={16} />} value={status} onChange={status => update({ status })} />
      <Filter label="All severities" options={severities.map(s => [s,titleCase(s)])} value={severity}
        icon={<AlertTriangle size={16} />} onChange={severity => update({ severity })} />
      <div className="view-switch" role="group" aria-label="Run layout">
        <button aria-label="List view" title="List view" aria-pressed={!grid} onClick={() => update({ view: '' })}><List size={18} /></button>
        <button aria-label="Grid view" title="Grid view" aria-pressed={grid} onClick={() => update({ view: 'grid' })}><LayoutGrid size={17} /></button>
      </div>
    </div>
    <div className="mobile-run-sort" role="group" aria-label="Sort runs">
      <Filter label="Sort runs" value={sort || 'started'}
        options={[["started", "Started"], ["target", "Target"], ["findings", "Findings"], ["duration", "Duration"]]}
        onChange={sort => update({ sort: sort || 'started' })} />
      <button type="button" className="action" aria-label="Reverse run sort"
        onClick={() => update({ order: dir === -1 ? 'asc' : 'desc' })}>
        <ArrowDownUp size={16} />{dir === -1 ? 'Descending' : 'Ascending'}
      </button>
    </div>
    <div className="run-extra-filters">
      <Filter label="Any date" icon={<CalendarDays size={16} />} value={range || (customDates ? 'custom' : '')}
        options={[["day", "Past day"], ["week", "Past 7 days"], ["month", "Past 30 days"], ["custom", "Custom dates"]]}
        onChange={value => update({ range: value, after: '', before: '' })} />
      <Filter label="Started date" value={dateField === 'ended' ? 'ended' : ''}
        options={[["ended", "Ended date"]]} onChange={value => update({ dateField: value })} />
      {customDates && <>
        <label>From <input type="date" aria-label="Runs from date" value={after}
          onChange={event => update({ range: 'custom', after: event.target.value })} /></label>
        <label>To <input type="date" aria-label="Runs to date" value={before}
          onChange={event => update({ range: 'custom', before: event.target.value })} /></label>
      </>}
      <button type="button" className="action run-star-filter" aria-pressed={starredOnly}
        onClick={() => update({ star: starredOnly ? '' : '1' })}><Star size={15} fill={starredOnly ? 'currentColor' : 'none'} />Starred</button>
    </div>
    {visible.length === 0 ? <Empty title="No matching runs">
      <button className="action" onClick={() => update({ q:'', status:'', severity:'', range:'', after:'', before:'', star:'' })}>Clear filters</button>
    </Empty> : grid ? <RunCards runs={visible} href={href} starred={starred} toggleStar={toggleStar} /> :
      <RunTable runs={visible} route={route} href={href} starred={starred} toggleStar={toggleStar} />}
    <div className="runs-footer">{footer}
      <span><Activity size={14} />{runs.filter(r => r.status === 'running').length} running</span>
    </div>
  </>
}
