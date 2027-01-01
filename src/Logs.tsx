import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ArrowDownToLine, ArrowUpRight, ChevronLeft, ChevronRight, Download, Pause, Play, Search, Terminal, WrapText } from 'lucide-react'
import { fileUrl, formatSize, hasFile, runHref, type Run } from './model'
import { Loading, SearchBox } from './shared'
import { UiSelect } from './UiSelect'
import './logs.css'

interface LogChunk {
  text: string
  offset: number
  nextOffset: number
  fileId: string
  size: number
  modified: string
  reset: boolean
}

interface SearchLine { offset: number; snippet: string }
interface SearchHit extends SearchLine {
  endOffset: number
  timestamp: string | null
  level: string | null
  truncated: boolean
  before: SearchLine[]
  after: SearchLine[]
}
interface SearchPage {
  results: SearchHit[]
  nextOffset: number | null
  hasMore: boolean
  scannedThrough: number
  size: number
  fileId: string
  modified: string
}
interface SearchRequest {
  q: string
  level: string
  from: string
  to: string
  offset: number
  fileId: string
  page: number
}

const path = 'strix.log'
const maxChars = 256 * 1024

function append(previous: string, chunk: LogChunk) {
  const buffer = chunk.reset ? chunk.text : previous + chunk.text
  if (buffer.length <= maxChars) return buffer
  const first = buffer.length - maxChars
  const boundary = buffer.indexOf('\n', first)
  return buffer.slice(boundary < 0 || boundary === buffer.length - 1 ? first : boundary + 1)
}

function useLog(run: Run, paused: boolean, seconds: number) {
  const [stream, setStream] = useState<LogChunk>()
  const [error, setError] = useState('')
  const cursor = useRef('')
  const running = run.status === 'running'
  const modified = run.files.find(f => f.path === path)?.modified
  useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    let timer: number
    const read = async () => {
      let again = running
      let delay = seconds * 1000
      try {
        const response = await fetch('/api/runs/' + encodeURIComponent(run.id) + '/log' + cursor.current, {
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (response.status === 404) {
          setError(running ? 'Waiting for strix.log…' : 'No log file for this run.')
          return
        }
        if (!response.ok) throw new Error('Log unavailable')
        const chunk: LogChunk = await response.json()
        if (controller.signal.aborted) return
        setError('')
        cursor.current = '?' + new URLSearchParams({ offset: String(chunk.nextOffset), fileId: chunk.fileId })
        setStream(prev => {
          if (prev && !chunk.reset && !chunk.text && prev.modified === chunk.modified) return prev
          return { ...chunk, text: append(prev?.text ?? '', chunk) }
        })
        if (chunk.nextOffset < chunk.size && chunk.nextOffset > chunk.offset) {
          again = true
          delay = 100
        }
      } catch {
        if (!controller.signal.aborted) {
          setError('Disconnected. Retrying…')
          again = true
        }
      } finally {
        if (again && !controller.signal.aborted) timer = window.setTimeout(read, delay)
      }
    }
    read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [run.id, running, modified, seconds, paused])
  return { stream, error }
}

const LogLine = memo(function LogLine({ line }: { line: string }) {
  const parts = line.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d[.,]\d+)\s+(\w+)\s+(.*)$/)
  if (!parts) return <div className="log-raw">{line || ' '}</div>
  const [, date, time, level, message] = parts
  return <div className="log-entry">
    <span className="log-stamp" title={date + ' ' + time}>{time}</span>
    <span className="log-level" data-level={level}>{level}</span>
    <span>{message}</span>
  </div>
})

function Highlight({ text, query }: { text: string; query: string }) {
  const start = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (start < 0) return text
  return <>{text.slice(0, start)}<mark>{text.slice(start, start + query.length)}</mark>{text.slice(start + query.length)}</>
}

