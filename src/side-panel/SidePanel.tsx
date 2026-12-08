// The right-hand activity panel for the shown session (wide viewports).
// Layout: an activity rail (always visible) + the panel itself (tab strip +
// active body). Tabs come from the per-session resource pane store: side-panel
// pages (`crw-resource://page/<kind>`) and resource tabs (file / diff / task /
// subagent / upload …) share one strip, one identity rule and one persistence
// key. Decision record: .agents/notes/implemented/architecture/
// 2026-12-07-single-session-group-with-side-panel.md.

import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { SessionInfo } from '../types'
import { pageResource, parseFileResource, parsePageResource, parseUploadResource, resourceDescription, type SidePanelPage } from '../../shared/resource-address'
import { useResourcePaneStore } from '../resources/context'
import { OpenInSystemBrowserButton, ResourceBody, TabGlyph } from '../resources/ResourceModal'
import { isHtmlFilePath } from '../../shared/open-path'
import { api } from '../hooks/useApi'
import { apiErrorToastOpts, useToast } from '../hooks/useToast'
import { formatError } from '../utils/format-error'
import { resourceTabLabels } from '../resources/tab-labels'
import type { ResourceTab } from '../resources/tab-store'
import { IconDownload, IconFolder, IconGitBranch, IconLayers, IconListTodo, IconMessageCircle, IconSearch, IconSettings, IconSidebar, IconTerminal, IconX } from '../components/icons/ToolIcons'
import { OverviewPage } from './OverviewPage'
import { FilesPage } from './FilesPage'
import { isChatOwnedPage, registerPageSlot, setShownDockPage, type ChatOwnedPage } from './page-slots'
import { runningItems } from './overview-data'
import { useSessionField } from '../session-store/selectors'
import { useExitPresence } from '../hooks/useExitPresence'

/** Matches the CSS exit animation (--motion-duration-base). */
const SIDE_PANEL_EXIT_MS = 180
import { SIDE_PANEL_MAX_WIDTH, SIDE_PANEL_MIN_WIDTH } from './useSidePanelLayout'

const PAGE_LABELS: Record<SidePanelPage, string> = {
  overview: 'Overview',
  git: 'Git',
  files: 'Files',
  'side-chat': 'Side chat',
  tasks: 'Tasks',
  search: 'Search',
  settings: 'Settings',
}
/** Pages that always keep a tab (no close button). */
const PINNED_PAGES: ReadonlySet<SidePanelPage> = new Set<SidePanelPage>(['overview'])

const RAIL: Array<{ page: SidePanelPage; label: string; icon: React.ReactNode }> = [
  { page: 'overview', label: 'Overview', icon: <IconLayers size={18} /> },
  { page: 'git', label: 'Git', icon: <IconGitBranch size={18} /> },
  { page: 'files', label: 'Files', icon: <IconFolder size={18} /> },
  { page: 'side-chat', label: 'Side chat', icon: <IconMessageCircle size={18} /> },
  { page: 'tasks', label: 'Tasks', icon: <IconListTodo size={18} /> },
  { page: 'search', label: 'Search', icon: <IconSearch size={18} /> },
  { page: 'settings', label: 'Settings', icon: <IconSettings size={18} /> },
]

export interface SidePanelProps {
  session: SessionInfo | null
  open: boolean
  onOpenChange: (open: boolean) => void
  width: number
  resizing: boolean
  onResizeStart: (e: React.MouseEvent) => void
  onResizeKeyDown: (e: React.KeyboardEvent) => void
  onResizeReset: () => void
  /** Lower terminal pane (the shown session's terminal portals into it). */
  terminalOpen: boolean
  terminalHeight: number
  terminalResizing: boolean
  onTerminalResizeStart: (e: React.MouseEvent) => void
  onToggleTerminal: () => void
}

