import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ChevronDown, FileText, FolderOpen, Layers, RefreshCw, Settings, ShieldAlert,
} from 'lucide-react'
import 'bootstrap/dist/css/bootstrap.css'
import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import './style.css'
import { type Index, useRoute, target } from './model'
import { CopyButton, Empty, Loading, Popover } from './shared'
import { Runs } from './Runs'
import { Findings, Reports, RunDetail } from './Results'

const pages = [
  { id: 'runs', label: 'Scan runs', icon: Layers },
  { id: 'findings', label: 'Findings', icon: ShieldAlert },
  { id: 'reports', label: 'Reports', icon: FileText },
]

function useIndex(interval: number) {
  const [data, setData] = useState<Index>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [updated, setUpdated] = useState<Date>()
  const fetching = useRef(false)
  const refresh = useCallback(async (manual = false) => {
    if (fetching.current) return
    fetching.current = true
    if (manual) setBusy(true)
    try {
      const res = await fetch('/api/runs')
      if (!res.ok) throw new Error('Unavailable')
      setData(await res.json())
      setError(false)
      setUpdated(new Date())
    } catch {
      setError(true)
    } finally {
      fetching.current = false
      if (manual) setTimeout(() => setBusy(false), 550)
    }
  }, [])
  useEffect(() => {
    refresh()
    if (!interval) return
    const poll = () => { if (!document.hidden) refresh() }
    const timer = setInterval(poll, interval * 1000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [interval, refresh])
  return { data, error, updated, busy, refresh }
}

function App() {
  const route = useRoute()
  const [section, id] = route.parts
  const [interval, setIntervalSeconds] = useState(() => {
    const saved = Number(localStorage.getItem('refresh') ?? '15')
    return [0, 15, 30, 60].includes(saved) ? saved : 15
  })
  const { data, error, updated, busy, refresh } = useIndex(interval)
  const current = pages.find(p => p.id === section) || pages[0]
  const run = id && data?.runs.find(r => r.id === id)
  const name = run ? target(run) : current.label
  useEffect(() => { document.title = name + ' · Strix' }, [name])
  const refreshButton = <button className="btn action refresh" title="Refresh" aria-label="Refresh" disabled={busy}
    onClick={() => refresh(true)}><RefreshCw size={16} className={busy ? 'spin' : ''} /> <span>Refresh</span></button>
  return <>
    <header className="topbar">
      <div className="shell d-flex align-items-center">
        <a href="#/runs" className="brand"><img src="/strix.svg" alt="" width={36} height={36} />Strix</a>
        <nav className="main-nav" aria-label="Main">
          {pages.map(({ id, label, icon: Icon }) =>
            <a key={id} href={'#/' + id} aria-current={current.id === id ? 'page' : undefined}>
              <Icon size={17} />{label}
            </a>)}
        </nav>
        <div className="top-tools">
          {data && <Popover label="Scan directory" buttonClass="folder-button"
            trigger={<><FolderOpen size={17} /><span>{data.directory.split(/[\\/]/).pop() || '/'}</span><ChevronDown size={14} /></>}>
            <strong>Scan directory</strong>
            <code>{data.directory}</code>
            <CopyButton text={data.directory} label="Copy path" />
          </Popover>}
          <Popover label="Settings" trigger={<Settings size={19} />} buttonClass="settings-button">
            <strong>Settings</strong>
            <label className="preferences">Auto-refresh
              <select className="form-control form-control-caret" value={interval} onChange={e => {
                localStorage.setItem('refresh', e.target.value)
                setIntervalSeconds(Number(e.target.value))
              }}>
                <option value="0">Off</option><option value="15">Every 15s</option>
                <option value="30">Every 30s</option><option value="60">Every minute</option>
              </select>
            </label>
            <small>Times are shown in {Intl.DateTimeFormat().resolvedOptions().timeZone}.</small>
          </Popover>
        </div>
      </div>
    </header>
    <main className="shell">
      {error && <div className="warning-line" role="alert">
        Couldn’t refresh scans. Check that the local server is running.
        <button onClick={() => refresh(true)}>Try again</button>
      </div>}
      {!data ? !error && <Loading /> : id ? run ?
        <RunDetail key={run.id} route={route} run={run} refresh={refreshButton} /> :
        <Empty title="Run unavailable"><a href="#/runs">Back to scan runs</a></Empty> :
        <>
          <div className="page-heading">
            <h1>{current.label}</h1>
            <div className="refresh-group">
              {updated && <span className="last-update" title={interval ? 'Auto-refresh every ' + interval + ' seconds' : 'Auto-refresh off'}>
                {interval > 0 && !error && <i className="dot" />}Updated {updated.toLocaleTimeString('en-GB')}
              </span>}
              {refreshButton}
            </div>
          </div>
          {section === 'findings' ? <Findings route={route} runs={data.runs} /> :
            section === 'reports' ? <Reports route={route} runs={data.runs} /> :
            <Runs route={route} runs={data.runs} />}
        </>}
    </main>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
