import { useMemo } from 'react'
import { Bot, ChevronRight, FileJson, ListFilter } from 'lucide-react'
import {
  displayValue, hasFile, parseJSON, record, runHref, titleCase, useText,
  type RecordData, type Route, type Run,
} from './model'
import { Empty, Filter, Loading, SearchBox, Stamp, usePage } from './shared'
import './coverage.css'

const path = 'coverage.json'
const string = (value: unknown) => typeof value === 'string' ? value : ''

function rows(values: unknown, gaps: boolean) {
  if (!Array.isArray(values)) return []
  return values.map(record).filter(item => Object.keys(item).length).map((item, index) => {
    const outcome = string(gaps ? item.kind : item.outcome) || 'unknown'
    const label = string(item.outcome_label) || titleCase(outcome)
    const time = string(item.updated_at) || string(item.recorded_at)
    return {
      item, index, outcome, label, agent: string(item.recorded_by),
      time: time.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/, '$1T$2Z'),
      search: [label, ...Object.values(item).map(displayValue)].join(' ').toLowerCase(),
    }
  })
}

function Details({ item }: { item: RecordData }) {
  return <dl className="cov-details">
    {Object.entries(item).map(([key, value]) =>
      <div key={key}><dt>{key}</dt><dd>{displayValue(value)}</dd></div>)}
  </dl>
}

export function Coverage({ run, route }: { run: Run, route: Route }) {
  const { text, error } = useText(run, path)
  const { params, update } = route
  const query = params.get('q') || ''
  const needle = query.toLowerCase().trim()
  const showGaps = params.get('view') === 'gaps'
  const agent = showGaps ? '' : params.get('agent') || ''
  const outcome = params.get('outcome') || ''
  const { data, entries, gaps } = useMemo(() => {
    const data = record(parseJSON(text))
    return { data, entries: rows(data.entries, false), gaps: rows(data.gaps, true) }
  }, [text])
  const items = showGaps ? gaps : entries
  const options = new Map<string, string>()
  const agents = new Set<string>()
  const counts = new Map<string, number>()
  for (const item of items) {
    const count = (counts.get(item.outcome) || 0) + 1
    counts.set(item.outcome, count)
    options.set(item.outcome, item.label + ' (' + count + ')')
    if (item.agent) agents.add(item.agent)
  }
  const matching = items.filter(row => (!outcome || row.outcome === outcome) &&
    (!agent || row.agent === agent) && row.search.includes(needle))
  const { visible, footer } = usePage(route, matching, showGaps ? 'gap' : 'surface')

  if (error) return <Empty title={hasFile(run, path) ? error : 'No coverage file for this run'}>
    <a href={runHref(run.id, 'files')}>Browse run files</a>
  </Empty>
  if (text === null) return <Loading />
  const file = <a className="inline" href={runHref(run.id, 'files', path)}><FileJson size={15} />{path}</a>
  if (!Array.isArray(data.entries) && !Array.isArray(data.gaps))
    return <Empty title="Unable to read coverage data">{file}</Empty>

  const filed = record(data.summary).findings_filed
  const completeness = record(data.completeness)
  const changeView = (view: string) => update({ view, outcome: '', agent: '' })
  return <section className="coverage" aria-label="Coverage">
    <div className="cov-overview">
      <div className="cov-switch">
        <button aria-pressed={!showGaps} onClick={() => changeView('')}>Surfaces <b>{entries.length}</b></button>
        <button aria-pressed={showGaps} onClick={() => changeView('gaps')}>Gaps <b>{gaps.length}</b></button>
      </div>
      {typeof filed === 'number' && <a href={runHref(run.id)}>{filed} {filed === 1 ? 'finding' : 'findings'} filed</a>}
      {completeness.complete === false &&
        <span title={displayValue(completeness.caveats)}>Partial coverage</span>}
      {file}
    </div>
    <div className="toolbar">
      <SearchBox placeholder={showGaps ? 'Search gaps...' : 'Search coverage...'}
        value={query} onChange={q => update({ q })} />
      {!!agents.size && <Filter label="All agents" icon={<Bot size={16} />} value={agent}
        options={[...agents].sort().map(name => [name, name])} onChange={agent => update({ agent })} />}
      <Filter label={showGaps ? 'All gap types' : 'All outcomes'} icon={<ListFilter size={16} />}
        value={outcome} options={[...options]} onChange={outcome => update({ outcome })} />
    </div>
    {!visible.length ? <Empty title={items.length ? 'No matching records' :
      showGaps ? 'No coverage gaps recorded' : 'No surfaces recorded'}>
      {(query || outcome || agent) &&
        <button className="action" onClick={() => update({ q: '', outcome: '', agent: '' })}>Clear filters</button>}
    </Empty> : <div className="card table-panel cov-list" data-gaps={showGaps}>
      <div className="cov-columns">
        <span>Surface / risk area</span><span>{showGaps ? 'Gap type' : 'Outcome'}</span>
        {!showGaps && <span>Last recorded</span>}
      </div>
      {visible.map(({ item, outcome, label, index, time }) =>
        <details key={String(showGaps) + index}>
          <summary className="cov-columns">
            <span className="cov-surface">
              <strong>{displayValue(item.surface || item.risk_area)}</strong>
              {!!item.surface && !!item.risk_area && <small>{displayValue(item.risk_area)}</small>}
            </span>
            <span className="severity-tag" data-outcome={outcome}><i className="dot" />{label}</span>
            {!showGaps && <Stamp time={time} />}
            <ChevronRight size={16} />
          </summary>
          <Details item={item} />
        </details>)}
    </div>}
    {footer}
  </section>
}
