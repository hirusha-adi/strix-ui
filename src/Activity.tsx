import { useMemo } from 'react'
import { ChevronRight, FileJson, ListFilter, ScrollText } from 'lucide-react'
import {
  displayValue, hasFile, parseJSON, record, runHref, titleCase, useText,
  type RecordData, type Route, type Run,
} from './model'
import { Empty, Filter, Loading, Markdown, SearchBox, usePage } from './shared'
import './activity.css'

const sources = [
  ['agents', 'Agents'], ['notes', 'Notes'], ['todos', 'Tasks'],
  ['threat_models', 'Threat models'], ['test_objects', 'Test objects'],
]
const sourcePath = (key: string) => '.state/' + key + '.json'

interface Entry {
  id: string
  title: string
  label: string
  subtitle: string
  body: string
  details: RecordData
}

function toEntries(data: RecordData, type: string): Entry[] {
  const names = record(data.names)
  const state = record(data.statuses)
  const parents = record(data.parent_of)
  const meta = record(data.metadata)
  if (type === 'agents') {
    const ids = new Set([...Object.keys(names), ...Object.keys(state), ...Object.keys(meta)])
    return Array.from(ids, id => {
      const { task, ...details } = record(meta[id])
      const parent = names[String(parents[id])]
      return {
        id, title: String(names[id] || id), label: titleCase(String(state[id] || 'unknown')),
        subtitle: parent ? 'Parent · ' + parent : id, body: String(task || ''),
        details: { ...details, errors: record(data.errors)[id] },
      }
    })
  }
  const records = type === 'todos'
    ? Object.entries(data).flatMap(([agent, group]) => Object.entries(record(group))
      .map(([key, value]) => [key, { ...record(value), agent_id: agent }] as const))
    : Object.entries(data)
  return records.map(([id, value]) => {
    const { title, target, content, description, status, category, kind, agent_name, ...details } = record(value)
    return {
      id, title: String(title || target || id), label: titleCase(String(status || category || kind || type)),
      subtitle: String(agent_name || details.agent_id || details.written_by || ''),
      body: String(content || description || ''), details,
    }
  })
}

function ActivityEntry({ entry }: { entry: Entry }) {
  return <details className="activity-entry">
    <summary>
      <div><strong>{entry.title}</strong><small>{entry.subtitle}</small></div>
      <span>{entry.label}</span><ChevronRight size={16} />
    </summary>
    <div className="activity-content">
      {entry.body && <Markdown>{entry.body}</Markdown>}
      <dl>
        {Object.entries({ id: entry.id, ...entry.details }).map(([key, value]) =>
          value != null && value !== '' && <div key={key}>
            <dt>{titleCase(key)}</dt><dd>{displayValue(value)}</dd>
          </div>)}
      </dl>
    </div>
  </details>
}

export function Activity({ run, route }: { run: Run; route: Route }) {
  const { params, update } = route
  const query = params.get('q') || ''
  const available = sources.filter(([key]) => hasFile(run, sourcePath(key)))
  const [type, label] = available.find(([key]) => key === params.get('type')) ?? available[0] ?? []
  const path = type && sourcePath(type)
  const { text, error } = useText(run, path)
  const entries = useMemo(() => toEntries(record(parseJSON(text)), type), [text, type])
  const needle = query.trim().toLowerCase()
  const matching = needle ? entries.filter(e => JSON.stringify(e).toLowerCase().includes(needle)) : entries
  const { visible, footer } = usePage(route, matching, 'record')
  return <>
    <div className="card activity-overview">
      <div><small>Targets</small><b>{run.targets.join(', ') || run.name}</b></div>
      <div><small>Model requests</small><b>{run.usage.requests.toLocaleString()}</b></div>
      <div><small>Total tokens</small><b>{run.usage.tokens.toLocaleString()}</b></div>
      {run.usage.cost > 0 && <div><small>Cost</small><b>${run.usage.cost.toFixed(2)}</b></div>}
      <div className="inline">
        {hasFile(run, 'run.json') && <a className="action" href={runHref(run.id, 'files', 'run.json')}><FileJson size={16} />Run data</a>}
        {hasFile(run, 'strix.log') && <a className="action" href={runHref(run.id, 'files', 'strix.log')}><ScrollText size={16} />Log</a>}
      </div>
    </div>
    {!path ? <Empty title="No activity files for this run" /> : <>
      <div className="toolbar">
        <SearchBox value={query} placeholder={'Search ' + label.toLowerCase() + '...'} onChange={q => update({ q })} />
        <Filter label={available[0][1]} icon={<ListFilter size={16} />}
          value={type === available[0][0] ? '' : type}
          options={available.slice(1).map(([v, l]) => [v, l])}
          onChange={type => update({ type, q: '' })} />
        <a className="action square" href={runHref(run.id, 'files', path)} title={'View ' + path}
          aria-label={'View ' + path}><FileJson size={17} /></a>
      </div>
      {error ? <Empty title={error} /> : text === null ? <Loading /> : visible.length ?
        <div className="card table-panel" key={type}>
          {visible.map(e => <ActivityEntry key={e.id} entry={e} />)}
        </div> : <Empty title={query ? 'No matches' : 'No records available'} />}
      {text !== null && footer}
    </>}
  </>
}
