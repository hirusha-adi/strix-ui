import { useState } from 'react'
import { Folder, Radio, Terminal } from 'lucide-react'
import { target, type Index } from './model'
import { CopyButton } from './shared'
import { QueueSettings } from './Launch'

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
    <QueueSettings />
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
  const endpoints: [string, string, string, string, string?][] = [
    ['GET', '/api/runs', 'List runs', 'The selected directory and run summaries with findings and file metadata.'],
    ['GET', base + '/status', 'Run status', 'Use finished to check whether a run ended, and completed for a successful completion.'],
    ['GET', base + '/log', 'Log output', 'Returns up to 64 KiB. Pass nextOffset as offset and reuse fileId to read later output. Replace your text when reset is true.'],
    ['GET', base + '/log/search', 'Search full log', 'Search every recorded line. Filter with q, level, from, and to; page with offset and limit. Reuse fileId to detect log replacement.'],
    ['GET', base + '/agents', 'Agent timeline', 'Page through agent messages and tool events. Filter with agent, q, type, and order; page with offset and limit. Request event and start to read a long message.'],
    ['GET', '/api/queue', 'Queue', 'Current jobs, worker status, saved concurrency ceiling, and safety.activeRuns holding queued launches.'],
    ['GET', '/api/jobs', 'Jobs', 'All queued, active, and finished jobs.'],
    ['POST', '/api/jobs', 'Add targets', 'Adds each target with an optional baseCommand. Use {target} in the command, end with --target, or let the app append --target.', '{"targets":["example.com","./my-app"],"baseCommand":"strix -n --scan-mode quick"}'],
    ['GET', '/api/jobs/{jobId}', 'Job progress', 'Returns queue state for one job and the associated Strix run progress when available.'],
    ['PATCH', '/api/jobs/{jobId}', 'Move queued job', 'Move a queued job to the front with toIndex 0.', '{"toIndex":0}'],
    ['DELETE', '/api/jobs/{jobId}', 'Remove queued job', 'Removes a job that has not started.'],
    ['GET', '/api/settings', 'Queue settings', 'Saved concurrency ceiling, worker status, and active-scan safety blockers.'],
    ['PATCH', '/api/settings', 'Concurrency', 'Saves the ceiling. The safety gate still waits until no Strix scan is active before starting a queued target.', '{"maxConcurrent":2}'],
  ]
  return <div className="preferences guide">
    <h1>Local API</h1>
    <p>JSON endpoints on <code>{location.origin}</code>. Local requests need no authentication.</p>
    {selected && <label>Example run
      <select className="form-control form-control-caret" value={selected.id} onChange={e => setId(e.target.value)}>
        {data.runs.map(run => <option value={run.id} key={run.id}>{target(run)} · {run.id}</option>)}
      </select>
    </label>}
    {endpoints.map(([method, path, name, description, body]) =>
      <section className="card" key={method + path}>
        <h2>{name}</h2>
        <div><code><b>{method}</b> {path}</code>
          <CopyButton label="Copy URL" text={location.origin + path} /></div>
        <p>{description}</p>
        {body && <pre>{body}</pre>}
      </section>)}
  </div>
}
