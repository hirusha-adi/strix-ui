import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowUp, ChevronDown, Download, FileText } from 'lucide-react'
import {
  displayValue, fileUrl, hasFile, parseJSON, record, runHref, titleCase, useText,
  type Finding, type RecordData, type Run,
} from './model'
import { Empty, Loading, Markdown, Severity, Stamp } from './shared'

export const reportPath = 'penetration_test_report.md'
const findingsPath = 'vulnerabilities.json'

function Outline({ article }: { article: HTMLElement }) {
  const [active, setActive] = useState(0)
  const [mobileOpen, setMobileOpen] = useState(false)
  const sections = useMemo(() => Array.from(article.querySelectorAll<HTMLElement>('.prose h1,.prose h2')), [article])
  useEffect(() => {
    if (!sections.length) return
    const onScroll = () => setActive(Math.max(0, sections.findLastIndex(h => h.getBoundingClientRect().top < 100)))
    window.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => window.removeEventListener('scroll', onScroll)
  }, [sections])
  if (!sections.length) return null
  return <nav className="card outline" aria-label="On this page">
    <strong>On this page</strong>
    <button className="outline-toggle" type="button" aria-expanded={mobileOpen}
      onClick={() => setMobileOpen(!mobileOpen)}>On this page <ChevronDown size={16} /></button>
    <div className="outline-items" data-open={mobileOpen}>
      {sections.map((heading, i) =>
        <button key={i} aria-current={active === i ? 'location' : undefined}
          onClick={() => { heading.scrollIntoView({ block: 'start' }); setMobileOpen(false) }}>
          {i === 0 && heading.tagName === 'H1' ? 'Overview' : heading.textContent}
        </button>)}
      <button className="return-top" onClick={() => { window.scrollTo(0, 0); setMobileOpen(false) }}><ArrowUp size={14} />Back to top</button>
    </div>
  </nav>
}

function Reader({ run, path, children, finding, revisions }: {
  run: Run; path: string; children: ReactNode; finding?: Finding; revisions?: RecordData[]
}) {
  const [article, setArticle] = useState<HTMLElement | null>(null)
  return <div className="reader">
    {article && <Outline article={article} />}
    <article className="card document-view" ref={setArticle}>
      <div className="doc-toolbar">
        <a className="inline" href={runHref(run.id, 'files', path)}><FileText size={16} />{path}</a>
        <a className="action" href={fileUrl(run.id, path, true)} download><Download size={16} />Download</a>
      </div>
      {finding && <div className="finding-meta">
        <Severity value={finding.severity} />
        {finding.cvss != null && <b>CVSS {finding.cvss.toFixed(1)}</b>}
        {finding.cwe && <b>{finding.cwe}</b>}
        {finding.confidence && <span>{titleCase(finding.confidence)} confidence</span>}
        {finding.fixEffort && <span>{titleCase(finding.fixEffort)} fix effort</span>}
        <code>{finding.id}</code><Stamp time={finding.timestamp} />
      </div>}
      {children}
      {!!revisions?.length && <RevisionHistory events={revisions} />}
    </article>
  </div>
}

function RevisionHistory({ events }: { events: RecordData[] }) {
  return <section className="revision-history" aria-labelledby="revision-title">
    <h2 id="revision-title">Revision history <span>{events.length}</span></h2>
    <p>Updates recorded by Strix for this finding. Earlier field values appear only when Strix saved them.</p>
    <ol>{[...events].reverse().map((event, index) => {
      const timestamp = String(event.timestamp || '')
      const parsed = new Date(timestamp.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/, '$1T$2Z'))
      const fields = Array.isArray(event.fields) ? event.fields.map(String) : []
      const dropped = Array.isArray(event.dropped_fields) ? event.dropped_fields.map(String) : []
      return <li key={timestamp + index}>
        <div className="revision-heading"><strong>{Number.isNaN(parsed.getTime()) ? timestamp || 'Recorded update' : parsed.toLocaleString()}</strong>
          {!!event.agent_name && <span>{String(event.agent_name)}</span>}</div>
        {!!event.reason && <p>{String(event.reason)}</p>}
        {!!fields.length && <div className="revision-fields"><b>Updated</b>{fields.map((field, i) =>
          <code key={field + i}>{field}</code>)}</div>}
        {!!dropped.length && <div className="revision-fields"><b>Removed</b>{dropped.map((field, i) =>
          <code key={field + i}>{field}</code>)}</div>}
        {(event.previous_severity != null || event.previous_cvss != null) && <small>
          Previous{event.previous_severity != null && ` severity ${String(event.previous_severity)}`}
          {event.previous_cvss != null && ` · CVSS ${String(event.previous_cvss)}`}
        </small>}
      </li>
    })}</ol>
  </section>
}

function StructuredDocument({ data, title }: { data: RecordData; title: string }) {
  return <div className="prose">
    <h1>{title}</h1>
    {Object.entries(data).map(([key, value]) =>
      value != null && value !== '' && key !== 'title' &&
      !['update_history', 'history', 'revisions'].includes(key) && <section key={key}>
        <h2>{titleCase(key)}</h2>
        {typeof value === 'object' || key.endsWith('_code')
          ? <pre>{displayValue(value)}</pre> : <p>{displayValue(value)}</p>}
      </section>)}
  </div>
}

export function Report({ run }: { run: Run }) {
  const markdown = hasFile(run, reportPath)
  const path = markdown ? reportPath : 'run.json'
  const { text, error } = useText(run, path)
  const results = useMemo(() => markdown ? {} : record(record(parseJSON(text)).scan_results), [markdown, text])
  if (!error && text === null) return <Loading />
  if (error || (!markdown && !Object.keys(results).length)) return <Empty title="No final report yet">
    {run.status === 'running' && <span>This scan is still running.</span>}
    <a href={runHref(run.id)}>View findings</a>
  </Empty>
  return <Reader run={run} path={path} key={path}>
    {markdown ? <Markdown>{text || ''}</Markdown> :
      <StructuredDocument title="Scan results" data={results} />}
  </Reader>
}

export function FindingDetail({ run, id }: { run: Run; id: string }) {
  const finding = run.findings.find(f => f.id === id)
  const path = 'vulnerabilities/' + id + '.md'
  const source = hasFile(run, path) ? path : hasFile(run, findingsPath) ? findingsPath : 'vulnerabilities.csv'
  const { text, error } = useText(run, source)
  const { text: revisionText } = useText(run, source !== findingsPath && hasFile(run, findingsPath) ? findingsPath : undefined)
  if (!finding || error) return <Empty title="Finding unavailable"><a href={runHref(run.id)}>All findings in this run</a></Empty>
  if (text === null) return <Loading />
  const json = parseJSON(source === findingsPath ? text : revisionText)
  const entries = Array.isArray(json) ? json : record(json).vulnerabilities
  const item = Array.isArray(entries) &&
    (entries.find(row => row?.id === id) || entries[run.findings.indexOf(finding)])
  const raw = record(item)
  const history = raw.update_history ?? raw.history ?? raw.revisions
  const revisions = Array.isArray(history) ? history.map(record).filter(event => Object.keys(event).length) : []
  let body: ReactNode
  if (source === path) {
    body = <Markdown>{text}</Markdown>
  } else {
    body = <StructuredDocument title={finding.title} data={record(item || finding)} />
  }
  return <Reader run={run} key={id} path={source} finding={finding} revisions={revisions}>{body}</Reader>
}
