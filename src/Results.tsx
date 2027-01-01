import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Activity as ActivityIcon, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChartNoAxesCombined, ChevronRight, Download, FileText, FolderOpen, GitCompareArrows, Globe, LoaderCircle, PauseCircle, Play, Send, ShieldAlert, Terminal, TriangleAlert,
} from 'lucide-react'
import {
  duration, fileUrl, formatSize, hasFile, runHref, severities, target, titleCase,
  type Route, type Run
} from './model'
import { Empty, Filter, RunLabel, SearchBox, Severity, SortHead, Stamp, Status, usePage } from './shared'
import { Files } from './Files'
import { Logs } from './Logs'
import { Activity } from './Activity'
import { Coverage } from './Coverage'
import { FindingDetail, Report, reportPath } from './Reader'
import { Compare } from './Compare'
import './results.css'

type ListProps = { runs: Run[]; route: Route }

export function Findings({ runs, route, scope }: ListProps & { scope?: Run }) {
  const { params, update } = route
  const query = params.get('q') || ''
  const severity = params.get('severity') || ''
  const cwe = params.get('cwe') || ''
  const confidence = params.get('confidence') || ''
  const fixEffort = params.get('effort') || ''
  const after = params.get('after') || ''
  const before = params.get('before') || ''
  const runId = params.get('run') || ''
  const sort = params.get('sort') || 'date'
  const dir = params.get('order') === 'asc' ? 1 : -1
  const items = runs.flatMap(run => run.findings.map(finding => ({ run, finding })))
  const levels = [...new Set([...severities, ...items.map(item => item.finding.severity)])]
  const cwes = [...new Set(items.map(item => item.finding.cwe).filter(Boolean))].sort()
  const confidenceLevels = [...new Set(items.map(item => item.finding.confidence).filter(Boolean))].sort()
  const efforts = [...new Set(items.map(item => item.finding.fixEffort).filter(Boolean))].sort()
  const matching = items.filter(({ run, finding }) =>
    (!severity || finding.severity === severity) && (!runId || run.id === runId) &&
    (!cwe || finding.cwe === cwe) && (!confidence || finding.confidence === confidence) &&
    (!fixEffort || finding.fixEffort === fixEffort) &&
    (!after || !!finding.timestamp && finding.timestamp.slice(0, 10) >= after) &&
    (!before || !!finding.timestamp && finding.timestamp.slice(0, 10) <= before) &&
    [finding.id, finding.title, finding.endpoint, finding.target, finding.cwe,
      finding.confidence, finding.fixEffort, ...run.targets, run.id]
      .join(' ').toLowerCase().includes(query.toLowerCase().trim())
  ).sort(({ run: runA, finding: a }, { run: runB, finding: b }) => {
    if (sort === 'date') {
      // An undated observation should never appear newer than one with a
      // recorded discovery time, regardless of sort direction.
      if (!!a.timestamp !== !!b.timestamp) return a.timestamp ? -1 : 1
      return dir * ((a.timestamp || '').localeCompare(b.timestamp || '') ||
        (runA.startTime || '').localeCompare(runB.startTime || ''))
    }
    if (sort === 'cvss') return dir * ((a.cvss ?? -1) - (b.cvss ?? -1))
    if (sort === 'title') return dir * a.title.localeCompare(b.title)
    return dir * (levels.indexOf(b.severity) - levels.indexOf(a.severity) || (a.cvss ?? 0) - (b.cvss ?? 0))
  })
  const { visible, footer } = usePage(route, matching, 'finding')
  return <>
    <div className="toolbar findings-toolbar">
      <SearchBox placeholder="Search findings..." value={query} onChange={q => update({ q })} />
      {!scope && <Filter label="All runs" value={runId} icon={<Globe size={16} />}
        options={runs.map(run => [run.id, target(run) + ' · ' + run.id])} onChange={run => update({ run })} />}
      <Filter label="All severities" value={severity} icon={<TriangleAlert size={16} />}
        options={levels.map(s => [s, titleCase(s)])} onChange={severity => update({ severity })} />
      <Filter label="All CWEs" value={cwe} options={cwes.map(value => [value, value])}
        onChange={cwe => update({ cwe })} />
      <Filter label="All confidence levels" value={confidence}
        options={confidenceLevels.map(value => [value, titleCase(value)])}
        onChange={confidence => update({ confidence })} />
      <Filter label="All fix efforts" value={fixEffort}
        options={efforts.map(value => [value, titleCase(value)])}
        onChange={effort => update({ effort })} />
      <label className="finding-date">From <input type="date" className="form-control" aria-label="Findings from date"
        value={after} max={before || undefined} onChange={event => update({ after: event.target.value })} /></label>
      <label className="finding-date">To <input type="date" className="form-control" aria-label="Findings to date"
        value={before} min={after || undefined} onChange={event => update({ before: event.target.value })} /></label>
    </div>
    <div className="findings-mobile-sort" aria-label="Finding sort controls">
      <Filter label="Sort findings" value={sort}
        options={[["severity", "Severity"], ["title", "Title"], ["cvss", "CVSS"], ["date", "Found date"]]}
        onChange={value => update({ sort: value })} />
      <button className="action" type="button" aria-label={`Sort direction: ${dir === 1 ? 'ascending' : 'descending'}`}
        onClick={() => update({ order: dir === 1 ? 'desc' : 'asc' })}>
        {dir === 1 ? <ArrowUp size={16} /> : <ArrowDown size={16} />}{dir === 1 ? 'Ascending' : 'Descending'}
      </button>
    </div>
    {!visible.length ? <Empty title={items.length ? 'No matching findings' : 'No findings recorded'}>
      {items.length > 0 && <button className="action" onClick={() => update({ severity: '', q: '', run: '',
        cwe: '', confidence: '', effort: '', after: '', before: '' })}>Clear filters</button>}
    </Empty> :
      <div className="card table-panel">
        <table className="table data-table findings-table">
          <thead><tr>
            <SortHead name="severity" route={route}>Severity</SortHead>
            <SortHead name="title" route={route}>Finding</SortHead>
            {!scope && <th className="origin-col">Target</th>}
            <SortHead name="cvss" route={route}>CVSS</SortHead>
            <SortHead name="date" defaultKey="date" route={route} className="date-col">Found</SortHead>
            <th className="go-col" />
          </tr></thead>
          <tbody>{visible.map(({ run, finding: f }) => {
            const href = runHref(run.id, 'findings', f.id) + '?' +
              new URLSearchParams({ ...Object.fromEntries(params), from: scope ? 'run' : 'findings' })
            return <tr key={run.id + '/' + f.id} onClick={() => location.hash = href}>
              <td><Severity value={f.severity} /></td>
              <td className="finding-link"><a href={href}>{f.title}</a>
                <small>{f.id}{f.cwe && ` · ${f.cwe}`}{f.confidence && ` · ${titleCase(f.confidence)} confidence`}
                  {f.fixEffort && ` · ${titleCase(f.fixEffort)} fix effort`}
                  {!scope && <span> · {target(run)}</span>}</small></td>
              {!scope && <td className="origin-col"><a href={runHref(run.id)} onClick={e => e.stopPropagation()}>{target(run)}</a></td>}
              <td className="score">{f.cvss?.toFixed(1) ?? '—'}</td>
              <td className="date-col"><Stamp time={f.timestamp} /></td>
              <td className="go-col"><ChevronRight size={17} /></td>
            </tr>
          })}</tbody>
        </table>
      </div>}
    {footer}
  </>
}