function HistorySearch({ run }: { run: Run }) {
  const pageSize = 15
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [request, setRequest] = useState<SearchRequest | null>(null)
  const [result, setResult] = useState<SearchPage | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const previous = useRef<number[]>([])

  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const params = new URLSearchParams({ offset: String(request.offset), limit: String(pageSize) })
    if (request.q) params.set('q', request.q)
    if (request.level) params.set('level', request.level)
    if (request.from) params.set('from', request.from)
    if (request.to) params.set('to', request.to)
    if (request.fileId) params.set('fileId', request.fileId)
    setLoading(true)
    setError('')
    setResult(null)
    fetch('/api/runs/' + encodeURIComponent(run.id) + '/log/search?' + params, { signal: controller.signal })
      .then(async response => {
        const body = await response.json()
        if (!response.ok) throw new Error(body.error || 'Could not search the log.')
        if (!controller.signal.aborted) setResult(body as SearchPage)
      })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message || 'Could not search the log.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [run.id, request, pageSize])

  function startSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const asISO = (value: string) => {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) throw new Error('Enter a valid date and time.')
      return date.toISOString()
    }
    try {
      const fromISO = asISO(from)
      const toISO = asISO(to)
      if (fromISO && toISO && fromISO > toISO) throw new Error('Start time must be before end time.')
      previous.current = []
      setRequest({ q: query, level, from: fromISO, to: toISO, offset: 0, fileId: '', page: 1 })
    } catch (reason) {
      setError((reason as Error).message)
    }
  }

  function next() {
    if (!request || !result?.hasMore || result.nextOffset === null) return
    previous.current.push(request.offset)
    setRequest({ ...request, offset: result.nextOffset, fileId: result.fileId, page: request.page + 1 })
  }

  function back() {
    if (!request || !previous.current.length) return
    const offset = previous.current.pop()!
    setRequest({ ...request, offset, page: request.page - 1 })
  }

  return <div className="log-history">
    <form className="log-search-controls" onSubmit={startSearch}>
      <label className="log-search-query"><Search size={16} aria-hidden />
        <input className="form-control" type="search" aria-label="Search entire log" placeholder="Search entire log…"
          maxLength={256} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="log-search-control"><label htmlFor="log-search-level">Level</label>
        <UiSelect id="log-search-level" ariaLabel="Level" value={level} onValueChange={setLevel}
          options={[{ value: '', label: 'All levels' },
            ...['TRACE', 'DEBUG', 'INFO', 'SUCCESS', 'WARN', 'WARNING', 'ERROR', 'CRITICAL']
              .map(value => ({ value, label: value }))]} />
      </div>
      <label>From
        <input className="form-control" type="datetime-local" value={from}
          onChange={event => setFrom(event.target.value)} />
      </label>
      <label>To
        <input className="form-control" type="datetime-local" value={to}
          onChange={event => setTo(event.target.value)} />
      </label>
      <button className="action log-search-submit" type="submit" disabled={loading}>
        <Search size={15} />{loading ? 'Searching…' : 'Search log'}
      </button>
      <span className="log-search-time-note">Times use this computer’s local time.</span>
    </form>
    <div className="log-history-results" aria-live="polite">
      {loading ? <Loading /> : error ? <div className="log-blank" role="alert">{error}</div> :
        !request ? <div className="log-blank">Search the full log, including lines outside the live tail.</div> :
        !result?.results.length ? <div className="log-blank">No matching log lines.</div> : <>
          <div className="log-search-summary">
            <span>{result.results.length} {result.results.length === 1 ? 'match' : 'matches'} on page {request.page}
              {' · Searched through ' + formatSize(result.scannedThrough) + ' of ' + formatSize(result.size)}</span>
            <a href={fileUrl(run.id, path)} target="_blank" rel="noopener noreferrer">Open raw log <ArrowUpRight size={14} /></a>
          </div>
          <div className="log-hits">
            {result.results.map(hit => <article className="log-hit" key={hit.offset}>
              <div className="log-hit-heading">
                <span className="log-hit-offset">Byte {hit.offset.toLocaleString()}</span>
                {hit.timestamp && <time>{hit.timestamp}</time>}
                {hit.level && <span className="log-level" data-level={hit.level}>{hit.level}</span>}
              </div>
              <div className="log-hit-snippet"><Highlight text={hit.snippet} query={request.q} /></div>
              <details className="log-hit-context"><summary>Nearby lines</summary>
                <div>{hit.before.map(line => <div key={line.offset}><span>{line.offset.toLocaleString()}</span>{line.snippet}</div>)}</div>
                <div className="log-hit-current"><span>{hit.offset.toLocaleString()}</span><Highlight text={hit.snippet} query={request.q} /></div>
                <div>{hit.after.map(line => <div key={line.offset}><span>{line.offset.toLocaleString()}</span>{line.snippet}</div>)}</div>
              </details>
            </article>)}
          </div>
          <div className="log-search-pager">
            <button className="action" type="button" onClick={back} disabled={!previous.current.length}>
              <ChevronLeft size={15} />Previous</button>
            <span>Page {request.page}</span>
            <button className="action" type="button" onClick={next} disabled={!result.hasMore}>
              Next<ChevronRight size={15} /></button>
          </div>
        </>}
    </div>
  </div>
}

