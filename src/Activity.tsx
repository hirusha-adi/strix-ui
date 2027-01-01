import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft, ArrowDown, ArrowUp, Bot, BrainCircuit, ChevronDown, ChevronLeft, ChevronRight,
  CornerDownRight, Database, FileJson, GitBranch, ListFilter, ListTodo, MessageSquareText,
  Network, ScrollText, ShieldAlert, SquareTerminal, StickyNote,
} from 'lucide-react'
import {
  displayValue, hasFile, parseJSON, record, runHref, titleCase, useText,
  type RecordData, type Route, type Run,
} from './model'
import { CopyButton, Empty, Filter, Loading, Markdown, SearchBox, usePage } from './shared'
import './activity.css'

const sources = [
  ['agents', 'Agents'], ['notes', 'Notes'], ['todos', 'Tasks'],
  ['threat_models', 'Threat models'], ['test_objects', 'Test objects'],
]
const sourcePath = (key: string) => '.state/' + key + '.json'
const database = '.state/agents.db'

interface Entry {
  id: string
  sortTime: number | null
  parentId?: string
  title: string
  label: string
  subtitle: string
  body: string
  details: RecordData
}

function recordedTime(value: RecordData): number | null {
  for (const key of ['updated_at', 'completed_at', 'written_at', 'recorded_at', 'created_at', 'timestamp']) {
    const time = value[key]
    if (typeof time !== 'string') continue
    const parsed = Date.parse(time)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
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
        id, sortTime: recordedTime(record(meta[id])),
        title: String(names[id] || id), label: titleCase(String(state[id] || 'unknown')),
        parentId: typeof parents[id] === 'string' ? parents[id] : undefined,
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
      id, sortTime: recordedTime(record(value)),
      title: String(title || target || id), label: titleCase(String(status || category || kind || type)),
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

type EventRow = {
  id: number
  agentId: string
  time: string
  type: string
  role: string
  name: string
  text: string
  length: number
  matchIndex: number
  matchStart: number
  truncated: boolean
}
type Timeline = { events: EventRow[]; total: number; size: number }

const eventTypes: [string, string][] = [
  ['message', 'Messages'], ['function_call', 'Tool calls'],
  ['function_call_output', 'Tool results'], ['reasoning', 'Reasoning'],
]
const pageSize = 15

function useEvents(run: Run, params: URLSearchParams | null): { data?: Timeline; error?: string } {
  const url = params ? '/api/runs/' + encodeURIComponent(run.id) + '/agents?' + params : ''
  const modified = run.files.find(file => file.path === database)?.modified
  const [result, setResult] = useState<{ url: string; data?: Timeline; error?: string }>()
  const delay = params?.get('q') ? 250 : 0
  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(url, { signal: controller.signal })
        const body = await res.json()
        if (!res.ok) throw new Error(body.error || 'Timeline unavailable')
        if (!controller.signal.aborted) setResult({ url, data: body })
      } catch (err) {
        if (!controller.signal.aborted) setResult({ url, error: (err as Error).message })
      }
    }, delay)
    return () => { clearTimeout(timer); controller.abort() }
  }, [url, delay, modified])
  return result?.url === url ? result : {}
}

