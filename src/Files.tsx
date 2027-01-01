import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import {
  ChevronDown, ChevronRight, ChevronLeft, ChevronsLeft, ChevronsRight,
  Database, Download, FileJson, FileText, Files as FilesIcon, Folder,
  FolderOpen, Search, SquareTerminal, Table2, X,
} from 'lucide-react'
import Papa from 'papaparse'
import { fileUrl, formatSize, parseJSON, record, runHref, useText, type Run } from './model'
import { CopyButton, Markdown } from './shared'
import './files.css'

type RunFile = Run['files'][number]

function fileKind(path: string) {
  const ext = path.split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'md': case 'markdown': return 'Markdown'
    case 'json': case 'sarif': return 'JSON'
    case 'csv': return 'Table'
    case 'db': return 'Database'
    default: return 'Text'
  }
}

function FileIcon({ path }: { path: string }) {
  const Icon = {
    Markdown: FileText, JSON: FileJson, Table: Table2, Database,
    Text: path.endsWith('.log') ? SquareTerminal : FileText,
  }[fileKind(path)]
  return <Icon size={16} aria-hidden />
}

function SearchField({ label, value, onChange }: {
  label: string, value: string, onChange: (value: string) => void
}) {
  return <label className="fx-search">
    <Search aria-hidden size={15} />
    <input type="search" placeholder={label} aria-label={label} value={value}
      onChange={event => onChange(event.target.value)} />
  </label>
}

interface TreeProps {
  files: RunFile[]
  id: string
  selected: string
  onSelect: () => void
  filtering: boolean
  prefix?: string
}

function FileTree(props: TreeProps) {
  const { files, selected, id, prefix = '', onSelect } = props
  const folders = new Map<string, RunFile[]>()
  const leaves: RunFile[] = []
  for (const file of files) {
    const slash = file.path.indexOf('/', prefix.length)
    if (slash < 0) leaves.push(file)
    else {
      const folder = file.path.slice(0, slash + 1)
      if (!folders.has(folder)) folders.set(folder, [])
      folders.get(folder)!.push(file)
    }
  }
  return <>
    {Array.from(folders, ([folder, children]) =>
      <details key={folder} open={props.filtering || selected.startsWith(folder)}>
        <summary className="fx-entry">
          <ChevronRight size={14} className="fx-arrow" />
          <Folder size={16} className="fx-closed" />
          <FolderOpen size={16} className="fx-open" />
          <span>{folder.slice(prefix.length, -1)}</span><small>{children.length}</small>
        </summary>
        <div className="fx-children"><FileTree {...props} files={children} prefix={folder} /></div>
      </details>)}
    {leaves.map(file =>
      <a className="fx-entry" key={file.path} title={file.path} onClick={onSelect}
        aria-current={selected === file.path ? 'page' : undefined}
        href={runHref(id, 'files', file.path)}>
        <FileIcon path={file.path} />
        <span>{file.path.slice(prefix.length)}</span><small>{formatSize(file.size)}</small>
      </a>)}
  </>
}

interface PagerProps {
  total: number
  page: number
  limit: number
  change: (page: number) => void
}

function Pager({ total, page, limit, change }: PagerProps) {
  const last = Math.max(1, Math.ceil(total / limit))
  if (last === 1) return null
  return <div className="fx-pager">
    <button type="button" title="First page" disabled={page === 1}
      onClick={() => change(1)}><ChevronsLeft size={16} /></button>
    <button type="button" title="Previous page" disabled={page === 1}
      onClick={() => change(page - 1)}><ChevronLeft size={16} /></button>
    <input type="number" key={page} aria-label="Page" min={1} max={last} defaultValue={page}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
      onBlur={e => {
        const input = e.currentTarget
        if (input.value && input.validity.valid) change(input.valueAsNumber)
        else input.value = String(page)
      }} />
    <span>/ {last}</span>
    <button type="button" title="Next page" disabled={page >= last}
      onClick={() => change(page + 1)}><ChevronRight size={16} /></button>
    <button type="button" title="Last page" disabled={page >= last}
      onClick={() => change(last)}><ChevronsRight size={16} /></button>
  </div>
}

function Highlight({ text, query, json }: { text: string, query: string, json?: boolean }) {
  if (json && !query) {
    const key = text.match(/^\s*"(?:[^"\\]|\\.)*"(?=: )/)?.[0]
    if (key) return <><span className="fx-key">{key}</span>{text.slice(key.length)}</>
  }
  const match = query ? text.toLowerCase().indexOf(query) : -1
  if (match < 0) return text
  const end = match + query.length
  return <>{text.slice(0, match)}<mark>{text.slice(match, end)}</mark>{text.slice(end)}</>
}

