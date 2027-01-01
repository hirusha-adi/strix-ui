import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowUp, Download, FileText } from 'lucide-react'
import {
  displayValue, fileUrl, hasFile, parseJSON, record, runHref, titleCase, useText,
  type Finding, type RecordData, type Run,
} from './model'
import { Empty, Loading, Markdown, Severity, Stamp } from './shared'

export const reportPath = 'penetration_test_report.md'
const findingsPath = 'vulnerabilities.json'

function Outline({ article }: { article: HTMLElement }) {
  const [active, setActive] = useState(0)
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
    {sections.map((heading, i) =>
      <button key={i} aria-current={active === i ? 'location' : undefined}
        onClick={() => heading.scrollIntoView({ block: 'start' })}>
        {i === 0 && heading.tagName === 'H1' ? 'Overview' : heading.textContent}
      </button>)}
    <button className="return-top" onClick={() => window.scrollTo(0, 0)}><ArrowUp size={14} />Back to top</button>
  </nav>
}

function Reader({ run, path, children, finding }: {
  run: Run; path: string; children: ReactNode; finding?: Finding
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
        <code>{finding.id}</code><Stamp time={finding.timestamp} />
      </div>}
      {children}
    </article>
  </div>
}

function StructuredDocument({ data, title }: { data: RecordData; title: string }) {
  return <div className="prose">
    <h1>{title}</h1>
    {Object.entries(data).map(([key, value]) =>
      value != null && value !== '' && key !== 'title' && <section key={key}>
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
  if (!finding || error) return <Empty title="Finding unavailable"><a href={runHref(run.id)}>All findings in this run</a></Empty>
  if (text === null) return <Loading />
  let body: ReactNode
  if (source === path) {
    body = <Markdown>{text}</Markdown>
  } else {
    const json = source === findingsPath ? parseJSON(text) : null
    const entries = Array.isArray(json) ? json : record(json).vulnerabilities
    const item = Array.isArray(entries) &&
      (entries.find(row => row?.id === id) || entries[run.findings.indexOf(finding)])
    body = <StructuredDocument title={finding.title} data={record(item || finding)} />
  }
  return <Reader run={run} key={id} path={source} finding={finding}>{body}</Reader>
}
