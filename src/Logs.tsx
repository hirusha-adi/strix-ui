import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowUpRight, Download, Pause, Play, Terminal, WrapText } from 'lucide-react'
import { fileUrl, formatSize, hasFile, runHref, type Run } from './model'
import { Loading, SearchBox } from './shared'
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

export function Logs({ run }: { run: Run }) {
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
  const { stream, error } = useLog(run, paused || hidden, [1, 2, 5, 10].includes(seconds) ? seconds : 2)
  const lines = useMemo(() => {
    if (!stream?.text) return []
    const needle = query.toLowerCase()
    const recent = stream.text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r?\n$/, '').split(/\r?\n/).slice(-1500)
    return needle ? recent.filter(line => line.toLowerCase().includes(needle)) : recent
  }, [stream?.text, query])
  useLayoutEffect(() => {
    const el = viewport.current
    if (el && follow) el.scrollTop = el.scrollHeight
  }, [lines, follow, wrap])
  const lastWrite = stream && new Date(stream.modified)
  const status = paused ? 'Paused' : error ? error : running ? 'Live' : 'End of log'
  return <section className="card log-panel" aria-label="Run logs">
    <div className="log-tools">
      <div className="log-name"><Terminal size={17} />{path}</div>
      <span className="log-status" role="status" data-live={!paused && !error && running}>
        <i className="dot" />{status}
      </span>
      <SearchBox placeholder="Filter recent lines..." value={query} onChange={setQuery} />
      <div className="inline">
        {running && <button className="action" onClick={() => setPaused(!paused)}>
          {paused ? <Play size={14} /> : <Pause size={14} />}{paused ? 'Resume' : 'Pause'}
        </button>}
        <button className="action square" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap}
          onClick={() => { localStorage.setItem('wrapLogs', wrap ? 'off' : 'on'); setWrap(!wrap) }}>
          <WrapText size={16} />
        </button>
        {hasFile(run, path) && <a className="action square" aria-label="Download log" title="Download log"
          href={fileUrl(run.id, path, true)} download><Download size={16} /></a>}
      </div>
    </div>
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
  </section>
}
