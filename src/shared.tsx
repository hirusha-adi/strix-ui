import { useEffect, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, ChevronLeft, ChevronRight,
  CircleCheck, CircleX, Copy, FileQuestion, Globe, LoaderCircle, Search, X,
} from 'lucide-react'
import { dateParts, distribution, runHref, target, titleCase, type Finding, type Route, type Run } from './model'

export function Markdown({ children }: { children: string }) {
  return <div className="prose">
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
      a: ({ children }) => <span className="md-link">{children}</span>,
      img: ({ alt }) => <span>{alt}</span>,
      table: ({ children }) => <div className="table-responsive"><table className="table">{children}</table></div>
    }}>{children}</ReactMarkdown>
  </div>
}

export function CopyButton({ text, label = 'Copy', iconOnly = false }: {
  text: string; label?: string; iconOnly?: boolean
}) {
  const [result, setResult] = useState('')
  useEffect(() => {
    if (!result) return
    const timeout = setTimeout(() => setResult(''), 1800)
    return () => clearTimeout(timeout)
  }, [result])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setResult('Copied')
    } catch { setResult('Copy failed') }
  }
  return <button className={'btn action' + (iconOnly ? ' square' : '')} type="button"
    title={result || label} aria-label={result || label} onClick={copy}>
    {result === 'Copied' ? <Check size={16} /> : result ? <X size={16} /> : <Copy size={16} />}
    {!iconOnly && (result || label)}
  </button>
}

export function Loading() {
  return <div className="loading" role="status"><LoaderCircle size={21} className="spin" />Loading…</div>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty">
    <FileQuestion size={28} strokeWidth={1.5} />
    <strong>{title}</strong>
    {children}
  </div>
}

export function Popover({ label, trigger, children, buttonClass = 'action' }: {
  label: string; trigger: ReactNode; children: ReactNode; buttonClass?: string
}) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        wrap.current?.querySelector('button')?.focus()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  return <div className="pop-anchor" ref={wrap}>
    <button className={buttonClass} aria-expanded={open} aria-label={label} title={label}
      onClick={() => setOpen(!open)}>{trigger}</button>
    {open && <section className="pop-panel card">{children}</section>}
  </div>
}

export function SearchBox({ placeholder, value, onChange }: {
  placeholder: string; value: string; onChange: (value: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const seek = (e: KeyboardEvent) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !/INPUT|TEXTAREA|SELECT/.test((e.target as Element)?.tagName)) {
        e.preventDefault()
        input.current?.focus()
      }
    }
    document.addEventListener('keydown', seek)
    return () => document.removeEventListener('keydown', seek)
  }, [])
  return <div className="search-field">
    <Search size={17} />
    <input className="form-control" ref={input} type="search" placeholder={placeholder} aria-label={placeholder}
      value={value} onChange={e => onChange(e.target.value)} onKeyDown={e => {
        if (e.key === 'Escape') { onChange(''); input.current?.blur() }
      }} />
    {value ? <button aria-label="Clear search" onClick={() => { onChange(''); input.current?.focus() }}><X size={15} /></button> : <kbd>/</kbd>}
  </div>
}

export function Filter({ label, icon, options, value, onChange }: {
  label: string; icon?: ReactNode; options: [string, string][]; value: string; onChange: (value: string) => void
}) {
  return <label className={'filter action' + (value ? ' has-value' : '')}>
    {icon}<span>{options.find(([id]) => id === value)?.[1] || label}</span><ChevronDown size={15} />
    <select aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">{label}</option>
      {options.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
    </select>
  </label>
}

export function SortHead({ name, route, children, defaultKey = '', className }: {
  name: string; route: Route; children: ReactNode; defaultKey?: string; className?: string
}) {
  const active = (route.params.get('sort') || defaultKey) === name
  const asc = route.params.get('order') === 'asc'
  const change = () => route.update({ sort: name, order: active ? asc ? 'desc' : 'asc' : name === 'target' ? 'asc' : 'desc' })
  const Icon = active ? asc ? ArrowUp : ArrowDown : ArrowUpDown
  return <th className={className} aria-sort={active ? asc ? 'ascending' : 'descending' : 'none'}>
    <button onClick={change}>{children}<Icon size={14} /></button>
  </th>
}

export function usePage<T>(route: Route, items: T[], label: string, limit = 20) {
  const count = items.length
  const pages = Math.max(1, Math.ceil(count / limit))
  const page = Math.min(pages, Math.max(1, Math.trunc(Number(route.params.get('page')) || 1)))
  const offset = (page - 1) * limit
  function jump(n: number) {
    route.update({ page: String(n) })
    document.querySelector('.toolbar')?.scrollIntoView({ block: 'start' })
  }
  const footer = <div className="list-footer">
    <span>{pages > 1 ? (offset + 1) + '–' + Math.min(offset + limit, count) + ' of ' : ''}{count} {label}{count === 1 ? '' : 's'}</span>
    {pages > 1 && <div className="inline">
      <button className="action square" disabled={page === 1} aria-label="Previous page" onClick={() => jump(page - 1)}><ChevronLeft size={16} /></button>
      <span>{page} / {pages}</span>
      <button className="action square" disabled={page === pages} aria-label="Next page" onClick={() => jump(page + 1)}><ChevronRight size={16} /></button>
    </div>}
  </div>
  return { visible: items.slice(offset, offset + limit), footer }
}

export function RunLabel({ run, href }: { run: Run; href?: string }) {
  return <a className="run-label" href={href || runHref(run.id)} title={run.targets.join(', ') || run.id}>
    <span className="globe"><Globe size={19} /></span>
    <div><strong>{target(run)}{run.targets.length > 1 && ' +' + (run.targets.length - 1)}</strong>
      <small>{run.id}</small></div>
  </a>
}

export function Stamp({ time }: { time: string | null }) {
  const [day, hour] = dateParts(time)
  return <time title={time ? new Date(time).toString() : undefined} dateTime={time || undefined}>
    {day}{hour && <span>{hour}</span>}
  </time>
}

export function Status({ value }: { value: string }) {
  return <span className="run-status" data-status={value}>
    {value === 'completed' ? <CircleCheck size={14} /> : value === 'failed' ? <CircleX size={14} /> : <i className="dot" />}
    {titleCase(value)}
  </span>
}

export function Severity({ value }: { value: string }) {
  return <span className="severity-tag" data-severity={value}><i className="dot" />{titleCase(value)}</span>
}

export function SeverityBar({ findings }: { findings: Finding[] }) {
  const groups = distribution(findings).filter(([, n]) => n)
  const desc = groups.map(([s, n]) => n + ' ' + s).join(', ') || 'No findings'
  return <div className="severity-bar" role="img" title={desc} aria-label={desc}>
    {groups.map(([s, n]) => <i key={s} data-severity={s} style={{ flexGrow: n }} />)}
  </div>
}