export function Reports({ runs, route }: ListProps) {
  const query = route.params.get('q') || ''
  const reports = runs.filter(r => r.hasSummary || hasFile(r, reportPath))
  const filtered = reports.filter(r => [...r.targets, r.name, r.id].join(' ').toLowerCase().includes(query.toLowerCase().trim()))
    .sort((a, b) => (b.endTime || b.startTime || '').localeCompare(a.endTime || a.startTime || '') ||
      a.id.localeCompare(b.id))
  const { visible, footer } = usePage(route, filtered, 'report')
  return <>
    <div className="toolbar">
      <SearchBox placeholder="Search reports..." value={query} onChange={q => route.update({ q })} />
    </div>
    {visible.length ? <div className="card report-list">
      {visible.map(run => {
        const path = hasFile(run, reportPath) ? reportPath : 'run.json'
        const file = run.files.find(f => f.path === path)!
        const href = runHref(run.id, 'report') + '?' +
          new URLSearchParams({ ...Object.fromEntries(route.params), from: 'reports' })
        return <div className="report-entry" key={run.id}>
          <RunLabel run={run} href={href} />
          <span>{run.findings.length} {run.findings.length === 1 ? 'finding' : 'findings'}</span>
          <Stamp time={run.endTime || file.modified} />
          <a href={href} className="action"><FileText size={16} />Read report</a>
          <a href={fileUrl(run.id, path, true)} className="action square" title={'Download ' + path + ' · ' + formatSize(file.size)}
            aria-label={'Download ' + path + ' for ' + target(run)} download><Download size={16} /></a>
        </div>
      })}
    </div> : <Empty title={reports.length ? 'No matching reports' : 'No final reports yet'} />}
    {footer}
  </>
}

