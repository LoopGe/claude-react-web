// The right-hand activity panel for the shown session (wide viewports).
// One tab strip on top: pinned tabs (icon-only) on the left, ordinary tabs,
// then `+`, which opens every page and the recently closed tabs. There is no
// activity rail; the show/hide toggle sits at the right end of the app header
// (SidePanelToggle). Tabs come from the per-session resource pane store:
// side-panel pages (`crw-resource://page/<kind>`) and resource tabs (file /
// diff / task / subagent / upload …) share one strip, one identity rule and
// one persistence key. Decision record: .agents/notes/implemented/
// architecture/2026-12-07-single-session-group-with-side-panel.md.

import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import type { SessionInfo } from '../types'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { pageResource, parseBrowserResource, parsePageResource, parsePluginPageResource, parseUploadResource, resourceDescription, type SidePanelPage } from '../../shared/resource-address'
import { useResourcePaneStore } from '../resources/context'
import { ResourceBody, TabGlyph } from '../resources/ResourceModal'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useSlidingLens } from '../hooks/useSlidingLens'
import { resourceTabLabels } from '../resources/tab-labels'
import type { ClosedTab, ResourceTab } from '../resources/tab-store'
import { IconChevronDown, IconDownload, IconGlobe, IconPin, IconPinOff, IconPlus, IconRotateCcw, IconX } from '../components/icons/ToolIcons'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { useOptionalWsHub } from '../hooks/useWsHub'
import { terminalBindingKey } from '../constants/storageKeys'
import { removeLocal } from '../storage/access'
import { ContextTabRing } from './context/ContextTabRing'
import { BrowserBody, ContextPage, FilesPage, OverviewPage, TeamPage, prefetchBrowserBody, prefetchDockPages, prefetchSidePage } from './lazy-pages'
import { newBrowserTabAddress } from './browser/browser-tab'
import { useBrowserTabTitles } from './browser/tab-titles'
import { isChatOwnedPage, pluginSlotKey, registerPageSlot, setShownDockPage, type DockSlotKey } from './page-slots'
import { pluginPageIcon, useSidePluginPages, type SidePluginPage } from './plugin-pages'
import { useLocalizedText } from '../i18n/localizedText'
import { useT, type TFunction } from '../i18n/useT'
import type { LocalizedText } from '../../shared/app-plugins/localized-text'
import { useExitPresence } from '../hooks/useExitPresence'
import { ADD_MENU_GROUPS, FIXED_PAGES, PAGE_LABELS, REOPEN_TAB_COMBO, pageIcon } from './pages'
import { RunningBadge } from './RunningBadge'
import { TeamAttentionBadge } from './TeamAttentionBadge'
import { useRunningCount } from './useRunningCount'
import { formatCombo } from '../utils/format-combo'

/** Matches the CSS width transition (--motion-duration-moderate). */
const SIDE_PANEL_EXIT_MS = 240
import {
  SIDE_PANEL_MAX_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  fitSidePanelWidth,
} from './useSidePanelLayout'

/** Width of the workspace row the panel shares with the chat. The drawn
 *  width shrinks against it so the conversation keeps its minimum. */