export function SidePanel(props: SidePanelProps) {
  const { session, open, onOpenChange } = props
  const store = useResourcePaneStore()
  const sessionId = session?.id ?? null
  const getSnapshot = useCallback(
    () => (sessionId ? store.getState(sessionId) : null),
    [store, sessionId],
  )
  const state = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)

  // `expanded` is the store's "reveal" request (set by every open()): the dock
  // answers it by opening, then clears it so the next open() reveals again.
  const expanded = state?.expanded ?? false
  useEffect(() => {
    if (!sessionId || !expanded) return
    onOpenChange(true)
    store.setExpanded(sessionId, false)
  }, [sessionId, expanded, onOpenChange, store])

  // Every session's panel starts from the overview page.
  const hasOverview = state?.tabs.some((tab) => parsePageResource(tab.address) === 'overview') ?? true
  useEffect(() => {
    if (!sessionId || hasOverview) return
    store.ensureLeading(sessionId, pageResource('overview'))
  }, [sessionId, hasOverview, store])

  const activePage = (() => {
    if (!state) return null
    const active = state.tabs.find((tab) => tab.id === state.activeTabId)
    return active ? parsePageResource(active.address) : null
  })()

  // Close plays a short exit (slide + fade) before the panel hides; the aside
  // itself never unmounts (the terminal pane's slot lives in it).
  const presence = useExitPresence(open, SIDE_PANEL_EXIT_MS)

  const onRail = (page: SidePanelPage) => {
    if (!sessionId) return
    if (open && activePage === page) {
      onOpenChange(false)
      return
    }
    store.open(sessionId, pageResource(page))
    onOpenChange(true)
  }

  return (
    <>
      <nav className="side-rail" aria-label="Side panel">
        {RAIL.map((item) => {
          const on = open && activePage === item.page
          const badge = item.page === 'tasks' && sessionId ? <RunningBadge sessionId={sessionId} /> : null
          return (
            <button
              key={item.page}
              type="button"
              className={`side-rail-btn${on ? ' on' : ''}`}
              aria-label={item.label}
              aria-pressed={on}
              title={item.label}
              disabled={!sessionId}
              onClick={() => onRail(item.page)}
            >
              {item.icon}
              {badge}
            </button>
          )
        })}
        <div className="side-rail-spacer" />
        <button
          type="button"
          className={`side-rail-btn${props.terminalOpen ? ' on' : ''}`}
          aria-label={props.terminalOpen ? 'Hide terminal' : 'Show terminal'}
          aria-pressed={props.terminalOpen}
          title={`${props.terminalOpen ? 'Hide' : 'Show'} terminal (Ctrl+\`)`}
          disabled={!sessionId}
          onClick={props.onToggleTerminal}
        >
          <IconTerminal size={18} />
        </button>
        <button
          type="button"
          className={`side-rail-btn${open ? ' on' : ''}`}
          aria-label={open ? 'Hide side panel' : 'Show side panel'}
          aria-pressed={open}
          title={open ? 'Hide side panel' : 'Show side panel'}
          onClick={() => onOpenChange(!open)}
        >
          <IconSidebar size={18} />
        </button>
      </nav>
      {session && state && (
        // Kept mounted while hidden so the terminal pane's slot — and the
        // xterm the Chat portals into it — survives hiding the panel.
        <aside
          className="side-panel"
          hidden={!presence.shouldRender}
          data-state={presence.isExiting ? 'closing' : 'open'}
          style={{ width: props.width }}
          aria-label="Session side panel"
        >
          <div
            className={`side-panel-resizer${props.resizing ? ' dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize side panel"
            aria-valuemin={SIDE_PANEL_MIN_WIDTH}
            aria-valuemax={SIDE_PANEL_MAX_WIDTH}
            aria-valuenow={props.width}
            tabIndex={0}
            onMouseDown={props.onResizeStart}
            onKeyDown={props.onResizeKeyDown}
            onDoubleClick={props.onResizeReset}
            title="Drag to resize · double-click to reset"
          />
          {/* Always mounted: the Chat-owned page slots inside must outlive
              hiding the panel and switching pages. Dock-rendered bodies
              (overview, files, resources) still mount only while shown. */}
          <div className="side-main">
            <SidePanelTabs
              session={session}
              tabs={state.tabs}
              activeTabId={state.activeTabId}
              shown={presence.shouldRender}
            />
          </div>
          <div
            className="side-terminal"
            hidden={!props.terminalOpen}
            style={{ height: props.terminalHeight }}
          >
            <div
              className={`side-terminal-resizer${props.terminalResizing ? ' dragging' : ''}`}
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize terminal"
              onMouseDown={props.onTerminalResizeStart}
            />
            <TerminalSlot />
          </div>
        </aside>
      )}
    </>
  )
}

function tabLabel(tab: ResourceTab, fallback: string): string {
  const page = parsePageResource(tab.address)
  return page ? PAGE_LABELS[page] : fallback
}

function SidePanelTabs({
  session,
  tabs,
  activeTabId,
  shown,
}: {
  session: SessionInfo
  tabs: ResourceTab[]
  activeTabId: string | null
  /** The panel is on screen (false while hidden or after its exit). */
  shown: boolean
}) {
  const store = useResourcePaneStore()
  const tablistRef = useRef<HTMLDivElement>(null)
  const baseId = useId()
  const panelId = `${baseId}-panel`
  const tabIdOf = (id: string) => `${baseId}-tab-${id}`
  const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]
  const labels = resourceTabLabels(tabs)

  const focusChip = (tabId: string) =>
    requestAnimationFrame(() => {
      tablistRef.current
        ?.querySelector<HTMLElement>(`[data-side-tab="${CSS.escape(tabId)}"]`)
        ?.focus()
    })

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (!active) return
    event.preventDefault()
    const index = tabs.findIndex((tab) => tab.id === active.id)
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]
    store.focus(session.id, next.id)
    focusChip(next.id)
  }

  const closeTab = (tabId: string) => {
    store.close(session.id, tabId)
    const nextId = store.getState(session.id).activeTabId
    if (nextId) focusChip(nextId)
  }

  const activeAddress = active?.address
  const shownPage = shown && activeAddress ? parsePageResource(activeAddress) : null
  const shownSlot = isChatOwnedPage(shownPage) ? shownPage : null
  useEffect(() => {
    setShownDockPage(shownSlot)
  }, [shownSlot])
  useEffect(() => () => setShownDockPage(null), [])

  // One slot per open Chat-owned page tab, in strip order.
  const slotPages = useMemo(() => {
    const out: ChatOwnedPage[] = []
    for (const tab of tabs) {
      const p = parsePageResource(tab.address)
      if (isChatOwnedPage(p) && !out.includes(p)) out.push(p)
    }
    return out
  }, [tabs])

  if (!active) return null
  const page = parsePageResource(active.address)
  const navigation = store.getNavigation(active.id)
  // Per-tab header actions the modal host carried: Download for an upload
  // (durable content route) and Open in system browser for an HTML file.
  const upload = active.kind === 'upload' ? parseUploadResource(active.address) : null
  const filePath = active.kind === 'file' ? parseFileResource(active.address)?.path : undefined
  const browserPath = filePath && isHtmlFilePath(filePath) ? filePath : null

  return (
    <>
      <div className="side-tabs-row">
      <div className="side-tabs" role="tablist" aria-label="Side panel tabs" ref={tablistRef} onKeyDown={onKeyDown}>
        {tabs.map((tab, index) => {
          const selected = tab.id === active.id
          const tabPage = parsePageResource(tab.address)
          const closable = !(tabPage && PINNED_PAGES.has(tabPage))
          const label = tabLabel(tab, labels[index])
          return (
            <div key={tab.id} role="presentation" className={`side-tab${selected ? ' on' : ''}`}>
              <button
                type="button"
                role="tab"
                id={tabIdOf(tab.id)}
                aria-controls={panelId}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                data-side-tab={tab.id}
                className="side-tab-label"
                title={tabPage ? label : resourceDescription(tab.address)}
                onClick={() => store.focus(session.id, tab.id)}
              >
                {!tabPage && <TabGlyph address={tab.address} />}
                <span className="side-tab-text">{label}</span>
              </button>
              {closable && (
                <button
                  type="button"
                  className="side-tab-close"
                  aria-label={`Close ${label}`}
                  onClick={() => closeTab(tab.id)}
                >
                  <IconX size={11} />
                </button>
              )}
            </div>
          )
        })}
      </div>
      {(upload || browserPath) && (
        <div className="side-tab-actions">
          {browserPath && <BrowserAction path={browserPath} />}
          {upload && (
            <a
              className="btn btn-icon-sm"
              href={`/api/uploads/${encodeURIComponent(upload.id)}/content?download=1`}
              download={upload.name}
              aria-label="Download file"
              title="Download file"
            >
              <IconDownload />
            </a>
          )}
        </div>
      )}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={tabIdOf(active.id)} className="side-body">
        {/* The shown session's Chat portals its own panels into these. Every
            open page keeps its slot; only the active one is visible. */}
        {slotPages.map((p) => (
          <PageSlot key={p} page={p} hidden={p !== page} />
        ))}
        {!shown || isChatOwnedPage(page) ? null : page === 'overview' ? (
          <OverviewPage session={session} />
        ) : page === 'files' ? (
          <FilesPage session={session} />
        ) : (
          // Keyed per tab so a tab switch remounts the wrapper and replays
          // the enter fade (the body inside is per-kind anyway).
          <div key={active.id} className="side-resource file-viewer-body">
            <ResourceBody
              tab={active}
              params={navigation?.params}
              revision={navigation?.revision ?? 0}
              cwd={session.cwd}
            />
          </div>
        )}
      </div>
    </>
  )
}

/** Open an HTML preview in the system browser (local hosts only — the button
 *  itself hides when the open-path capability is absent). */
function BrowserAction({ path }: { path: string }) {
  const toast = useToast()
  const [pending, setPending] = useState(false)
  const open = (target: string) => {
    if (pending) return
    setPending(true)
    api
      .post('/open-path', { path: target, target: 'browser' })
      .catch((error: unknown) => {
        toast.error(`Couldn't open in system browser: ${formatError(error)}`, apiErrorToastOpts(error))
      })
      .finally(() => setPending(false))
  }
  return <OpenInSystemBrowserButton path={path} pending={pending} onOpen={open} />
}

