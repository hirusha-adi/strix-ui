import {
  Activity, AlertTriangle, ArrowUpRight, ChevronRight, CircleDashed, Layers, LayoutGrid,
  List, ScanLine, ShieldAlert,
} from 'lucide-react'
import {
  distribution, duration, elapsed, openRunHref, severities, target, titleCase,
  type Finding, type Route, type Run,
} from './model'
import { Empty, Filter, RunLabel, SearchBox, SeverityBar, SortHead, Stamp, Status, usePage } from './shared'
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

function RunTable({ runs, route }: { runs: Run[]; route: Route }) {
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
      <tbody>{runs.map(run => <tr key={run.id} onClick={() => location.hash = openRunHref(run)}>
        <td><RunLabel run={run} href={openRunHref(run)} /></td>
        <td><Status value={run.status} /></td>
        <td className="mode-col"><Mode run={run} /></td>
        <td><FindingCount findings={run.findings} /></td>
        <td className="date-col"><Stamp time={run.startTime} /></td>
        <td className="duration-col">{duration(run)}</td>
        <td className="go-col"><ChevronRight size={18} /></td>
      </tr>)}</tbody>
    </table>
  </div>
}

function RunCards({ runs }: { runs: Run[] }) {
  return <div className="run-grid">{runs.map(run =>
    <div key={run.id} className="card run-tile" onClick={() => location.hash = openRunHref(run)}>
      <div className="tile-heading"><RunLabel run={run} href={openRunHref(run)} /><ChevronRight size={18} /></div>
      <div className="tile-row"><Status value={run.status} /><Mode run={run} /></div>
      <div className="tile-row"><span>Findings</span><FindingCount findings={run.findings} /></div>
      <div className="tile-row"><Stamp time={run.startTime} /><span>{duration(run)}</span></div>
    </div>
  )}</div>
}

export function Runs({ runs, route }: { runs: Run[]; route: Route }) {
  const { params, update } = route
  const query = params.get('q') || ''
  const status = params.get('status') || ''
  const severity = params.get('severity') || ''
  const grid = params.get('view') === 'grid'
  const sort = params.get('sort')
  const dir = params.get('order') === 'asc' ? 1 : -1
  const filtered = runs.filter(run =>
    (!status || run.status === status) &&
    (!severity || run.findings.some(f => f.severity === severity)) &&
    [run.id, run.name, run.mode, ...run.targets].join(' ').toLowerCase().includes(query.toLowerCase().trim())
  ).sort((a, b) => {
    if (sort === 'findings') return dir * (a.findings.length - b.findings.length)
    if (sort === 'duration') return dir * ((elapsed(a) || 0) - (elapsed(b) || 0))
    if (sort === 'target') return dir * target(a).localeCompare(target(b))
    return dir * (a.startTime || '').localeCompare(b.startTime || '')
  })
  const { visible, footer } = usePage(route, filtered, 'run', grid ? 18 : 20)
  if (!runs.length) return <Empty title="No runs yet">Scan folders will appear here as Strix creates them.</Empty>
  return <>
    <Overview runs={runs} route={route} />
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
    {visible.length === 0 ? <Empty title="No matching runs">
      <button className="action" onClick={() => update({ q:'', status:'', severity:'' })}>Clear filters</button>
    </Empty> : grid ? <RunCards runs={visible} /> : <RunTable runs={visible} route={route} />}
    <div className="runs-footer">{footer}
      <span><Activity size={14} />{runs.filter(r => r.status === 'running').length} running</span>
    </div>
  </>
}