function useRowWidth(aside: HTMLElement | null): number | null {
  const [rowWidth, setRowWidth] = useState<number | null>(null)
  useEffect(() => {
    const row = aside?.parentElement
    if (!row || typeof ResizeObserver === 'undefined') return
    const measure = () => setRowWidth(row.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [aside])
  return rowWidth
}

/** How many recently closed tabs the `+` menu lists. */
const ADD_MENU_CLOSED = 5

export interface SidePanelProps {
  session: SessionInfo | null
  /** Owning session's resolved transcript detail mode. */
  transcriptDetail?: TranscriptDetailMode
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Stored panel width (one width shared by every page). */
  width: number
  resizing: boolean
  onResizeStart: (e: React.MouseEvent, drawnWidth: number) => void
  onResizeKeyDown: (e: React.KeyboardEvent, drawnWidth: number) => void
  onResizeReset: () => void
  /** All sessions (including sidebar-hidden team members) for the Team page
   *  member roster. Absent in embedders/tests → the current session only. */
  sessions?: SessionInfo[]
  /** Open another session (Team page member rows + "Back to lead"). */
  onSelectSession?: (id: string) => void
}

export function SidePanel(props: SidePanelProps) {
  const { session, transcriptDetail, open, onOpenChange } = props
  const t = useT('chat')
  const store = useResourcePaneStore()
  const sessionId = session?.id ?? null
  const getSnapshot = useCallback(
    () => (sessionId ? store.getState(sessionId) : null),
    [store, sessionId],
  )
  const state = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
  const [asideEl, setAsideEl] = useState<HTMLElement | null>(null)

  // `expanded` is the store's "reveal" request (set by every open()): the dock
  // answers it by opening, then clears it so the next open() reveals again.
  const expanded = state?.expanded ?? false
  useEffect(() => {
    if (!sessionId || !expanded) return
    onOpenChange(true)
    store.setExpanded(sessionId, false)
  }, [sessionId, expanded, onOpenChange, store])

  // Every session's panel keeps a pinned overview page (older layouts stored
  // it unpinned; ensureLeading pins it in place).
  const overviewPinned =
    state?.tabs.some((tab) => tab.pinned && parsePageResource(tab.address) === 'overview') ?? true
  useEffect(() => {
    if (!sessionId || overviewPinned) return
    store.ensureLeading(sessionId, pageResource('overview'))
  }, [sessionId, overviewPinned, store])

  // Close keeps the body shown until the width transition ends; the aside
  // itself never unmounts (the page slots live in it).
  const presence = useExitPresence(open, SIDE_PANEL_EXIT_MS)

  // One width for every page (switching tabs never resizes the panel),
  // shrunk so the conversation keeps its minimum. A drag starts from the
  // DRAWN width.
  const pluginPages = useSidePluginPages()
  const rowWidth = useRowWidth(asideEl)
  const width = fitSidePanelWidth(props.width, rowWidth)

  return (
    <>
      {session && state && (
        // Always mounted, exactly like the left sidebar: closing animates the
        // drawn width to 0 (the chat column grows in step) instead of
        // unmounting or hiding. This keeps the page slots — and the panels the
        // Chat portals into them, the terminal's xterm included — alive.
        <aside
          ref={setAsideEl}
          className="side-panel"
          data-state={open ? 'open' : 'closed'}
          style={{ width: open ? width : 0 }}
          inert={!open}
          aria-hidden={!open}
          aria-label={t('sidePanel.aria')}
        >
          <div
            className={`side-panel-resizer${props.resizing ? ' dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={t('sidePanel.resizeAria')}
            aria-valuemin={SIDE_PANEL_MIN_WIDTH}
            aria-valuemax={SIDE_PANEL_MAX_WIDTH}
            aria-valuenow={width}
            tabIndex={0}
            onMouseDown={(e) => props.onResizeStart(e, width)}
            onKeyDown={(e) => props.onResizeKeyDown(e, width)}
            onDoubleClick={props.onResizeReset}
            title={t('sidePanel.resizeTitle')}
          />
          {/* Always mounted: the Chat-owned page slots inside must outlive
              hiding the panel and switching pages. Dock-rendered bodies
              (overview, files, resources) still mount only while shown. */}
          <div className="side-main">
            <SidePanelTabs
              session={session}
              transcriptDetail={transcriptDetail}
              tabs={state.tabs}
              activeTabId={state.activeTabId}
              closed={state.closed}
              shown={presence.shouldRender}
              pluginPages={pluginPages}
              sessions={props.sessions}
              onSelectSession={props.onSelectSession}
            />
          </div>
        </aside>
      )}
    </>
  )
}

/** How a tab presents: its label and leading icon. Pages use the page table,
 *  plugin pages their manifest title/icon (the plugin id while the plugin
 *  is not loaded), a browser tab its observed page title, resources the
 *  address-derived label. The lookup context is built once per render by
 *  SidePanelTabs so a new tab kind does not widen this signature again. */
interface TabViewContext {
  pluginByAddress: ReadonlyMap<string, SidePluginPage>
  browserTitles: ReadonlyMap<string, string>
  text: (value: LocalizedText) => string | undefined
  t: TFunction<'chat'>
}

function tabView(
  address: string,
  fallback: string,
  ctx: TabViewContext,
): { label: string; icon: React.ReactNode } {
  const page = parsePageResource(address)
  if (page) return { label: ctx.t(PAGE_LABELS[page]), icon: pageIcon(page) }
  const pluginRef = parsePluginPageResource(address)
  if (pluginRef) {
    const plugin = ctx.pluginByAddress.get(address)
    return {
      label: (plugin && ctx.text(plugin.title)) || pluginRef.panelId,
      icon: pluginPageIcon(plugin?.icon),
    }
  }
  if (parseBrowserResource(address)) {
    return {
      label: ctx.browserTitles.get(address) || ctx.t('sidePanel.page.browser'),
      icon: <IconGlobe size={14} />,
    }
  }
  return { label: fallback, icon: <TabGlyph address={address} /> }
}

/** Slot key of a Chat-owned tab (host page or plugin page), else null. */
function slotKeyOf(address: string): DockSlotKey | null {
  const page = parsePageResource(address)
  if (isChatOwnedPage(page)) return page
  const pluginRef = parsePluginPageResource(address)
  return pluginRef ? pluginSlotKey(pluginRef.pluginId, pluginRef.panelId) : null
}

type MenuState =
  | { kind: 'add'; x: number; y: number }
  | { kind: 'tabs'; x: number; y: number }
  | { kind: 'tab'; tabId: string; x: number; y: number }

function SidePanelTabs({
  session,
  transcriptDetail,
  tabs,
  activeTabId,
  closed,
  shown,
  pluginPages,
  sessions,
  onSelectSession,
}: {
  session: SessionInfo
  transcriptDetail?: TranscriptDetailMode
  tabs: ResourceTab[]
  activeTabId: string | null
  closed: ClosedTab[]
  /** The panel is on screen (false while hidden or after its exit). */
  shown: boolean
  /** Enabled plugins' `session.side` panels (the `+` menu's plugin group). */
  pluginPages: SidePluginPage[]
  sessions?: SessionInfo[]
  onSelectSession?: (id: string) => void
}) {
  const t = useT('chat')
  const text = useLocalizedText()
  const browserTitles = useBrowserTabTitles()
  const pluginByAddress = useMemo(
    () => new Map(pluginPages.map((p) => [p.address, p] as const)),
    [pluginPages],
  )
  const viewCtx: TabViewContext = { pluginByAddress, browserTitles, text, t }
  const [menu, setMenu] = useState<MenuState | null>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const switchRef = useRef<HTMLButtonElement>(null)
  const sideTabsRef = useRef<HTMLDivElement>(null)
  const { lensRef: sideLensRef, ready: sideLensReady } = useSlidingLens(sideTabsRef, '.side-tab.on', 2, 4)
  const runningCount = useRunningCount(session.id)
  const store = useResourcePaneStore()
  const hub = useOptionalWsHub()
  // Closing a terminal tab terminates its running shell (same effect as the
  // old header kill), so a live process asks first. Non-running terminal tabs
  // close immediately like any other tab.
  const [pendingTerminalClose, setPendingTerminalClose] = useState<string | null>(null)
  const baseId = useId()
  const panelId = `${baseId}-panel`
  // The tab body is the side panel's page-level scroller. Inner panels
  // (Git / Tasks / Search / Settings / previews) already attach this overlay;
  // the outer body used to keep the native bar, which is the one scrollbar a
  // side-panel tab could show in the browser's own style. `respectHiddenOverflow`
  // pairs with the `.side-body:has(> .side-page-slot:not([hidden]))` rule below:
  // a docked page fills the body and scrolls internally, so the body's few-px
  // slot-rounding overflow must not grow a stray thumb.
  const setBodyScroller = useOverlayScrollbar({ autoHide: 'leave', respectHiddenOverflow: true })
  const tabIdOf = (id: string) => `${baseId}-tab-${id}`
  const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]
  const labels = resourceTabLabels(tabs)

  // Tab ids are unique app-wide, so a document lookup finds the chip (and
  // keeps this callable from the menu builders that run during render).
  const focusChip = (tabId: string) =>
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-side-tab="${CSS.escape(tabId)}"]`)?.focus()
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

  const requestCloseTab = (tabId: string) => {
    const tab = tabs.find((t) => t.id === tabId)
    if (tab && parsePageResource(tab.address) === 'terminal' && session.terminalRunning) {
      setPendingTerminalClose(tabId)
      return
    }
    closeTab(tabId)
  }

  const confirmTerminalClose = () => {
    const tabId = pendingTerminalClose
    setPendingTerminalClose(null)
    if (!tabId) return
    hub?.send({ kind: 'terminal-close', sessionId: session.id })
    removeLocal(terminalBindingKey(session.id))
    closeTab(tabId)
  }

  const activeAddress = active?.address
  const activeSlot = activeAddress ? slotKeyOf(activeAddress) : null
  const shownSlot = shown ? activeSlot : null
  useEffect(() => {
    setShownDockPage(shownSlot)
  }, [shownSlot])
  useEffect(() => () => setShownDockPage(null), [])

  // One slot per open Chat-owned tab (host pages and plugin pages), in strip
  // order. A plugin page whose plugin is not loaded keeps an empty slot,
  // which says "Not available" until the plugin comes back or the tab closes.
  const slotKeys = useMemo(() => {
    const out: DockSlotKey[] = []
    for (const tab of tabs) {
      const key = slotKeyOf(tab.address)
      if (key && !out.includes(key)) out.push(key)
    }
    return out
  }, [tabs])

  const openPage = (p: SidePanelPage) => {
    store.open(session.id, pageResource(p))
  }

  // Every activation opens ANOTHER browser tab (fresh uid) — unlike the
  // one-per-kind pages above, browser tabs coexist side by side.
  const openBrowserTab = () => {
    store.open(session.id, newBrowserTabAddress(session.id))
  }

  const reopen = (index: number) => {
    const result = store.reopenClosed(session.id, index)
    if (result.status !== 'none') focusChip(result.tabId)
  }

  const closedLabels = resourceTabLabels(closed.map((entry, i) => ({ id: `closed-${i}`, ...entry })))

  /** The `+` menu: every page (grouped), then the recently closed tabs. */
  const addMenuItems = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = []
    for (const group of ADD_MENU_GROUPS) {
      if (items.length > 0) items.push({ label: '' })
      for (const p of group) {
        items.push({
          label: t(PAGE_LABELS[p]),
          icon: pageIcon(p),
          description:
            p === 'tasks' && runningCount > 0
              ? t.plural('sidePanel.runningCount', runningCount, { count: runningCount })
              : undefined,
          onClick: () => openPage(p),
        })
      }
      // The browser joins the search/terminal group without being a
      // page kind (it is a multi-instance resource protocol).
      if ((group as readonly SidePanelPage[]).includes('terminal')) {
        items.push({
          label: t('sidePanel.page.browser'),
          icon: <IconGlobe size={14} />,
          onClick: openBrowserTab,
        })
      }
    }
    if (pluginPages.length > 0) {
      items.push({ label: '' })
      for (const p of pluginPages) {
        items.push({
          label: text(p.title) || p.panelId,
          icon: pluginPageIcon(p.icon),
          onClick: () => {
            store.open(session.id, p.address)
          },
        })
      }
    }
    const recent = closed.slice(0, ADD_MENU_CLOSED)
    if (recent.length > 0) {
      items.push({ label: '' })
      items.push({ label: t('sidePanel.recentlyClosed'), disabled: true })
      recent.forEach((entry, i) => {
        const view = tabView(entry.address, closedLabels[i], viewCtx)
        items.push({ label: view.label, icon: view.icon, onClick: () => reopen(i) })
      })
    }
    return items
  }

  /** The switch-tab dropdown: every open tab in strip order, active one checked. */
  const tabsMenuItems = (): ContextMenuItem[] =>
    tabs.map((tab, index) => {
      const view = tabView(tab.address, labels[index], viewCtx)
      return {
        label: view.label,
        icon: view.icon,
        checked: tab.id === active.id,
        onClick: () => {
          store.focus(session.id, tab.id)
          focusChip(tab.id)
        },
      }
    })

  /** Right-click menu of one tab: pin / unpin, close, reopen closed. */
  const tabMenuItems = (tabId: string): ContextMenuItem[] => {
    const tab = tabs.find((t) => t.id === tabId)
    if (!tab) return []
    const tabPage = parsePageResource(tab.address)
    const fixed = tabPage !== null && FIXED_PAGES.has(tabPage)
    const items: ContextMenuItem[] = []
    if (!fixed) {
      items.push(
        tab.pinned
          ? { label: t('sidePanel.unpinTab'), icon: <IconPinOff size={14} />, onClick: () => store.setPinned(session.id, tab.id, false) }
          : { label: t('sidePanel.pinTab'), icon: <IconPin size={14} />, onClick: () => store.setPinned(session.id, tab.id, true) },
      )
    }
    if (!tab.pinned) {
      items.push({ label: t('sidePanel.closeTabMenu'), icon: <IconX size={14} />, onClick: () => requestCloseTab(tab.id) })
    }
    if (closed.length > 0) {
      if (items.length > 0) items.push({ label: '' })
      items.push({
        label: t('sidePanel.reopenClosedTab', { combo: formatCombo(REOPEN_TAB_COMBO) }),
        icon: <IconRotateCcw size={14} />,
        onClick: () => reopen(0),
      })
    }
    return items
  }

  const openAddMenu = () => {
    const rect = addRef.current?.getBoundingClientRect()
    if (!rect) return
    const next = menu?.kind === 'add' ? null : { kind: 'add' as const, x: rect.left, y: rect.bottom + 4 }
    if (next) prefetchDockPages()
    setMenu(next)
  }

  const openTabsMenu = () => {
    const rect = switchRef.current?.getBoundingClientRect()
    if (!rect) return
    setMenu((current) => (current?.kind === 'tabs' ? null : { kind: 'tabs', x: rect.left, y: rect.bottom + 4 }))
  }

  const onTabContextMenu = (event: ReactMouseEvent, tabId: string) => {
    event.preventDefault()
    setMenu({ kind: 'tab', tabId, x: event.clientX, y: event.clientY })
  }

  if (!active) return null
  const page = parsePageResource(active.address)
  const navigation = store.getNavigation(active.id)
  // The one per-tab header action left: Download for an upload (durable
  // content route). File-preview actions (open-with, open in system browser)
  // live in the preview body's own top bar.
  const upload = active.kind === 'upload' ? parseUploadResource(active.address) : null

  return (
    <>
      <div className="side-tabs-row">
      <div ref={sideTabsRef} className="side-tabs" role="tablist" aria-label={t('sidePanel.tabsAria')} onKeyDown={onKeyDown}>
        <span
          ref={sideLensRef}
          className="side-tab-lens"
          data-ready={sideLensReady ? 'true' : undefined}
          aria-hidden
        />
        {tabs.map((tab, index) => {
          const selected = tab.id === active.id
          const tabPage = parsePageResource(tab.address)
          const pinned = Boolean(tab.pinned)
          const { label, icon: glyph } = tabView(tab.address, labels[index], viewCtx)
          const named = tabPage !== null || tab.kind === 'plugin' || tab.kind === 'browser'
          const warmTabChunk = () => {
            if (tabPage) prefetchSidePage(tabPage)
            else if (parseBrowserResource(tab.address)) prefetchBrowserBody()
          }
          return (
            <div
              key={tab.id}
              role="presentation"
              className={`side-tab${selected ? ' on' : ''}${pinned ? ' pinned' : ''}`}
              onContextMenu={(event) => onTabContextMenu(event, tab.id)}
            >
              <button
                type="button"
                role="tab"
                id={tabIdOf(tab.id)}
                aria-controls={panelId}
                aria-selected={selected}
                aria-label={pinned ? label : undefined}
                tabIndex={selected ? 0 : -1}
                data-side-tab={tab.id}
                className="side-tab-label"
                title={named ? label : resourceDescription(tab.address)}
                onClick={() => store.focus(session.id, tab.id)}
                onPointerEnter={warmTabChunk}
                onFocus={warmTabChunk}
              >
                {glyph}
                {tabPage === 'context' && <ContextTabRing sessionId={session.id} />}
                {!pinned && <span className="side-tab-text">{label}</span>}
                {tabPage === 'tasks' && <RunningBadge sessionId={session.id} className="side-tab-badge" />}
                {tabPage === 'team' && (
                  <TeamAttentionBadge rootId={session.team?.rootId ?? session.id} className="side-tab-badge" />
                )}
              </button>
              {!pinned && (
                <button
                  type="button"
                  className="side-tab-close"
                  aria-label={t('sidePanel.closeTab', { label })}
                  onClick={() => requestCloseTab(tab.id)}
                >
                  <IconX size={12} />
                </button>
              )}
            </div>
          )
        })}
      </div>
        <button
          type="button"
          ref={addRef}
          className={`side-tab-add${menu?.kind === 'add' ? ' on' : ''}`}
          aria-label={t('sidePanel.newTab')}
          aria-haspopup="menu"
          aria-expanded={menu?.kind === 'add'}
          title={t('sidePanel.newTab')}
          onClick={openAddMenu}
        >
          <IconPlus size={14} />
        </button>
        <button
          type="button"
          ref={switchRef}
          className={`side-tab-switch${menu?.kind === 'tabs' ? ' on' : ''}`}
          aria-label={t('sidePanel.switchTab')}
          aria-haspopup="menu"
          aria-expanded={menu?.kind === 'tabs'}
          title={t('sidePanel.switchTab')}
          onClick={openTabsMenu}
        >
          <IconChevronDown size={14} />
        </button>
      {pendingTerminalClose && (
        <ConfirmDialog
          title={t('terminal.closeRunningTitle')}
          message={t('terminal.closeRunningMessage')}
          confirmLabel={t('terminal.closeRunningConfirm')}
          destructive
          onConfirm={confirmTerminalClose}
          onCancel={() => setPendingTerminalClose(null)}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={
            menu.kind === 'add'
              ? addMenuItems()
              : menu.kind === 'tabs'
                ? tabsMenuItems()
                : tabMenuItems(menu.tabId)
          }
          onClose={() => setMenu(null)}
          triggerRef={menu.kind === 'add' ? addRef : menu.kind === 'tabs' ? switchRef : undefined}
          autoFocus={menu.kind === 'add' || menu.kind === 'tabs'}
          nonPrimary={menu.kind === 'tab' ? 'ignore' : 'close'}
        />
      )}
      {upload && (
        <div className="side-tab-actions">
          <a
            className="btn btn-icon-sm"
            href={`/api/uploads/${encodeURIComponent(upload.id)}/content?download=1`}
            download={upload.name}
            aria-label={t('sidePanel.downloadFile')}
            title={t('sidePanel.downloadFile')}
          >
            <IconDownload />
          </a>
        </div>
      )}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={tabIdOf(active.id)} className="side-body" ref={setBodyScroller}>
        {/* The shown session's Chat portals its own panels into these. Every
            open page keeps its slot; only the active one is visible. */}
        {slotKeys.map((key) => (
          <PageSlot key={key} slot={key} hidden={key !== activeSlot} />
        ))}
        {/* Browser tabs stay mounted like the Chat-owned slots (hidden, not
            unmounted): a live page must survive switching tabs or collapsing
            the panel. Deliberate deviation from the remount-on-switch rule
            the other resource bodies follow — a page reload per switch would
            make the feature useless. */}
        {tabs
          .filter((tab) => tab.kind === 'browser')
          .map((tab) => {
            const params = store.getNavigation(tab.id)?.params
            return (
              <div
                key={tab.id}
                className="side-browser-slot"
                hidden={tab.id !== active.id || !shown}
              >
                <Suspense fallback={null}>
                  <BrowserBody
                    tab={tab}
                    session={session}
                    initialUrl={typeof params?.url === 'string' ? params.url : undefined}
                  />
                </Suspense>
              </div>
            )
          })}
        {!shown || activeSlot !== null ? null : (
          <Suspense fallback={null}>
            {page === 'overview' ? (
              <OverviewPage session={session} />
            ) : page === 'context' ? (
              <ContextPage key={session.id} session={session} />
            ) : page === 'files' ? (
              <FilesPage session={session} />
            ) : page === 'team' ? (
              <TeamPage
                key={session.id}
                session={session}
                sessions={sessions ?? [session]}
                onSelectSession={onSelectSession}
              />
            ) : active.kind === 'browser' ? null : (
              // Keyed per tab so a tab switch remounts the wrapper and replays
              // the enter fade (the body inside is per-kind anyway).
              <div key={active.id} className="side-resource file-viewer-body">
                <ResourceBody
                  tab={active}
                  params={navigation?.params}
                  revision={navigation?.revision ?? 0}
                  cwd={session.cwd}
                  transcriptDetail={transcriptDetail}
                />
              </div>
            )}
          </Suspense>
        )}
      </div>
    </>
  )
}

/** Empty mount point a Chat-owned page portals into (see page-slots.ts).
 *  The ref callback is stable per page so a re-render does not
 *  unregister/re-register the slot. */
function PageSlot({ slot, hidden }: { slot: DockSlotKey; hidden: boolean }) {
  const ref = useCallback((el: HTMLDivElement | null) => registerPageSlot(slot, el), [slot])
  return <div className="side-page-slot" data-side-page={slot} hidden={hidden} ref={ref} />
}