/** Empty mount point a Chat-owned page portals into (see page-slots.ts).
 *  The ref callback is stable per page so a re-render does not
 *  unregister/re-register the slot. */
function PageSlot({ page, hidden }: { page: ChatOwnedPage; hidden: boolean }) {
  const ref = useCallback((el: HTMLDivElement | null) => registerPageSlot(page, el), [page])
  return <div className="side-page-slot" data-side-page={page} hidden={hidden} ref={ref} />
}

/** In-flight task / subagent count on the Tasks rail button. Its own
 *  component so task churn re-renders the badge, not the whole panel. */
function RunningBadge({ sessionId }: { sessionId: string }) {
  const tasks = useSessionField(sessionId, 'tasks')
  const subagents = useSessionField(sessionId, 'activeSubagents')
  const count = useMemo(() => runningItems(tasks, subagents).length, [tasks, subagents])
  if (count === 0) return null
  return (
    <span className="side-rail-badge" aria-label={`${count} running`}>
      {count > 9 ? '9+' : count}
    </span>
  )
}

/** Mount point for the shown session's terminal (portaled by its Chat). */
function TerminalSlot() {
  const ref = useCallback((el: HTMLDivElement | null) => registerPageSlot('terminal', el), [])
  return <div className="side-terminal-slot" ref={ref} />
}