export function Logs({ run }: { run: Run }) {
  const [mode, setMode] = useState<'live' | 'history'>('live')
  const running = run.status === 'running'
  const [pauseRequested, setPaused] = useState(false)
  const paused = running && pauseRequested
  const [hidden, setHidden] = useState(() => document.hidden)
  const [follow, setFollow] = useState(true)
  const [wrap, setWrap] = useState(() => localStorage.getItem('wrapLogs') !== 'off')
  const [query, setQuery] = useState('')
  const viewport = useRef<HTMLDivElement>(null)
  const seconds = Number(localStorage.getItem('logInterval')) || 2
  useEffect(() => {
    const onVisibilityChange = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])
  const { stream, error } = useLog(run, paused || hidden || mode === 'history', [1, 2, 5, 10].includes(seconds) ? seconds : 2)
  const lines = useMemo(() => {
    if (!stream?.text) return []
    const needle = query.toLowerCase()
    const recent = stream.text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r?\n$/, '').split(/\r?\n/).slice(-1500)
    return needle ? recent.filter(line => line.toLowerCase().includes(needle)) : recent
  }, [stream?.text, query])
  useLayoutEffect(() => {
    const el = viewport.current
    if (el && follow) el.scrollTop = el.scrollHeight
  }, [lines, follow, wrap, mode])
  const lastWrite = stream && new Date(stream.modified)
  const status = paused ? 'Paused' : error ? error : running ? 'Live' : 'End of log'
  return <section className="card log-panel" data-view={mode} aria-label="Run logs">
    <div className="log-tools">
      <div className="log-name"><Terminal size={17} />{path}</div>
      <div className="log-mode" role="tablist" aria-label="Log view">
        <button type="button" role="tab" aria-selected={mode === 'live'} onClick={() => setMode('live')}>Live tail</button>
        <button type="button" role="tab" aria-selected={mode === 'history'} onClick={() => setMode('history')}>Search all</button>
      </div>
      {mode === 'live' && <>
        <span className="log-status" role="status" data-live={!paused && !error && running}>
          <i className="dot" />{status}
        </span>
        <SearchBox placeholder="Filter recent lines..." value={query} onChange={setQuery} />
      </>}
      <div className="inline">
        {mode === 'live' && running && <button className="action" onClick={() => setPaused(!paused)}>
          {paused ? <Play size={14} /> : <Pause size={14} />}{paused ? 'Resume' : 'Pause'}
        </button>}
        {mode === 'live' && <button className="action square" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap}
          onClick={() => { localStorage.setItem('wrapLogs', wrap ? 'off' : 'on'); setWrap(!wrap) }}>
          <WrapText size={16} />
        </button>}
        {hasFile(run, path) && <a className="action square" aria-label="Download log" title="Download log"
          href={fileUrl(run.id, path, true)} download><Download size={16} /></a>}
      </div>
    </div>
    {mode === 'history' ? <HistorySearch key={run.id} run={run} /> : <>
      <div className="log-viewport" data-wrap={wrap} ref={viewport} tabIndex={0}
      onScroll={({ currentTarget: el }) => setFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 10)}>
      {!stream && !error ? <Loading /> : !lines.length ?
        <div className="log-blank">{error || (query ? 'No matching lines' : 'No log entries yet')}</div> :
        <div className="log-lines">{lines.map((line, i) => <LogLine key={i} line={line} />)}</div>}
      </div>
      <div className="log-footer">
      <span>{lines.length.toLocaleString()} {query ? 'matching' : 'recent'} {lines.length === 1 ? 'line' : 'lines'}
        {stream && ' · ' + formatSize(stream.size)}
        {lastWrite && <time title={lastWrite.toLocaleString()} dateTime={stream.modified}>
          {' · Last write ' + lastWrite.toLocaleTimeString('en-GB')}
        </time>}
      </span>
      {!follow && <button onClick={() => setFollow(true)}><ArrowDownToLine size={14} />Jump to latest</button>}
      {hasFile(run, path) && <a href={runHref(run.id, 'files', path)}>Full log <ArrowUpRight size={14} /></a>}
      </div>
    </>}
  </section>
}