// Keep the DOM small even when a log contains tens of thousands of lines.
function DataView({ text, table, json }: { text: string, table: boolean, json: boolean }) {
  const [search, setSearch] = useState('')
  const query = useDeferredValue(search.toLowerCase())
  const [page, setPage] = useState(1)
  const { header, rows, warning } = useMemo(() => {
    if (table) {
      const parsed = Papa.parse<string[]>(text, { skipEmptyLines: true })
      const [header, ...rows] = parsed.data
      return { header, rows, warning: parsed.errors[0]?.message }
    }
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === '') lines.pop()
    return { header: undefined, rows: lines.map(line => [line]), warning: '' }
  }, [text, table])
  const matches = useMemo(() => rows.map((_, i) => i).filter(i =>
    !query || rows[i].some(value => value.toLowerCase().includes(query))), [rows, query])
  const limit = table ? 100 : 300
  const current = Math.min(page, Math.ceil(matches.length / limit) || 1)
  const indices = matches.slice((current - 1) * limit, current * limit)
  return <>
    <div className="fx-controls">
      <SearchField label={table ? 'Filter rows' : 'Filter lines'} value={search}
        onChange={value => { setSearch(value); setPage(1) }} />
      <span>{matches.length.toLocaleString()} {table ? 'rows' : 'lines'}</span>
      <Pager page={current} total={matches.length} limit={limit} change={setPage} />
    </div>
    {warning && <div className="fx-notice">{warning}. See Raw for the original file.</div>}
    <div key={JSON.stringify([current, query])} className="fx-scroll" tabIndex={0}>
      {!indices.length && !header ? <div className="fx-notice">No matching lines.</div> :
        table ? <table className="fx-table">
          <thead><tr>{header?.map((column, i) => <th key={i}>{column}</th>)}</tr></thead>
          <tbody>{indices.map(i => <tr key={i}>
            {rows[i].map((cell, j) => <td key={j}>
              <span className="fx-cell-label">{header?.[j] || `Column ${j + 1}`}</span>
              <span className="fx-cell-value"><Highlight text={cell} query={query} /></span>
            </td>)}
          </tr>)}</tbody>
        </table> :
        <div className="fx-code">
          {indices.map(i => <div key={i}>
            <span aria-hidden>{i + 1}</span>
            <div><Highlight text={rows[i][0]} query={query} json={json} /></div>
          </div>)}
        </div>}
      {header && !indices.length && <div className="fx-notice">No matching rows.</div>}
    </div>
  </>
}

function FormatToggle({ options, value, onChange }: {
  options: string[], value: string, onChange: (option: string) => void
}) {
  return <div className="fx-toggle">
    {options.map(option => <button key={option} type="button" aria-pressed={option === value}
      onClick={() => onChange(option)}>{option}</button>)}
  </div>
}

function prettyJSON(text: string) {
  try { return JSON.stringify(JSON.parse(text), null, 2) }
  catch { return null }
}

type DBRow = Record<string, string | number | null>
type TableData = { rows: DBRow[], columns: string[], total: number }

function Message({ row }: { row: DBRow }) {
  const [open, setOpen] = useState(false)
  const raw = String(row.message_data)
  const message = useMemo(() => record(parseJSON(raw)), [raw])
  const label = typeof message.role === 'string' ? message.role : message.type
  const summary = typeof message.content === 'string' ? message.content.slice(0, 140) : message.name
  const pretty = useMemo(() => open ? prettyJSON(raw) ?? raw : '', [open, raw])
  return <details className="fx-message" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><ChevronRight size={14} className="fx-arrow" />
      <strong>#{row.id}</strong>
      <span><b>{typeof label === 'string' ? label : 'Message'}</b> {typeof summary === 'string' && summary || row.session_id}</span>
      <time>{row.created_at}</time>
    </summary>
    {open && <div>
      <CopyButton text={pretty} label="Copy message" iconOnly />
      <small>Session {row.session_id}</small>
      <pre>{pretty}</pre>
    </div>}
  </details>
}

function DatabaseView({ run, file }: { run: Run, file: RunFile }) {
  const [view, setView] = useState('Sessions')
  const [session, setSession] = useState('')
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<{url: string, data?: TableData, error?: string}>()
  const messages = view === 'Messages'
  const limit = 50
  const params = new URLSearchParams({
    run: run.id, path: file.path, table: messages ? 'agent_messages' : 'agent_sessions',
    offset: String((page - 1) * limit), limit: String(limit),
  })
  if (session) params.set('session', session)
  const url = '/api/table?' + params
  const { data, error } = result?.url === url ? result : {}
  useEffect(() => {
    const controller = new AbortController()
    fetch(url, { signal: controller.signal })
      .then(async response => {
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || 'Unable to open the database.')
        if (!controller.signal.aborted) setResult({ url, data })
      })
      .catch(err => { if (!controller.signal.aborted) setResult({ url, error: err.message }) })
    return () => controller.abort()
  }, [url, file.modified])

  function selectTable(name: string, sessionId = '') {
    setView(name)
    setSession(sessionId)
    setPage(1)
  }

  return <>
    <div className="fx-controls">
      <FormatToggle options={['Sessions', 'Messages']} value={view} onChange={selectTable} />
      {data && <span>{data.total.toLocaleString()} rows</span>}
      {data && <Pager total={data.total} page={page} limit={limit} change={setPage} />}
    </div>
    {session && <div className="fx-controls">
      <span>Session</span><button type="button" className="fx-session" title="Clear session filter"
        onClick={() => selectTable('Messages')}>{session} <X size={14} /></button>
    </div>}
    <div className="fx-scroll" tabIndex={0}>
      {error ? <div className="fx-notice">{error}</div> :
        !data ? <div className="fx-notice">Loading {view.toLowerCase()}…</div> :
        !data.rows.length ? <div className="fx-notice">No {view.toLowerCase()} found.</div> :
        messages ? data.rows.map(row => <Message key={row.id} row={row} />) :
        <table className="fx-table">
          <thead><tr>{data.columns.map(key => <th key={key}>{key}</th>)}</tr></thead>
          <tbody>{data.rows.map(row => <tr key={row.session_id}>
            {data.columns.map(key => <td key={key}>
              <span className="fx-cell-label">{key}</span>
              <span className="fx-cell-value">{key !== 'session_id' ? row[key] :
                <button type="button" className="fx-session" title="View messages"
                  onClick={() => selectTable('Messages', String(row.session_id))}>
                  {row.session_id} <ChevronRight size={14} />
                </button>}</span>
            </td>)}
          </tr>)}</tbody>
        </table>}
    </div>
  </>
}