function AgentList({ entries, selected, select }: {
  entries: Entry[]; selected: string; select: (id: string) => void
}) {
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState(false)
  const rows = useMemo(() => {
    const children = new Map<string, Entry[]>()
    const ids = new Set(entries.map(e => e.id))
    for (const entry of entries) {
      const key = entry.parentId && ids.has(entry.parentId) ? entry.parentId : ''
      if (!children.has(key)) children.set(key, [])
      children.get(key)!.push(entry)
    }
    // A partial snapshot may contain an orphan or even a parent cycle.
    const result: { entry: Entry; depth: number }[] = []
    const roots = [...(children.get('') || []), ...entries]
    for (const root of roots) {
      const stack = [{ entry: root, depth: 0 }]
      while (stack.length) {
        const { entry, depth } = stack.pop()!
        if (!ids.delete(entry.id)) continue
        result.push({ entry, depth })
        const branch = children.get(entry.id) || []
        for (let i = branch.length - 1; i >= 0; i--) stack.push({ entry: branch[i], depth: depth + 1 })
      }
    }
    return result
  }, [entries])
  const needle = search.trim().toLowerCase()
  const visible = needle ? rows.filter(({ entry }) => JSON.stringify(entry).toLowerCase().includes(needle)) : rows
  const selectedName = entries.find(entry => entry.id === selected)?.title
  const choose = (id: string) => { select(id); setExpanded(false) }
  return <nav className="card agent-list" aria-label="Agents">
    <button className="agent-list-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Bot size={16} /><span>{selectedName || 'All agents'}</span><ChevronDown size={16} />
    </button>
    <div className="agent-list-content" data-expanded={expanded}>
      {!!entries.length && <input type="search" className="form-control" placeholder="Filter agents..."
        aria-label="Filter agents" value={search} onChange={e => setSearch(e.target.value)} />}
      <button aria-pressed={!selected} onClick={() => choose('')}>
        <Network size={16} />All agents {entries.length > 0 && <small>{entries.length}</small>}
      </button>
      {visible.map(({ entry: e, depth }) =>
        <button key={e.id} title={e.title} aria-pressed={selected === e.id} onClick={() => choose(e.id)}
          style={{ paddingLeft: 11 + Math.min(3, depth) * 12 }}>
          {depth ? <GitBranch size={14} /> : <Bot size={16} />}
          <span><strong>{e.title}</strong>
            <small data-status={e.label.toLowerCase()}><i className="dot" />{e.label}</small>
          </span>
        </button>)}
      {!visible.length && search && <small>No matching agents.</small>}
    </div>
  </nav>
}

function AgentLinks({ run, agent }: { run: Run; agent: string }) {
  const notes = useText(run, sourcePath('notes')).text
  const tasks = useText(run, sourcePath('todos')).text
  const noteCount = useMemo(() => Object.values(record(parseJSON(notes))).filter(
    item => record(item).agent_id === agent).length, [notes, agent])
  const taskCount = useMemo(() => Object.keys(record(record(parseJSON(tasks))[agent])).length, [tasks, agent])
  const findings = run.findings.filter(f => f.agentId === agent)
  if (!noteCount && !taskCount && !findings.length) return null
  const href = (type: string) => runHref(run.id, 'activity') + '?' + new URLSearchParams({ type, agent })
  return <div className="agent-links inline">
    {noteCount > 0 && <a href={href('notes')}><StickyNote size={14} />{noteCount} {noteCount === 1 ? 'note' : 'notes'}</a>}
    {taskCount > 0 && <a href={href('todos')}><ListTodo size={14} />{taskCount} {taskCount === 1 ? 'task' : 'tasks'}</a>}
    {findings.map(f => <a key={f.id} href={runHref(run.id, 'findings', f.id)} title={f.title}>
      <ShieldAlert size={14} />{f.id}
    </a>)}
  </div>
}

