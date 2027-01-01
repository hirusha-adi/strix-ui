import { useMemo } from 'react'
import { ArrowRight, CircleHelp, GitCompareArrows } from 'lucide-react'
import { runHref, target, type Finding, type Route, type Run } from './model'
import { Empty, Severity, Stamp } from './shared'
import './compare.css'

type FindingRef = { run: Run; finding: Finding }
type Pair = { before: FindingRef; after: FindingRef; changes: string[] }
type Comparison = {
  added: FindingRef[]
  removed: FindingRef[]
  changed: Pair[]
  unchanged: number
  uncertain: FindingRef[]
}

function targetKey(value: string) {
  const trimmed = value.trim().replace(/\/+$/, '')
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}${url.search}`
    } catch { /* Use the original target below. */ }
  }
  return trimmed
}

function targetSet(run: Run) {
  return [...new Set(run.targets.map(targetKey).filter(Boolean))].sort().join('\u0000')
}

function findingKey(finding: Finding, run: Run) {
  const scope = targetKey(finding.target || run.targets[0] || '')
  if (!scope) return ''
  if (finding.fingerprint) return `${scope}\u0000fingerprint\u0000${finding.fingerprint}`
  // Ordinal IDs such as vuln-0001 are reused in every scan. A title alone is
  // also too weak to establish that two observations are the same issue.
  if (!finding.cwe || !finding.endpoint || !finding.method) return ''
  return [scope, finding.cwe.toUpperCase(), finding.method.toUpperCase(),
    finding.endpoint.trim().replace(/\s+/g, ' '), finding.findingClass].join('\u0000')
}

function changes(before: Finding, after: Finding) {
  const fields: [string, string | number | null, string | number | null][] = [
    ['Title', before.title, after.title],
    ['Severity', before.severity, after.severity],
    ['CVSS', before.cvss, after.cvss],
    ['CWE', before.cwe, after.cwe],
    ['Endpoint', before.endpoint, after.endpoint],
    ['Method', before.method, after.method],
    ['Class', before.findingClass, after.findingClass],
    ['Target', before.target, after.target],
    ['Confidence', before.confidence, after.confidence],
    ['Fix effort', before.fixEffort, after.fixEffort],
  ]
  return fields.filter(([, a, b]) => a !== b).map(([label]) => label)
}

export function compareRuns(before: Run, after: Run): Comparison {
  const oldByKey = new Map<string, FindingRef[]>()
  const newByKey = new Map<string, FindingRef[]>()
  const uncertain: FindingRef[] = []
  for (const [run, map] of [[before, oldByKey], [after, newByKey]] as const) {
    for (const finding of run.findings) {
      const ref = { run, finding }
      const key = findingKey(finding, run)
      if (!key) uncertain.push(ref)
      else map.set(key, [...map.get(key) ?? [], ref])
    }
  }
  const added: FindingRef[] = []
  const removed: FindingRef[] = []
  const changed: Pair[] = []
  let unchanged = 0
  for (const key of new Set([...oldByKey.keys(), ...newByKey.keys()])) {
    const old = oldByKey.get(key) ?? []
    const current = newByKey.get(key) ?? []
    if (old.length > 1 || current.length > 1) {
      uncertain.push(...old, ...current)
    } else if (old.length && current.length) {
      const fields = changes(old[0].finding, current[0].finding)
      if (fields.length) changed.push({ before: old[0], after: current[0], changes: fields })
      else unchanged++
    } else if (current.length) added.push(current[0])
    else if (old.length) removed.push(old[0])
  }
  return { added, removed, changed, unchanged, uncertain }
}

function delta(current: number | null, before: number | null) {
  if (current === null || before === null) return '—'
  const difference = current - before
  return `${difference > 0 ? '+' : ''}${difference.toLocaleString()}`
}

function money(value: number) {
  return '$' + value.toFixed(2)
}

function FindingRow({ item, href, note }: { item: FindingRef; href: string; note?: string }) {
  const { run, finding } = item
  return <div className="compare-finding">
    <Severity value={finding.severity} />
    <div><a href={href}>{finding.title}</a>
      <small>{finding.cwe || 'No CWE'} · {finding.endpoint || 'No endpoint'} · {run.id}</small>
      {note && <small>{note}</small>}
    </div>
  </div>
}

export function Compare({ run, runs, route }: { run: Run; runs: Run[]; route: Route }) {
  const signature = targetSet(run)
  const candidates = runs.filter(other => other.id !== run.id && signature &&
    run.startTime && other.startTime && other.startTime < run.startTime && targetSet(other) === signature)
    .sort((a, b) => (b.startTime || '').localeCompare(a.startTime || ''))
  const requested = route.params.get('with')
  const baseline = candidates.find(other => other.id === requested) ?? candidates[0]
  const result = useMemo(() => baseline ? compareRuns(baseline, run) : null, [baseline, run])
  const complete = baseline?.status === 'completed' && run.status === 'completed' &&
    baseline.coverage.complete === true && run.coverage.complete === true
  const findingHref = (item: FindingRef) => {
    const options = new URLSearchParams({ from: 'run' })
    if (route.params.get('from') === 'runs' && route.params.get('return'))
      options.set('return', route.params.get('return')!)
    return runHref(item.run.id, 'findings', item.finding.id) + '?' + options
  }

  if (!baseline || !result) return <Empty title="No comparable scan yet">
    A comparison needs an earlier dated run with the same complete target set.
  </Empty>

  return <section className="compare-page" aria-label="Compare scans">
    <div className="card compare-selector">
      <div><h2><GitCompareArrows size={18} />Compare scan results</h2>
        <p>Current scan: <strong>{target(run)}</strong> · <Stamp time={run.startTime} /></p></div>
      <label>Earlier scan
        <select className="form-control form-control-caret" value={baseline.id}
          onChange={event => route.update({ with: event.target.value })}>
          {candidates.map(other => <option key={other.id} value={other.id}>
            {other.startTime ? new Date(other.startTime).toLocaleString() : other.id} · {other.id}
          </option>)}
        </select>
      </label>
    </div>
    <div className="compare-summary">
      <div className="card"><small>Newly observed</small><strong>{result.added.length}</strong></div>
      <div className="card"><small>{complete ? 'Resolved' : 'Not observed'}</small><strong>{result.removed.length}</strong></div>
      <div className="card"><small>Changed</small><strong>{result.changed.length}</strong></div>
      <div className="card"><small>Uncertain identity</small><strong>{result.uncertain.length}</strong></div>
    </div>
    <div className="card compare-deltas">
      <div><small>Surfaces reviewed</small><strong>{delta(run.coverage.surfacesReviewed, baseline.coverage.surfacesReviewed)}</strong>
        <span>{baseline.coverage.surfacesReviewed ?? '—'} <ArrowRight size={13} /> {run.coverage.surfacesReviewed ?? '—'}</span></div>
      <div><small>Coverage gaps</small><strong>{delta(run.coverage.gaps, baseline.coverage.gaps)}</strong>
        <span>{baseline.coverage.gaps ?? '—'} <ArrowRight size={13} /> {run.coverage.gaps ?? '—'}</span></div>
      <div><small>Scan cost</small><strong>{money(run.usage.cost - baseline.usage.cost).replace('$-', '-$')}</strong>
        <span>{money(baseline.usage.cost)} <ArrowRight size={13} /> {money(run.usage.cost)}</span></div>
    </div>
    <p className="compare-caution"><CircleHelp size={16} />
      {complete ? 'Resolved means a matched finding was not reported by the current scan. Verify the fix before closing it.' :
        'One or both scans lack confirmed complete coverage. Missing findings are shown as not observed, not resolved.'}
      {' '}Findings without a stable fingerprint or CWE, method, and endpoint are grouped as uncertain.
    </p>
    {!!result.changed.length && <div className="compare-group"><h3>Changed <span>{result.changed.length}</span></h3>
      <div className="card compare-list">{result.changed.map(({ before, after, changes }) =>
        <div key={after.finding.id} className="compare-change">
          <FindingRow item={after} href={findingHref(after)} note={`Changed: ${changes.join(', ')}`} />
          <small>Before: <a href={findingHref(before)}>{before.finding.title}</a>
            {' '}· {before.finding.severity}{before.finding.cvss != null && ` · CVSS ${before.finding.cvss}`}</small>
        </div>)}</div></div>}
    {!!result.added.length && <div className="compare-group"><h3>Newly observed <span>{result.added.length}</span></h3>
      <div className="card compare-list">{result.added.map(item =>
        <FindingRow key={item.finding.id} item={item} href={findingHref(item)} />)}</div></div>}
    {!!result.removed.length && <div className="compare-group"><h3>{complete ? 'Resolved' : 'Not observed'} <span>{result.removed.length}</span></h3>
      <div className="card compare-list">{result.removed.map(item =>
        <FindingRow key={item.finding.id} item={item} href={findingHref(item)} />)}</div></div>}
    {!!result.uncertain.length && <div className="compare-group"><h3>Uncertain identity <span>{result.uncertain.length}</span></h3>
      <p>These findings have too little identity information or share an identity with another finding. Review them manually.</p>
      <div className="card compare-list">{result.uncertain.map((item, index) =>
        <FindingRow key={item.run.id + '/' + item.finding.id + '/' + index} item={item} href={findingHref(item)} />)}</div></div>}
    {!result.added.length && !result.removed.length && !result.changed.length && !result.uncertain.length &&
      <div className="card compare-empty">No finding differences. {result.unchanged} matched findings are unchanged.</div>}
  </section>
}