function Preview({ run, file }: { run: Run, file: RunFile }) {
  const kind = fileKind(file.path)
  const [view, setView] = useState<string>(kind === 'JSON' ? 'Formatted' : 'Preview')
  const [load, setLoad] = useState(file.size <= 25 * 1024 * 1024)
  const database = kind === 'Database'
  const { text, error } = useText(run, load && !database ? file.path : undefined)
  const formatted = useMemo(() =>
    kind === 'JSON' && text !== null ? prettyJSON(text) : null, [kind, text])
  const binary = text?.slice(0, 1024).includes('\0')
  const display = view === 'Formatted' ? formatted ?? text : text
  const toggle = !binary && (kind === 'Markdown' || kind === 'Table' || formatted !== null)

  return <section className="fx-preview" aria-label="File preview">
    <div className="fx-toolbar">
      <div className="fx-name" title={file.path}>
        <FileIcon path={file.path} /><span>{file.path}</span>
        <small title={new Date(file.modified).toLocaleString()}>{formatSize(file.size)}</small>
      </div>
      <div className="fx-tools">
        {toggle && <FormatToggle options={[kind === 'JSON' ? 'Formatted' : 'Preview', 'Raw']}
          value={view} onChange={setView} />}
        {display !== null && !binary && <CopyButton text={display} label="Copy file contents" iconOnly />}
        <a className="btn action square" download href={fileUrl(run.id, file.path, true)}
          title="Download file" aria-label="Download file"><Download size={16} /></a>
      </div>
    </div>
    {database ? <DatabaseView run={run} file={file} /> :
      !load ? <div className="fx-notice">
        <button type="button" className="action" onClick={() => setLoad(true)}>
          Load {formatSize(file.size)} preview
        </button>
      </div> :
      error ? <div className="fx-notice">{error}</div> :
      binary ? <div className="fx-notice">Download this binary file to open it locally.</div> :
      display === null ? <div className="fx-notice">Loading file…</div> :
      !display ? <div className="fx-notice">This file is empty.</div> :
      kind === 'Markdown' && view === 'Preview' ?
        <div className="fx-scroll fx-document" tabIndex={0}><Markdown>{display}</Markdown></div> :
      <>
        {kind === 'JSON' && formatted === null &&
          <div className="fx-notice">Unable to format JSON. Showing raw text.</div>}
        <DataView key={view} text={display} table={kind === 'Table' && view === 'Preview'}
          json={view === 'Formatted' && formatted !== null} />
      </>}
  </section>
}

export function Files({ run, path }: { run: Run, path?: string }) {
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState(false)
  const files = useMemo(() => [...run.files].sort((a, b) =>
    a.path.localeCompare(b.path, undefined, { numeric: true })), [run.files])
  const selected = path ? files.find(f => f.path === path) :
    files.find(f => f.path === 'penetration_test_report.md') ??
    files.find(f => f.path === 'vulnerabilities.json') ??
    files.find(f => !f.path.includes('/')) ?? files[0]
  const visible = files.filter(f => f.path.toLowerCase().includes(search.toLowerCase()))

  if (!files.length) return <div className="fx-notice">No files found for this run.</div>
  return <div className="fx">
    <nav aria-label="Run files" className="fx-browser">
      <button type="button" className="fx-mobile" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <FilesIcon size={16} /> Browse files ({files.length}) <ChevronDown size={16} />
      </button>
      <div className="fx-tree" data-expanded={expanded}>
        <div className="fx-filter">
          <SearchField label="Filter files" value={search} onChange={setSearch} />
        </div>
        <div className="fx-list">
          <FileTree id={run.id} files={visible} selected={selected?.path ?? ''}
            filtering={!!search} onSelect={() => setExpanded(false)} />
          {!visible.length && <div className="fx-notice">No matching files.</div>}
        </div>
      </div>
    </nav>
    {selected ? <Preview key={run.id + '/' + selected.path} run={run} file={selected} /> :
      <div className="fx-notice">This file is unavailable. Select another file to preview.</div>}
  </div>
}