function TimeLabel({ value }: { value: string }) {
  const date = new Date(value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'))
  if (!Number.isFinite(date.valueOf())) return <time>{value}</time>
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>
    {date.toLocaleTimeString('en-GB')}
  </time>
}

function revealMatch(mark: HTMLElement | null) {
  const pre = mark?.parentElement
  if (mark && pre) pre.scrollTop = mark.offsetTop - pre.clientHeight / 2
}

function EventBody({ run, row, query }: { run: Run; row: EventRow; query: string }) {
  const [start, setStart] = useState(row.matchStart)
  const { data, error } = useEvents(run, row.truncated
    ? new URLSearchParams({ event: String(row.id), start: String(start) }) : null)
  if (error) return <div className="agent-notice">{error}</div>
  if (row.truncated && !data) return <Loading />
  const part = data ? data.events[0] : row
  if (!part) return <div className="agent-notice">Message unavailable.</div>
  const size = data?.size || part.length
  const match = row.matchIndex - start
  const chars = match >= 0 && match < size ? Array.from(part.text) : []
  const end = match + Array.from(query.trim()).length
  return <div className="agent-body">
    <div className="inline">
      <span>#{row.id}</span>
      <a href={runHref(run.id, 'activity') + '?' + new URLSearchParams({ agent: row.agentId })}>{row.agentId}</a>
      {part.length > size && <div className="inline">
        <button aria-label="Previous part" className="action square" disabled={start === 0}
          onClick={() => setStart(start - size)}><ChevronLeft size={16} /></button>
        <span>Part {start / size + 1} / {Math.ceil(part.length / size)}</span>
        <button aria-label="Next part" className="action square" disabled={!part.truncated}
          onClick={() => setStart(start + size)}><ChevronRight size={16} /></button>
      </div>}
      <CopyButton text={part.text} label={part.length > size ? 'Copy part' : 'Copy message'} iconOnly />
    </div>
    <pre>{chars.length ? <>{chars.slice(0, match).join('')}<mark ref={revealMatch}>{chars.slice(match, end).join('')}</mark>
      {chars.slice(end).join('')}</> : part.text}</pre>
  </div>
}

function EventItem({ run, row, agent, query }: { run: Run; row: EventRow; agent?: string; query: string }) {
  const [open, setOpen] = useState(false)
  const kind = row.type === 'function_call' ? 'Tool call' : row.type === 'function_call_output'
    ? 'Tool result' : titleCase(row.role || row.type)
  const Icon = row.type === 'function_call' ? SquareTerminal : row.type === 'function_call_output'
    ? CornerDownRight : row.type === 'reasoning' ? BrainCircuit : MessageSquareText
  const preview = row.text.trim()
  return <details className="agent-event" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <span className="agent-event-avatar" aria-hidden="true"><Icon size={16} /></span>
      <span className="agent-message">
        <span className="agent-meta">
          <span className="agent-kind"><b>{kind}</b>{row.name && <code>{row.name}</code>}{agent && <span>{agent}</span>}</span>
          <TimeLabel value={row.time} />
        </span>
        <span className="agent-snippet">{preview ? preview.slice(0, 600) + (preview.length > 600 ? '…' : '') : 'No content recorded.'}</span>
      </span>
      <ChevronDown className="agent-event-chevron" size={16} aria-hidden="true" />
    </summary>
    {open && <EventBody run={run} row={row} query={query} />}
  </details>
}

function AgentTimeline({ run, route, entries }: { run: Run; route: Route; entries: Entry[] }) {
  const { params, update } = route
  const agent = params.get('agent') || ''
  const type = params.get('kind') || ''
  const order = params.get('order') === 'asc' ? 'asc' : 'desc'
  const page = Math.max(1, Math.trunc(Number(params.get('page')) || 1))
  const agents = useMemo(() => new Map(entries.map(e => [e.id, e])), [entries])
  const selected = agents.get(agent)
  const { data, error } = useEvents(run, new URLSearchParams({
    agent, type, q: params.get('q') || '', order, limit: String(pageSize), offset: String((page - 1) * pageSize),
  }))
  const pages = Math.ceil((data?.total || 0) / pageSize)
  function jump(page: number) {
    update({ page: String(page) })
    document.querySelector('.agent-controls')?.scrollIntoView({ block: 'start' })
  }
  return <div className="agent-workspace">
    <AgentList entries={entries} selected={agent} select={agent => update({ agent })} />
    <section aria-label="Agent timeline">
      {agent && <div className="card agent-detail">
        {selected ? <ActivityEntry entry={selected} /> : <strong className="agent-notice">{agent}</strong>}
        <AgentLinks run={run} agent={agent} />
      </div>}
      <div className="agent-controls inline">
        <strong>Timeline {data && <small>{data.total.toLocaleString()} {data.total === 1 ? 'event' : 'events'}</small>}</strong>
        <Filter label="All events" options={eventTypes} value={type} onChange={kind => update({ kind })} />
        <button className="action" onClick={() => update({ order: order === 'desc' ? 'asc' : 'desc' })}>
          {order === 'desc' ? <><ArrowDown size={15} />Newest first</> : <><ArrowUp size={15} />Oldest first</>}
        </button>
      </div>
      {error ? <Empty title={error}><a href={runHref(run.id, 'files', database)}>Open database</a></Empty> :
        !data ? <Loading /> : !data.events.length ? <Empty title="No matching events">
          <button className="action" onClick={() => update({ q: '', kind: '', page: '' })}>Clear filters</button>
        </Empty> : <div className="agent-feed">
          {data.events.map(row => <EventItem run={run} row={row} key={row.id} query={params.get('q') || ''}
            agent={agent ? undefined : agents.get(row.agentId)?.title || row.agentId} />)}
        </div>}
      {data && pages > 1 && <div className="list-footer">
        <label>Page <input aria-label="Timeline page" key={page} type="number" min={1} max={pages} defaultValue={page}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
          onBlur={e => {
            const field = e.currentTarget
            if (field.value && field.validity.valid && field.valueAsNumber !== page) jump(field.valueAsNumber)
            else field.value = String(page)
          }} /> of {pages}</label>
        <div className="inline">
          <button className="action square" aria-label="Previous page" disabled={page <= 1}
            onClick={() => jump(page - 1)}><ChevronLeft size={16} /></button>
          <button className="action square" aria-label="Next page" disabled={page >= pages}
            onClick={() => jump(page + 1)}><ChevronRight size={16} /></button>
        </div>
      </div>}
    </section>
  </div>
}

export function Activity({ run, route }: { run: Run; route: Route }) {
  const { params, update } = route
  const query = params.get('q') || ''
  const hasDatabase = hasFile(run, database)
  const available = sources.filter(([key]) => hasFile(run, sourcePath(key)) || (key === 'agents' && hasDatabase))
  const [type, label] = available.find(([key]) => key === params.get('type')) ?? available[0] ?? []
  const timeline = type === 'agents' && hasDatabase
  const agent = timeline ? '' : params.get('agent') || ''
  const path = timeline && !hasFile(run, sourcePath(type)) ? database : type && sourcePath(type)
  const { text, error } = useText(run, path === database ? undefined : path)
  const entries = useMemo(() => toEntries(record(parseJSON(text)), type)
    .sort((a, b) => (b.sortTime ?? -Infinity) - (a.sortTime ?? -Infinity)), [text, type])
  const needle = query.trim().toLowerCase()
  const matching = timeline ? [] : entries.filter(e => (!agent || e.details.agent_id === agent) &&
    (!needle || JSON.stringify(e).toLowerCase().includes(needle)))
  const { visible, footer } = usePage(route, matching, 'record', pageSize)
  return <>
    <div className="card activity-overview">
      <div><small>Targets</small><b>{run.targets.join(', ') || run.name}</b></div>
      <div><small>Model requests</small><b>{run.usage.requests.toLocaleString()}</b></div>
      <div><small>Total tokens</small><b>{run.usage.tokens.toLocaleString()}</b></div>
      {run.usage.cost > 0 && <div><small>Cost</small><b>${run.usage.cost.toFixed(2)}</b></div>}
      <div className="inline">
        {hasFile(run, 'run.json') && <a className="action" href={runHref(run.id, 'files', 'run.json')}><FileJson size={16} />Run data</a>}
        {hasFile(run, 'strix.log') && <a className="action" href={runHref(run.id, 'logs')}><ScrollText size={16} />Log</a>}
      </div>
    </div>
    {!path ? <Empty title="No activity files for this run" /> : <>
      <div className="toolbar">
        <SearchBox value={query} placeholder={timeline ? 'Search timeline...' : 'Search ' + label.toLowerCase() + '...'}
          onChange={q => update({ q })} />
        <Filter label={available[0][1]} icon={<ListFilter size={16} />}
          value={type === available[0][0] ? '' : type}
          options={available.slice(1).map(([v, l]) => [v, l])}
          onChange={type => update({ type, q: '', agent: '', kind: '', order: '' })} />
        {timeline && path !== database && <a className="action square" href={runHref(run.id, 'files', database)}
          title="View agent database" aria-label="View agent database"><Database size={17} /></a>}
        <a className="action square" href={runHref(run.id, 'files', path)} title={'View ' + path}
          aria-label={'View ' + path}><FileJson size={17} /></a>
      </div>
      {agent && <div className="inline agent-back">
        <a className="inline" href={runHref(run.id, 'activity') + '?' + new URLSearchParams({ agent })}>
          <ArrowLeft size={14} />Agent timeline
        </a>
        <code>{agent}</code>
        <button onClick={() => update({ agent: '' })}>Show all {label.toLowerCase()}</button>
      </div>}
      {timeline ? <AgentTimeline run={run} route={route} entries={entries} /> :
        error ? <Empty title={error} /> : text === null ? <Loading /> : visible.length ?
        <div className="card table-panel" key={type}>
          {visible.map(e => <ActivityEntry key={e.id} entry={e} />)}
        </div> : <Empty title={query ? 'No matches' : 'No records available'} />}
      {!timeline && text !== null && footer}
    </>}
  </>
}