interface ScanControlState {
  controllable: boolean
  canInstruct: boolean
  paused: boolean
  status: string
  instructionMode?: 'interactive' | 'headless' | 'unmanaged'
  instructionError?: string | null
}

function ScanControls({ run }: { run: Run }) {
  const [control, setControl] = useState<ScanControlState | null>(null)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState<'instruction' | 'pause' | 'resume' | ''>('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const controlRevision = useRef(0)
  const readControl = useCallback(async () => {
    const revision = ++controlRevision.current
    try {
      const response = await fetch('/api/runs/' + encodeURIComponent(run.id) + '/control', { cache: 'no-store' })
      if (!response.ok) throw new Error('Could not read scan controls.')
      const next = await response.json() as ScanControlState
      if (revision === controlRevision.current) setControl(next)
    } catch { if (revision === controlRevision.current) setControl(null) }
  }, [run.id])
  useEffect(() => {
    if (run.status !== 'running' && run.status !== 'paused') {
      setControl(null)
      return
    }
    void readControl()
    const timer = window.setInterval(() => { if (!document.hidden) void readControl() }, 3000)
    return () => window.clearInterval(timer)
  }, [readControl, run.status])

  async function command(action: 'instruction' | 'pause' | 'resume', event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    const instruction = prompt.trim()
    if (busy || action === 'instruction' && !instruction) return
    setBusy(action)
    setError('')
    setNotice('')
    try {
      const response = await fetch('/api/runs/' + encodeURIComponent(run.id) + '/' +
        (action === 'instruction' ? 'instructions' : action), {
        method: 'POST',
        headers: action === 'instruction' ? { 'Content-Type': 'application/json' } : undefined,
        body: action === 'instruction' ? JSON.stringify({ prompt: instruction }) : undefined,
      })
      const body = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) throw new Error(body.error || `Could not ${action} the scan.`)
      if (action === 'instruction') setPrompt('')
      setNotice(action === 'instruction' ? 'Instruction sent to Strix.' :
        action === 'pause' ? 'Scan paused.' : 'Scan resumed.')
      await readControl()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the scan.')
      await readControl()
    } finally { setBusy('') }
  }

  if (!control?.controllable && !control?.canInstruct)
    return error ? <p className="scan-controls-error" role="alert">{error}</p> : null
  return <section className="card scan-controls" aria-label="Scan controls">
    <div className="scan-controls-heading">
      <div><h2>Control scan</h2><p>{control.canInstruct && control.controllable ?
        'Send a new instruction to this Strix session or pause its work.' :
        control.canInstruct ? 'Send a new instruction to this Strix session.' :
          'Pause or resume this Strix session.'}</p></div>
      {control.controllable && <button type="button" className="action" disabled={!!busy}
        onClick={() => void command(control.paused ? 'resume' : 'pause')}>
        {busy === 'pause' || busy === 'resume' ? <LoaderCircle size={15} className="spin" /> :
          control.paused ? <Play size={15} /> : <PauseCircle size={15} />}
        {control.paused ? 'Resume scan' : 'Pause scan'}
      </button>}
    </div>
    {control.paused && <p className="scan-controls-paused" role="status">This scan is paused. Resume it to continue.</p>}
    {!control.canInstruct && <p className={control.instructionError && !control.paused ?
      'scan-controls-error' : 'scan-controls-hint'} role={control.instructionError && !control.paused ? 'alert' : 'status'}>{
      control.instructionMode === 'headless' ?
        'This headless scan cannot receive new instructions while running.' :
        control.paused ? 'Resume the scan to send a new instruction.' :
          control.instructionError || 'Waiting for the live instruction connection…'
    }</p>}
    {control.canInstruct && <form className="scan-instruction-form" onSubmit={event => void command('instruction', event)}>
      <label htmlFor="scan-instruction">New instruction</label>
      <textarea id="scan-instruction" className="form-control" value={prompt} rows={3}
        onChange={event => setPrompt(event.target.value)} maxLength={4_000}
        placeholder="Tell Strix what to do next…" />
      <button type="submit" className="action" disabled={!prompt.trim() || !!busy}>
        {busy === 'instruction' ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
        {busy === 'instruction' ? 'Sending…' : 'Send instruction'}
      </button>
    </form>}
    {error && <p className="scan-controls-error" role="alert">{error}</p>}
    {notice && <p className="scan-controls-notice" role="status">{notice}</p>}
  </section>
}

export function RunDetail({ run, runs = [run], route, refresh }: {
  run: Run; runs?: Run[]; route: Route; refresh: ReactNode
}) {
  const tab = route.parts[2] || (run.status === 'running' ? 'logs' : 'findings')
  const navRef = useRef<HTMLElement>(null)
  const [navOverflow, setNavOverflow] = useState(false)
  useEffect(() => {
    const nav = navRef.current
    if (!nav) return
    const reveal = () => {
      const overflow = nav.scrollWidth > nav.clientWidth + 1
      setNavOverflow(overflow)
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]')
      if (!overflow || !active) return
      const navBox = nav.getBoundingClientRect()
      const activeBox = active.getBoundingClientRect()
      nav.scrollLeft += activeBox.left - navBox.left - (nav.clientWidth - activeBox.width) / 2
    }
    reveal()
    window.addEventListener('resize', reveal)
    return () => window.removeEventListener('resize', reveal)
  }, [tab])
  const sub = route.parts[3]
  const previous = new URLSearchParams(route.params)
  const from = previous.get('from')
  const returnQuery = previous.get('return') || ''
  previous.delete('from')
  previous.delete('return')
  previous.delete('with')
  const compareRun = route.params.get('compareRun') || run.id
  const compareReturn = route.params.get('compareReturn') || ''
  const [back, label] = from === 'findings' ? ['#/findings','All findings'] :
    from === 'compare' ? [runHref(compareRun, 'compare'), 'Compare scans'] :
    from === 'run' ? [runHref(run.id),'Run findings'] :
    from === 'reports' ? ['#/reports','Reports'] : ['#/runs','Scan runs']
  const runReturn = new URLSearchParams(previous)
  if (from === 'run' && returnQuery) {
    runReturn.set('from', 'runs')
    runReturn.set('return', returnQuery)
  }
  const backSearch = from === 'compare' ? compareReturn :
    from === 'runs' ? returnQuery :
    from === 'run' && returnQuery ? runReturn.toString() :
    from && previous.size ? previous.toString() : ''
  const tabHref = (id: string) => {
    const options = from === 'runs' ? new URLSearchParams({ from: 'runs' }) : new URLSearchParams(route.params)
    if (from === 'runs' && returnQuery) options.set('return', returnQuery)
    if (id === 'compare' && route.params.get('with')) options.set('with', route.params.get('with')!)
    if (id !== 'compare') options.delete('with')
    return runHref(run.id, id) + (options.size ? '?' + options : '')
  }
  const tabs = [
    { id: 'logs', name: 'Logs', icon: Terminal },
    { id: 'findings', name: 'Findings', icon: ShieldAlert, count: run.findings.length },
    { id: 'compare', name: 'Compare', icon: GitCompareArrows },
    { id: 'report', name: 'Report', icon: FileText },
    { id: 'coverage', name: 'Coverage', icon: ChartNoAxesCombined },
    { id: 'activity', name: 'Activity', icon: ActivityIcon },
    { id: 'files', name: 'Files', icon: FolderOpen, count: run.files.length }
  ]
  return <>
    <a href={back + (backSearch ? '?' + backSearch : '')} className="back-link"><ArrowLeft size={15} />{label}</a>
    <div className="detail-heading">
      <h1>{target(run)}</h1><Status value={run.status} />{refresh}
    </div>
    <div className="run-meta">
      <code>{run.id}</code><span>{titleCase(run.mode)} scan</span><Stamp time={run.startTime} /><span>{duration(run)}</span>
    </div>
    <ScanControls run={run} />
    {run.warnings.map((message, i) => <div className="warning-line" key={i}>{message}</div>)}
    <nav className="main-nav run-nav" aria-label="Run sections" ref={navRef}>
      {tabs.map(({ id, name, icon: Icon, count }) => <a key={id} aria-current={tab === id ? 'page' : undefined} href={tabHref(id)}>
        <Icon size={16} />{name}{count !== undefined && <small>{count}</small>}
      </a>)}
    </nav>
    {navOverflow && <p className="run-nav-hint">Swipe to browse sections <ArrowRight size={13} /></p>}
    {tab === 'files' ? <Files run={run} path={sub} /> :
      tab === 'logs' ? <Logs run={run} /> :
      tab === 'report' ? <Report run={run} /> :
      tab === 'coverage' ? <Coverage run={run} route={route} /> :
      tab === 'compare' ? <Compare run={run} runs={runs} route={route} /> :
      tab === 'activity' ? <Activity run={run} route={route} /> :
      sub ? <FindingDetail run={run} id={sub} /> :
      <Findings route={route} runs={[run]} scope={run} />}
  </>
}
