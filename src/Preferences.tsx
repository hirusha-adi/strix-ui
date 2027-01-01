import { useState } from 'react'
import { Folder, Radio, Terminal } from 'lucide-react'
import { target, type Index } from './model'
import { CopyButton } from './shared'

export function Preferences({ directory, interval, setInterval }: {
  directory: string; interval: number; setInterval: (seconds: number) => void
}) {
  const [logs, setLogs] = useState(() => localStorage.getItem('logInterval') || '2')
  const [wrap, setWrap] = useState(() => localStorage.getItem('wrapLogs') !== 'off')
  return <div className="preferences">
    <h1>Settings</h1>
    <section className="card">
      <h2><Folder size={17} />Scan directory</h2>
      <div><code>{directory}</code><CopyButton text={directory} label="Copy path" /></div>
    </section>
    <section className="card">
      <h2><Radio size={17} />Updates</h2>
      <label>Refresh runs
        <select className="form-control form-control-caret" value={interval} onChange={e => {
          localStorage.setItem('refresh', e.target.value)
          setInterval(Number(e.target.value))
        }}>
          <option value="0">Off</option>
          {[5,15,30,60].map(n => <option key={n} value={n}>Every {n}s</option>)}
        </select>
      </label>
      <label>Refresh live logs
        <select className="form-control form-control-caret" value={logs} onChange={e => {
          localStorage.setItem('logInterval', e.target.value)
          setLogs(e.target.value)
        }}>
          {[1,2,5,10].map(n => <option key={n} value={n}>Every {n}s</option>)}
        </select>
      </label>
    </section>
    <section className="card">
      <h2><Terminal size={17} />Display</h2>
      <label>Wrap log lines
        <input type="checkbox" checked={wrap} onChange={() => {
          localStorage.setItem('wrapLogs', wrap ? 'off' : 'on')
          setWrap(!wrap)
        }} />
      </label>
      <div>Viewer time zone<span>{Intl.DateTimeFormat().resolvedOptions().timeZone}</span></div>
    </section>
    <p>Changes are saved in this browser. Log timestamps use the time recorded by Strix.</p>
  </div>
}

export function ApiGuide({ data }: { data: Index }) {
  const [id, setId] = useState('')
  const selected = data.runs.find(run => run.id === id) || data.runs[0]
  const base = '/api/runs/' + (selected ? encodeURIComponent(selected.id) : '{runId}')
  const endpoints = [
    ['/api/runs', 'List runs', 'Returns the directory and all runs with their findings and file metadata.'],
    [base + '/status', 'Run status', 'Use finished to check whether a run has ended. Check completed for successful completion and status for the recorded state.'],
    [base + '/log', 'Log output', 'Returns up to 64 KiB from the end of strix.log. Pass nextOffset as offset and reuse fileId to read new text. If reset is true, replace the previous text.'],
  ]
  return <div className="preferences guide">
    <h1>Local API</h1>
    <p>Read-only JSON endpoints on <code>{location.origin}</code>. Local requests need no authentication.</p>
    {selected && <label>Example run
      <select className="form-control form-control-caret" value={selected.id} onChange={e => setId(e.target.value)}>
        {data.runs.map(run => <option value={run.id} key={run.id}>{target(run)} · {run.id}</option>)}
      </select>
    </label>}
    {endpoints.map(([path, name, description]) =>
      <section className="card" key={path}>
        <h2>{name}</h2>
        <div><code><b>GET</b> {path}</code>
          <CopyButton label="Copy URL" text={location.origin + path} /></div>
        <p>{description}</p>
      </section>)}
  </div>
}
