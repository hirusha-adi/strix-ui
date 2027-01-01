import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { RefreshCw } from 'lucide-react'
import { Sidebar, pages } from './Sidebar'
import { ApiGuide, Preferences } from './Preferences'
import 'bootstrap/dist/css/bootstrap.css'
import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import './style.css'
import { type Index, useRoute, target } from './model'
import { Empty, Loading } from './shared'
import { Runs } from './Runs'
import { Findings, Reports, RunDetail } from './Results'
import { Launch } from './Launch'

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
    return [0, 5, 15, 30, 60].includes(saved) ? saved : 15
  })
  const { data, error, updated, busy, refresh } = useIndex(interval)
  const current = pages.find(p => p.id === section) || pages[0]
  const run = id && data?.runs.find(r => r.id === id)
  useEffect(() => { if (id) void refresh() }, [id, refresh])
  const name = run ? target(run) : section === 'settings' ? 'Settings' : section === 'api' ? 'Local API' : current.label
  useEffect(() => { document.title = name + ' · Strix' }, [name])
  const refreshButton = <button className="btn action refresh" title="Refresh" aria-label="Refresh" disabled={busy}
    onClick={() => refresh(true)}><RefreshCw size={16} className={busy ? 'spin' : ''} /> <span>Refresh</span></button>
  return <>
    <Sidebar current={section || 'runs'} data={data} runId={id} />
    <main className="shell">
      {error && <div className="warning-line" role="alert">
        Couldn’t refresh scans. Check that the local server is running.
        <button onClick={() => refresh(true)}>Try again</button>
      </div>}
      {!data ? !error && <Loading /> :
        section === 'settings' ? <Preferences directory={data.directory} interval={interval} setInterval={setIntervalSeconds} /> :
        section === 'api' ? <ApiGuide data={data} /> :
        section === 'launch' ? <Launch directory={data.directory} onChange={() => refresh(true)} /> :
        id ? run ?
        <RunDetail key={run.id} route={route} run={run} runs={data.runs} refresh={refreshButton} /> :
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
            <Runs route={route} runs={data.runs} directory={data.directory} />}
        </>}
    </main>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
