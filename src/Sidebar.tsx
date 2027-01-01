import { useEffect, useState } from 'react'
import {
  ArrowLeftToLine, BookOpen, ChevronDown, CircleCheck, FileText, Folder,
  History, PanelLeftOpen, Play, ScanLine, Settings, ShieldAlert, X,
} from 'lucide-react'
import { openRunHref, target, type Index } from './model'
import { CopyButton, Popover } from './shared'
import './sidebar.css'

export const pages = [
  { id: 'runs', label: 'Scan runs', icon: ScanLine },
  { id: 'launch', label: 'New scan', icon: Play },
  { id: 'findings', label: 'Findings', icon: ShieldAlert },
  { id: 'reports', label: 'Reports', icon: FileText },
]

export function Sidebar({ data, current, runId }: { data?: Index; current: string; runId?: string }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('sidebar') === 'hidden')
  const [open, setOpen] = useState(false)
  const toggle = () => {
    setCollapsed(!collapsed)
    localStorage.setItem('sidebar', collapsed ? 'shown' : 'hidden')
  }
  useEffect(() => {
    const close = () => setOpen(false)
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    window.addEventListener('hashchange', close)
    document.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('hashchange', close)
      document.removeEventListener('keydown', escape)
    }
  }, [])
  const live = data?.runs.filter(run => run.status === 'running') ?? []
  const recent = data?.runs.filter(run => run.status !== 'running').slice(0, 6) ?? []
  return <>
    <div className="mobile-bar">
      <a href="#/runs" className="brand"><img src="/strix.svg" alt="" />Strix</a>
      <button aria-label="Open navigation" aria-expanded={open} aria-controls="mobile-sidebar"
        onClick={() => setOpen(true)}><PanelLeftOpen size={18} /></button>
    </div>
    {collapsed && <button aria-label="Show sidebar" className="open-sidebar" onClick={toggle}><PanelLeftOpen size={18} /></button>}
    {open && <button className="sidebar-overlay" aria-label="Close overlay" onClick={() => setOpen(false)} />}
    <aside id="mobile-sidebar" className="sidebar" data-collapsed={collapsed} data-open={open}
      onClick={event => { if ((event.target as Element).closest('a')) setOpen(false) }}>
      <div className="side-brand">
        <a href="#/runs" className="brand"><img src="/strix.svg" alt="" />Strix</a>
        <span>Local</span>
        <button className="fold-sidebar" onClick={toggle} title="Hide sidebar" aria-label="Hide sidebar"><ArrowLeftToLine size={16} /></button>
        <button className="close-sidebar" onClick={() => setOpen(false)} aria-label="Close navigation"><X size={18} /></button>
      </div>
      <nav aria-label="Main" className="side-nav">
        {pages.map(({ id, label, icon: Icon }) =>
          <a key={id} href={'#/' + id} aria-current={current === id && !runId ? 'page' : undefined}>
            <Icon size={16} />{label}
          </a>)}
      </nav>
      <div className="side-runs">
        {live.length > 0 && <>
          <h2>Running <span>{live.length}</span></h2>
          {live.map(run => <a key={run.id} href={openRunHref(run)} title={run.id}
            aria-current={runId === run.id ? 'page' : undefined}>
            <i className="dot" /><span>{target(run)}</span>
          </a>)}
        </>}
        {recent.length > 0 && <>
          <h2>Past runs</h2>
          {recent.map(run => <a key={run.id} href={openRunHref(run)} title={run.id}
            aria-current={runId === run.id ? 'page' : undefined}>
            {run.status === 'completed' ? <CircleCheck size={15} /> : <History size={15} />}
            <span>{target(run)}</span>
          </a>)}
        </>}
      </div>
      <div className="side-foot">
        <a href="#/api" aria-current={current === 'api' ? 'page' : undefined}><BookOpen size={16} />Local API</a>
        <a href="#/settings" aria-current={current === 'settings' ? 'page' : undefined}><Settings size={16} />Settings</a>
        {data && <Popover label="Scan directory" buttonClass="folder-button"
          trigger={<><Folder size={16} /><span>{data.directory.split(/[\\/]/).pop() || '/'}</span><ChevronDown size={14} /></>}>
          <strong>Scan directory</strong>
          <code>{data.directory}</code>
          <CopyButton text={data.directory} label="Copy path" />
        </Popover>}
      </div>
    </aside>
  </>
}
