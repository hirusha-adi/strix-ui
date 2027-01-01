import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import {
  ArrowDown, ArrowUp, ArrowUpToLine, Check, ChevronLeft, ChevronRight, FileUp,
  LoaderCircle, PauseCircle, Play, RefreshCw, Trash2, X,
} from 'lucide-react'
import Papa from 'papaparse'
import { runHref } from './model'
import { UiSelect } from './UiSelect'
import './launch.css'

export interface QueueJob {
  id: string
  target: string
  baseCommand?: string
  instructionPreset?: '' | 'one' | 'two' | 'three'
  customPrompt?: string
  status: 'queued' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' | string
  paused?: boolean
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  runId: string | null
  error: string | null
  position: number | null
}

export interface QueueState {
  maxConcurrent: number
  jobs: QueueJob[]
  worker: { running: boolean, pid: number | null }
  safety?: { blocked: boolean; activeRuns: { id: string; target: string; status: string }[]; reason?: string }
}

const active = new Set(['starting', 'running'])
const done = new Set(['completed', 'failed', 'cancelled'])
const defaultBaseCommand = 'strix'
// Keep custom commands, but do not carry the former headless default into new scans.
const baseCommandStorageKey = 'strix.baseCommand.v2'
const previousBaseCommandStorageKey = 'strix.baseCommand'
const queuePageSize = 15
type InstructionPreset = '' | 'one' | 'two' | 'three'
const instructionLabels: Record<InstructionPreset, string> = {
  '': 'No preset',
  one: 'Use only one agent at a time',
  two: 'Use a maximum of two agents at a time',
  three: 'Use a maximum of three agents at a time',
}

function pageFor(page: number, total: number) {
  return Math.min(page, Math.max(1, Math.ceil(total / queuePageSize)))
}

function QueuePager({ name, total, page, change }: {
  name: string; total: number; page: number; change: (page: number) => void
}) {
  const pages = Math.ceil(total / queuePageSize)
  if (pages <= 1) return null
  const first = (page - 1) * queuePageSize + 1
  return <div className="launch-more launch-pager">
    <span>{first}–{Math.min(page * queuePageSize, total)} of {total} {name}</span>
    <div className="inline">
      <button type="button" className="action square" aria-label={`Previous ${name} page`}
        disabled={page === 1} onClick={() => change(page - 1)}><ChevronLeft size={16} /></button>
      <label>Page <input type="number" key={page} aria-label={`${name} page number`} min={1} max={pages}
        defaultValue={page} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
        onBlur={event => {
          const field = event.currentTarget
          if (field.value && field.validity.valid) change(field.valueAsNumber)
          else field.value = String(page)
        }} /> / {pages}</label>
      <button type="button" className="action square" aria-label={`Next ${name} page`}
        disabled={page === pages} onClick={() => change(page + 1)}><ChevronRight size={16} /></button>
    </div>
  </div>
}

function sameQueue(a: QueueState | null, b: QueueState) {
  if (!a || a.maxConcurrent !== b.maxConcurrent ||
    a.worker.running !== b.worker.running || a.worker.pid !== b.worker.pid ||
    a.safety?.blocked !== b.safety?.blocked || a.safety?.reason !== b.safety?.reason ||
    JSON.stringify(a.safety?.activeRuns) !== JSON.stringify(b.safety?.activeRuns) ||
    a.jobs.length !== b.jobs.length) return false
  return a.jobs.every((job, index) => {
    const next = b.jobs[index]
    return job.id === next.id && job.target === next.target && job.baseCommand === next.baseCommand &&
      job.instructionPreset === next.instructionPreset && job.customPrompt === next.customPrompt &&
      job.status === next.status && job.paused === next.paused && job.createdAt === next.createdAt &&
      job.startedAt === next.startedAt && job.endedAt === next.endedAt &&
      job.runId === next.runId && job.error === next.error && job.position === next.position
  })
}

function previewTarget(target: string) {
  return /^[\w./:@%+\-=]+$/.test(target) ? target : `'${target.replaceAll("'", "'\\''")}'`
}

function previewCommand(baseCommand: string, target: string) {
  const value = previewTarget(target)
  if (baseCommand.includes('{target}')) return baseCommand.replaceAll('{target}', value)
  const command = baseCommand.trimEnd()
  if (/(?:^|\s)(?:--target|-t)$/.test(command)) return command + ' ' + value
  if (command.endsWith('--target=')) return command + value
  return command + ' --target ' + value
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    cache: 'no-store',
    ...init,
    headers: init?.body ? { 'Content-Type': 'application/json', ...init.headers } : init?.headers,
  })
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`)
  return body as T
}

function targetsFromText(text: string) {
  return text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function targetsFromCSV(text: string) {
  const rows = Papa.parse<string[]>(text, { skipEmptyLines: true }).data
  if (!rows.length) return []
  const columns = rows[0].map(s => s.toLowerCase().trim())
  const index = columns.findIndex(s => ['target', 'targets', 'url', 'domain', 'path', 'repository'].includes(s))
  const values = index < 0 ? rows : rows.slice(1)
  return values.map(row => String(row[index < 0 ? 0 : index] || '').trim()).filter(Boolean)
}

function label(status: string) {
  return status.charAt(0).toUpperCase() + status.slice(1).replaceAll('_', ' ')
}

function time(iso: string | null) {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

function useQueue() {
  const [queue, setQueue] = useState<QueueState | null>(null)
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const fetching = useRef(false)
  const revision = useRef(0)
  const applyQueue = useCallback((next: QueueState) => {
    revision.current++
    setQueue(previous => sameQueue(previous, next) ? previous : next)
  }, [])
  const refresh = useCallback(async (visible = false) => {
    if (fetching.current) return
    fetching.current = true
    const requestRevision = revision.current
    if (visible) setRefreshing(true)
    try {
      const next = await api<QueueState>('/api/queue')
      if (requestRevision === revision.current) {
        setQueue(previous => sameQueue(previous, next) ? previous : next)
        setError('')
      }
    } catch (cause) {
      if (requestRevision === revision.current)
        setError(cause instanceof Error ? cause.message : 'Could not read the queue.')
    } finally {
      fetching.current = false
      if (visible) setRefreshing(false)
    }
  }, [])
  useEffect(() => {
    refresh()
    const timer = window.setInterval(() => { if (!document.hidden) refresh() }, 3000)
    return () => window.clearInterval(timer)
  }, [refresh])
  return { queue, setQueue: applyQueue, error, refresh, refreshing }
}

function Job({ job, queuedIndex, totalQueued, onAction, busy }: {
  job: QueueJob
  queuedIndex: number
  totalQueued: number
  busy: string
  onAction: (job: QueueJob, action: 'top' | 'up' | 'down' | 'remove') => Promise<void>
}) {
  const queued = job.status === 'queued'
  const busyHere = busy === job.id
  return <div className="launch-job" data-status={job.status}>
    <div className="launch-job-icon" aria-hidden>{queued ? String(queuedIndex + 1).padStart(2, '0') :
      job.paused ? <PauseCircle size={17} /> : active.has(job.status) ? <LoaderCircle size={17} className="spin" /> :
      job.status === 'completed' ? <Check size={17} /> : <X size={17} />}</div>
    <div className="launch-job-main">
      <strong title={job.target}>{job.target}</strong>
      <span>{queued ? 'Waiting in queue' : (job.startedAt ? `Started ${time(job.startedAt)}` : `Added ${time(job.createdAt)}`)}
        {job.endedAt && ` · Ended ${time(job.endedAt)}`}</span>
      {job.baseCommand && <code className="launch-job-command" title={job.baseCommand}>{job.baseCommand}</code>}
      {(job.instructionPreset || job.customPrompt) && <span className="launch-job-instructions">
        {job.instructionPreset ? instructionLabels[job.instructionPreset] : 'Custom instructions'}
        {job.instructionPreset && job.customPrompt ? ' · Custom instructions' : ''}
      </span>}
      {job.error && <span className="launch-job-error" role="alert">{job.error}</span>}
    </div>
    <span className="launch-job-status" data-status={job.paused ? 'paused' : job.status}><i className="dot" />
      {job.paused ? 'Paused' : label(job.status)}</span>
    {queued ? <div className="launch-actions">
      <button type="button" className="action square" disabled={busyHere || queuedIndex === 0} title="Move to top"
        aria-label={`Move ${job.target} to top`} onClick={() => onAction(job, 'top')}><ArrowUpToLine size={15} /></button>
      <button type="button" className="action square" disabled={busyHere || queuedIndex === 0} title="Move up"
        aria-label={`Move ${job.target} up`} onClick={() => onAction(job, 'up')}><ArrowUp size={15} /></button>
      <button type="button" className="action square" disabled={busyHere || queuedIndex === totalQueued - 1} title="Move down"
        aria-label={`Move ${job.target} down`} onClick={() => onAction(job, 'down')}><ArrowDown size={15} /></button>
      <button type="button" className="action square launch-danger" disabled={busyHere} title="Remove from queue"
        aria-label={`Remove ${job.target} from queue`} onClick={() => onAction(job, 'remove')}><Trash2 size={15} /></button>
    </div> : job.runId ? <a className="action launch-open" href={runHref(job.runId, active.has(job.status) ? 'logs' : 'findings')}>
      Open run <ChevronRight size={15} />
    </a> : null}
  </div>
}

export function Launch({ directory, onChange }: { directory: string, onChange: () => void }) {
  const { queue, setQueue, error, refresh, refreshing } = useQueue()
  const [input, setInput] = useState('')
  const [baseCommand, setBaseCommand] = useState(() => {
    const saved = localStorage.getItem(baseCommandStorageKey)
    if (saved !== null) return saved
    const previous = localStorage.getItem(previousBaseCommandStorageKey)
    return previous && previous !== 'strix -n' ? previous : defaultBaseCommand
  })
  const [instructionPreset, setInstructionPreset] = useState<InstructionPreset>('')
  const [customPrompt, setCustomPrompt] = useState('')
  const [importError, setImportError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [busy, setBusy] = useState('')
  const [dragging, setDragging] = useState(false)
  const [queuedPage, setQueuedPage] = useState(1)
  const [activePage, setActivePage] = useState(1)
  const [recentPage, setRecentPage] = useState(1)
  const file = useRef<HTMLInputElement>(null)
  const targets = useMemo(() => targetsFromText(input), [input])
  const { queued, inProgress, recent } = useMemo(() => {
    const jobs = queue?.jobs ?? []
    return {
      queued: jobs.filter(job => job.status === 'queued').sort((a, b) =>
        (a.position ?? 0) - (b.position ?? 0)),
      inProgress: jobs.filter(job => active.has(job.status)),
      recent: jobs.filter(job => done.has(job.status)).sort((a, b) =>
        (b.endedAt || b.createdAt).localeCompare(a.endedAt || a.createdAt)),
    }
  }, [queue])
  const waitingPage = pageFor(queuedPage, queued.length)
  const runningPage = pageFor(activePage, inProgress.length)
  const historyPage = pageFor(recentPage, recent.length)
  useEffect(() => {
    setQueuedPage(page => pageFor(page, queued.length))
    setActivePage(page => pageFor(page, inProgress.length))
    setRecentPage(page => pageFor(page, recent.length))
  }, [queued.length, inProgress.length, recent.length])

  async function importFile(selected?: File) {
    if (!selected) return
    setImportError('')
    try {
      const content = await selected.text()
      const imported = selected.name.toLowerCase().endsWith('.csv') ? targetsFromCSV(content) : targetsFromText(content)
      if (!imported.length) throw new Error('This file has no targets.')
      setInput(previous => [previous.trim(), ...imported].filter(Boolean).join('\n'))
      setNotice(`Added ${imported.length} ${imported.length === 1 ? 'target' : 'targets'} from ${selected.name}.`)
    } catch (cause) {
      setImportError(cause instanceof Error ? cause.message : 'Could not read this file.')
    }
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    void importFile(event.target.files?.[0])
    event.target.value = ''
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    void importFile(event.dataTransfer.files?.[0])
  }

  async function submit() {
    if (!targets.length || !baseCommand.trim() || submitting) return
    setSubmitting(true)
    setActionError('')
    setNotice('')
    try {
      const response = await api<QueueState>('/api/jobs', {
        method: 'POST', body: JSON.stringify({ targets, baseCommand: baseCommand.trim(),
          instructionPreset, customPrompt: customPrompt.trim() }),
      })
      const count = targets.length
      setQueue(response)
      setNotice(`${count} ${count === 1 ? 'target was' : 'targets were'} added to the queue.`)
      setInput('')
      setInstructionPreset('')
      setCustomPrompt('')
      onChange()
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Could not queue these targets.')
    } finally { setSubmitting(false) }
  }

  async function jobAction(job: QueueJob, action: 'top' | 'up' | 'down' | 'remove') {
    setBusy(job.id)
    setActionError('')
    try {
      const current = queued.findIndex(item => item.id === job.id)
      const next = action === 'top' ? 0 : action === 'up' ? current - 1 : current + 1
      const response = await api<QueueState>('/api/jobs/' + encodeURIComponent(job.id),
        action === 'remove' ? { method: 'DELETE' } : {
          method: 'PATCH', body: JSON.stringify({ toIndex: next }),
        })
      setQueue(response)
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Could not update this job.')
    } finally { setBusy('') }
  }

  return <div className="launch-page">
    <div className="launch-heading">
      <div><h1>New scans</h1><p>Queue targets for Strix to scan.</p></div>
      <a className="action" href="#/settings">Queue settings <ChevronRight size={15} /></a>
    </div>
    <section className="card launch-compose" aria-labelledby="launch-title">
      <div className="launch-section-heading">
        <div><h2 id="launch-title">Targets</h2><p>One domain, URL, or local path per line.</p></div>
        <span>{targets.length} {targets.length === 1 ? 'target' : 'targets'}</span>
      </div>
      <div className={'launch-drop' + (dragging ? ' is-dragging' : '')}
        onDragOver={event => { event.preventDefault(); setDragging(true) }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false) }}
        onDrop={onDrop}>
        <textarea aria-label="Targets" value={input} onChange={event => setInput(event.target.value)}
          placeholder={'example.org\nhttps://app.example.org\n/home/user/project'} spellCheck={false} rows={7} />
        <div className="launch-input-footer">
          <span>Paste targets or drop a text or CSV file here</span>
          <input ref={file} type="file" accept=".txt,.csv,text/plain,text/csv" onChange={onFileChange} hidden />
          <button type="button" className="action" onClick={() => file.current?.click()}><FileUp size={15} />Import list</button>
        </div>
      </div>
      <div className="launch-instructions">
        <div className="launch-section-heading">
          <div><h2 id="launch-instructions-title">Instructions for Strix</h2>
            <p>Applied to every target in this batch when its scan starts. You can use a preset, custom instructions, or both.</p></div>
        </div>
        <label htmlFor="launch-instruction-preset">Agent instruction preset</label>
        <UiSelect id="launch-instruction-preset" ariaLabel="Agent instruction preset"
          value={instructionPreset} onValueChange={value => setInstructionPreset(value as InstructionPreset)}
          options={Object.entries(instructionLabels).map(([value, label]) => ({ value, label }))} />
        <label htmlFor="launch-custom-prompt">Custom instructions</label>
        <textarea id="launch-custom-prompt" className="form-control" value={customPrompt}
          onChange={event => setCustomPrompt(event.target.value)} rows={4} maxLength={16_384}
          placeholder="Optional instructions for this scan…" />
        <p className="launch-instruction-hint">The preset asks Strix to limit agent use; it does not change queue concurrency. Leave both fields empty for Strix defaults.</p>
      </div>
      <div className="launch-command">
        <label htmlFor="launch-base-command">Base command</label>
        <input id="launch-base-command" type="text" className="form-control" spellCheck={false}
          value={baseCommand} onChange={event => {
            setBaseCommand(event.target.value)
            localStorage.setItem(baseCommandStorageKey, event.target.value)
          }} />
        <p>Use a Strix command that writes results into the selected <code>strix_runs</code> folder. Put <code>{'{target}'}</code> where the target belongs. A command ending in <code>--target</code> receives the target there; otherwise <code>--target</code> is appended.</p>
        <p>Use interactive <code>strix</code> to send more instructions while the scan runs. Headless <code>strix -n</code> accepts launch instructions only.</p>
        {!!baseCommand.trim() && !!targets.length && <div className="launch-command-preview">
          <span>Preview for the first target</span>
          <code>{previewCommand(baseCommand.trim(), targets[0])}</code>
        </div>}
      </div>
      <div className="launch-compose-bottom">
        <span>Runs use the parent of <code>{directory.split(/[\\/]/).pop() || 'strix_runs'}</code> as their working directory.</span>
        <button type="button" className="action launch-primary" disabled={!targets.length || !baseCommand.trim() || submitting} onClick={submit}>
          {submitting ? <LoaderCircle size={16} className="spin" /> : <Play size={16} />}
          {submitting ? 'Adding…' : `Queue ${targets.length || ''} ${targets.length === 1 ? 'scan' : 'scans'}`.replace('  ', ' ')}
        </button>
      </div>
      {importError && <p className="launch-alert" role="alert">{importError}</p>}
      {notice && <p className="launch-success" role="status">{notice}</p>}
    </section>

    <section className="launch-queue" aria-labelledby="queue-title">
      <div className="launch-section-heading launch-queue-heading">
        <div><h2 id="queue-title">Queue</h2>
          <p>{queue?.worker.running ? `Worker active · PID ${queue.worker.pid}` : 'Worker offline'}
            {queue && ` · ${inProgress.length} active · launches follow scan completion`}</p></div>
        <button className="action square" aria-label="Refresh queue" title="Refresh queue" disabled={refreshing}
          onClick={() => refresh(true)}><RefreshCw size={16} className={refreshing ? 'spin' : ''} /></button>
      </div>
      {actionError && <p className="launch-alert" role="alert">{actionError}</p>}
      {error && <p className="launch-alert" role="alert">{error}</p>}
      {!!queued.length && queue?.safety?.blocked && <div className="launch-wait-note" role="status">
        <PauseCircle size={18} />
        <div><strong>Waiting for scan handoff</strong>
          <p>The next Kitty window opens after active Strix processes close. Processes tied to Completed scans close automatically.</p>
          {!!queue.safety.activeRuns.length && <div className="inline">
            {queue.safety.activeRuns.map((run, index) => run.id ?
              <a key={run.id + index} href={runHref(run.id, 'logs')}>
                {run.target || run.id} · {label(run.status)}
              </a> : <span key={index}>{run.target || 'Strix process'} · {label(run.status)}</span>)}
          </div>}
          {queue.safety.reason && <small>{queue.safety.reason}</small>}
        </div>
      </div>}
      {!queue ? <div className="card launch-placeholder">Loading queue…</div> : <>
        {inProgress.length > 0 && <div className="launch-group">
          <h3>In progress <span>{inProgress.length}</span></h3>
          <div className="card launch-list">{inProgress.slice((runningPage - 1) * queuePageSize, runningPage * queuePageSize)
            .map(job => <Job key={job.id} job={job} queuedIndex={-1} totalQueued={queued.length}
              onAction={jobAction} busy={busy} />)}
            <QueuePager name="active scans" total={inProgress.length} page={runningPage} change={setActivePage} />
          </div>
        </div>}
        <div className="launch-group">
          <h3>Waiting <span>{queued.length}</span></h3>
          {queued.length ? <div className="card launch-list">
            {queued.slice((waitingPage - 1) * queuePageSize, waitingPage * queuePageSize)
              .map((job, index) => <Job key={job.id} job={job}
                queuedIndex={(waitingPage - 1) * queuePageSize + index} totalQueued={queued.length}
                onAction={jobAction} busy={busy} />)}
            <QueuePager name="waiting targets" total={queued.length} page={waitingPage} change={setQueuedPage} />
          </div> :
            <div className="card launch-placeholder">No targets waiting. Add one above to start a run.</div>}
        </div>
        {recent.length > 0 && <div className="launch-group">
          <h3>Recent <span>{recent.length}</span></h3>
          <div className="card launch-list">{recent.slice((historyPage - 1) * queuePageSize, historyPage * queuePageSize)
            .map(job => <Job key={job.id} job={job} queuedIndex={-1} totalQueued={queued.length}
              onAction={jobAction} busy={busy} />)}
            <QueuePager name="recent scans" total={recent.length} page={historyPage} change={setRecentPage} />
          </div>
        </div>}
      </>}
    </section>
  </div>
}

export function QueueSettings() {
  const { queue, setQueue, error } = useQueue()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [message, setMessage] = useState('')
  const running = queue?.jobs.filter(job => active.has(job.status)).length ?? 0
  const waiting = queue?.jobs.filter(job => job.status === 'queued').length ?? 0
  async function updateLimit(value: number) {
    if (!Number.isInteger(value) || value < 1 || value > 16) return
    setSaving(true)
    setSaveError('')
    setMessage('')
    try {
      setQueue(await api<QueueState>('/api/settings', { method: 'PATCH', body: JSON.stringify({ maxConcurrent: value }) }))
      setMessage('Concurrency limit saved.')
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : 'Could not save the limit.')
    } finally { setSaving(false) }
  }
  return <section className="card launch-settings" aria-labelledby="launch-settings-title">
    <div className="launch-section-heading">
      <div><h2 id="launch-settings-title">Scan queue</h2><p>Queued scans wait until no Strix run is active in this directory.</p></div>
      <a href="#/launch" className="action">View queue <ChevronRight size={15} /></a>
    </div>
    <div className="launch-settings-row">
      <label htmlFor="launch-concurrency"><strong>Maximum simultaneous runs</strong><small>Saved ceiling. The active-scan safety check currently starts only one queued scan at a time.</small></label>
      <UiSelect id="launch-concurrency" ariaLabel="Maximum simultaneous runs" disabled={!queue || saving}
        value={String(queue?.maxConcurrent ?? 1)} onValueChange={value => void updateLimit(Number(value))}
        options={Array.from({ length: 16 }, (_, index) => {
          const number = index + 1
          return { value: String(number), label: `${number} ${number === 1 ? 'run' : 'runs'}` }
        })} />
    </div>
    <div className="launch-settings-row"><span><strong>Queue worker</strong>
      <small>{queue?.worker.running ? `Running as process ${queue.worker.pid}` : 'Offline'}</small></span>
      <span>{running} active · {waiting} waiting</span>
    </div>
    {saveError && <p className="launch-alert" role="alert">{saveError}</p>}
    {error && <p className="launch-alert" role="alert">{error}</p>}
    {message && <p className="launch-success" role="status">{message}</p>}
  </section>
}
