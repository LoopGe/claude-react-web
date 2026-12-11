// The per-session resource surface — a portal modal host
// (docs/resource-tabs-research.md §12; the host changed from a side pane to a
// modal after Phase 1 review: the only entry points are the Git/Worktree
// overlays, and a portal modal stacks ABOVE them — the Git panel keeps its
// filter/expanded rows/commit draft mounted behind the preview).
//
// The address/store/registry model is host-agnostic; only this shell is modal.
// Tabs are keyed by `(kind, address)` in the store and rendered as a chip strip;
// only the active tab mounts its body (so switching chips re-reads the file —
// bounded memory, since image payloads can be multi-MB). Closing the modal
// keeps the tabs (persisted per session); the app-header toggle
// (`ResourcePreviewButton`, beside "Uploaded files") reopens them, and a
// persisted session restores its tabs but never auto-opens. `visible` is
// Chat's panel visibility: a hidden/keep-alive-cached panel must neither leave
// its portal on screen nor keep `expanded` latched, so hiding the panel
// collapses the store.

import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  parseDiffResource,
  parseFileResource,
  parseUploadResource,
  resourceDescription,
  resourceTitle,
} from '../../shared/resource-address'
import type { FileReadResult } from '../../shared/read-file'
import { isHtmlFilePath } from '../../shared/open-path'
import { FilePreviewBody } from '../components/file-preview/FilePreviewBody'
import { OpenWithMenu } from '../components/file-preview/OpenWithMenu'
import { FileGlyph } from '../components/FileGlyph'
import { IconDownload, IconExternalLink, IconX } from '../components/icons/ToolIcons'
import { Overlay } from '../components/Overlay'
import { api } from '../hooks/useApi'
import { useOpenPathCapability } from '../hooks/useOpenPathCapability'
import { apiErrorToastOpts, useToast } from '../hooks/useToast'
import { formatError } from '../utils/format-error'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useResourcePaneStore, useResourceRegistry } from './context'
import { type ResourceParams, type ResourceTab, type ResourcePaneState } from './tab-store'
import { useResource } from './useResource'
import { ResourceDiffBody } from './ResourceDiffBody'
import { ResourceSnapshotDiffBody } from './ResourceSnapshotDiffBody'
import { ResourceTaskBody } from './ResourceTaskBody'
import { ResourceSubagentBody } from './ResourceSubagentBody'
import { ResourceTurnDiffBody } from './ResourceTurnDiffBody'
import { ResourceUploadBody } from './ResourceUploadBody'
import { ResourceLinkProvider } from './ResourceLinkContext'
import { measureResourceModalBodyHeight } from './resource-modal-measure'
import type { ResourcePaneStore } from './tab-store'
import { SidePanelDockContext } from '../side-panel/dock-context'
import { resourceTabLabels } from './tab-labels'
import { useT } from '../i18n/useT'
import { useSlidingLens } from '../hooks/useSlidingLens'

type ResourceModalProps = {
  sessionId: string
  cwd?: string
  visible: boolean
}

/** Renders nothing while the side-panel dock hosts resources (wide
 *  viewports); the modal is the narrow-viewport host. */
export function ResourceModal(props: ResourceModalProps) {
  const docked = useContext(SidePanelDockContext)
  return docked ? null : <ResourceModalHost {...props} />
}

function ResourceModalHost({
  sessionId,
  cwd,
  visible,
}: {
  sessionId: string
  /** Session working directory — forwarded to mirror-backed bodies so relative
   *  paths in agent transcripts resolve (tool-row open buttons / links). */
  cwd?: string
  /** False while the hosting Chat panel is hidden (keep-alive cache / switch). */
  visible: boolean
}) {
  const t = useT('resources')
  const store = useResourcePaneStore()
  const toast = useToast()
  const [browserPendingPaths, setBrowserPendingPaths] = useState<string[]>([])
  const getSnapshot = useCallback(() => store.getState(sessionId), [store, sessionId])
  const storeState = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
  // Side-panel pages (overview, …) share the per-session store but only the
  // dock can render them; the modal shows resource tabs alone.
  const state = useMemo<ResourcePaneState>(() => {
    // Plugin side pages are dock-only too (narrow viewports use the overlay).
    const dockOnly = (kind: string) => kind === 'page' || kind === 'plugin'
    if (!storeState.tabs.some((tab) => dockOnly(tab.kind))) return storeState
    return { ...storeState, tabs: storeState.tabs.filter((tab) => !dockOnly(tab.kind)) }
  }, [storeState])

  const open = visible && state.expanded

  // Hiding the panel must un-latch `expanded`, or returning to it would pop the
  // modal open. Unmount also collapses (panel eviction) — deferred by a
  // microtask so StrictMode's mount→cleanup→mount sequence cancels it.
  const liveRef = useRef(false)
  useEffect(() => {
    liveRef.current = true
    if (!visible) store.setExpanded(sessionId, false)
    return () => {
      liveRef.current = false
      queueMicrotask(() => {
        if (!liveRef.current) store.setExpanded(sessionId, false)
      })
    }
  }, [visible, store, sessionId])

  const close = useCallback(() => store.setExpanded(sessionId, false), [store, sessionId])

  const openInBrowser = (path: string) => {
    if (browserPendingPaths.includes(path)) return
    setBrowserPendingPaths((paths) => [...paths, path])
    api
      .post('/open-path', { path, target: 'browser' })
      .catch((error: unknown) => {
        toast.error(
          t('modal.openBrowserFailed', { error: formatError(error) }),
          apiErrorToastOpts(error),
        )
      })
      .finally(() => setBrowserPendingPaths((paths) => paths.filter((pendingPath) => pendingPath !== path)))
  }

  if (state.tabs.length === 0) return null
  const active = state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0]
  const activeFilePath = active.kind === 'file' ? parseFileResource(active.address)?.path : undefined
  const browserPath = activeFilePath && isHtmlFilePath(activeFilePath) ? activeFilePath : null
  // Upload tabs read bytes from the durable content route; the preview modal has
  // no other download affordance, so the header carries it (the former
  // UploadPreview's Download button, same `?download=1`).
  const activeUpload = active.kind === 'upload' ? parseUploadResource(active.address) : null
  const navigation = store.getNavigation(active.id)

  const labelOf = resourceTabLabels(state.tabs)

  return (
    <Overlay
        open={open}
        onClose={close}
        variant="modal"
        ariaLabel={t('modal.aria')}
        cardClassName="resource-modal"
        cardStyle={{ width: 760, maxWidth: '92vw' }}
        // Portal to <body>: the entry point is a per-panel overlay whose
        // backdrop-filter would otherwise become the containing block.
        portal
      >
        <ResourceModalSurface
          store={store}
          sessionId={sessionId}
          state={state}
          active={active}
          params={navigation?.params}
          revision={navigation?.revision ?? 0}
          labelOf={labelOf}
          cwd={cwd}
          filePath={activeFilePath ?? null}
          browserPath={browserPath}
          browserPending={browserPath != null && browserPendingPaths.includes(browserPath)}
          upload={activeUpload}
          onOpenInBrowser={openInBrowser}
          onClose={close}
        />
      </Overlay>
  )
}

/** The modal's chrome + body, rendered as Overlay's child so it MOUNTS AND
 *  UNMOUNTS with the open surface. The height-animation hook lives here, not in
 *  the always-mounted ResourceModal host: a hook in the host would never
 *  re-install its ResizeObserver on reopen (the host's refs go null while the
 *  Overlay is closed, but its effects do not re-run), and would carry a stale
 *  height baseline across open/close. Mounting with the surface gives a fresh
 *  baseline on every open (no tween on the open beat itself) and a live
 *  observer for async content growth. */
function ResourceModalSurface({
  store,
  sessionId,
  state,
  active,
  params,
  revision,
  labelOf,
  cwd,
  filePath,
  browserPath,
  browserPending,
  upload,
  onOpenInBrowser,
  onClose,
}: {
  store: ResourcePaneStore
  sessionId: string
  state: ResourcePaneState
  active: ResourceTab
  params?: ResourceParams
  revision: number
  labelOf: string[]
  cwd?: string
  /** Absolute path of the active file tab (drives the header's Open with
   *  menu); null for non-file tabs. */
  filePath: string | null
  browserPath: string | null
  browserPending: boolean
  /** Parsed active-tab upload (null = not an upload tab): drives the header's
   *  Download anchor on the durable content route. */
  upload: { id: string; name: string; size: number } | null
  onOpenInBrowser: (path: string) => void
  onClose: () => void
}) {
  const t = useT('resources')
  const tablistRef = useRef<HTMLDivElement>(null)
  const { lensRef: tabLensRef, ready: tabLensReady } = useSlidingLens(tablistRef, '.resource-tab-active')
  const baseId = useId()
  const panelId = `${baseId}-panel`
  const tabIdOf = (id: string) => `${baseId}-tab-${id}`

  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = contentRef.current
    const header = headerRef.current
    if (!body || !content || !header) return null
    return measureResourceModalBodyHeight(body, content, header)
  }, [])
  // The body's height tweens between content changes (tab switch, load landing,
  // source/preview toggle, image decode) instead of jumping. Keyed on the active
  // tab so a switch captures the start and animates; the observer on the content
  // wrapper covers async growth within a tab.
  const { captureHeight } = useAutoHeightTransition(bodyRef, active.id, {
    measureTargetHeight: measureBodyHeight,
    observe: contentRef,
  })

  const focusTab = useCallback((tabId: string) => {
    // A no-op focus (the already-active chip, or arrow wrap on a lone tab) must
    // not capture: store.focus early-returns, the hook key never changes, and a
    // pin nothing releases would strand the body at a fixed height.
    if (tabId === active.id) return
    captureHeight()
    store.focus(sessionId, tabId)
  }, [captureHeight, store, sessionId, active.id])

  const closeTab = (tabId: string) => {
    // Only closing the ACTIVE tab changes the body (and so the height); closing
    // a background chip leaves the active body untouched — capturing there would
    // strand a pin with no key change to release it.
    if (tabId === active.id) captureHeight()
    store.close(sessionId, tabId)
    // The clicked close button is about to unmount; move focus into the strip
    // so arrow navigation keeps working (WAI-ARIA tabs pattern).
    requestAnimationFrame(() => {
      const nextId = store.getState(sessionId).activeTabId
      if (!nextId) return
      tablistRef.current
        ?.querySelector<HTMLElement>(`[data-resource-tab="${CSS.escape(nextId)}"]`)
        ?.focus()
    })
  }

  // WAI-ARIA tabs: roving tabindex with manual activation — arrows move
  // selection + focus together, Tab leaves the strip.
  const handleTablistKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const index = state.tabs.findIndex((tab) => tab.id === active.id)
    const nextIndex =
      event.key === 'ArrowRight'
        ? (index + 1) % state.tabs.length
        : (index - 1 + state.tabs.length) % state.tabs.length
    const next = state.tabs[nextIndex]
    focusTab(next.id)
    requestAnimationFrame(() => {
      tablistRef.current
        ?.querySelector<HTMLElement>(`[data-resource-tab="${CSS.escape(next.id)}"]`)
        ?.focus()
    })
  }

  return (
    <>
      <div className="modal-header resource-modal-header" ref={headerRef}>
        <div
          className="resource-tabs"
          role="tablist"
          aria-label={t('modal.openResources')}
          ref={tablistRef}
          onKeyDown={handleTablistKeyDown}
        >
          <span
            className="resource-tabs-lens"
            ref={tabLensRef}
            data-ready={tabLensReady ? 'true' : undefined}
            aria-hidden="true"
          />
          {state.tabs.map((tab, index) => {
            const title = labelOf[index]
            const selected = tab.id === active.id
            return (
              <div
                key={tab.id}
                role="presentation"
                className={`resource-tab${selected ? ' resource-tab-active' : ''}`}
              >
                <button
                  type="button"
                  role="tab"
                  id={tabIdOf(tab.id)}
                  aria-controls={panelId}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  data-resource-tab={tab.id}
                  className="resource-tab-label"
                  title={resourceDescription(tab.address)}
                  onClick={() => focusTab(tab.id)}
                >
                  <TabGlyph address={tab.address} />
                  <span className="resource-tab-text">{title}</span>
                </button>
                <button
                  type="button"
                  className="resource-tab-close"
                  aria-label={t('modal.closeTab', { label: title })}
                  onClick={() => closeTab(tab.id)}
                >
                  <IconX size={11} />
                </button>
              </div>
            )
          })}
        </div>
        {filePath && <OpenWithMenu path={filePath} />}
        {browserPath && (
          <OpenInSystemBrowserButton
            path={browserPath}
            pending={browserPending}
            onOpen={onOpenInBrowser}
          />
        )}
        {upload && (
          <a
            className="btn btn-icon-sm"
            href={`/api/uploads/${encodeURIComponent(upload.id)}/content?download=1`}
            download={upload.name}
            aria-label={t('modal.download')}
            title={t('modal.download')}
          >
            <IconDownload />
          </a>
        )}
        <button type="button" className="btn btn-icon-sm" aria-label={t('action.close')} onClick={onClose}>
          <IconX />
        </button>
      </div>
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={tabIdOf(active.id)}
        className="modal-section file-viewer-body resource-modal-body"
        ref={bodyRef}
      >
        <div className="resource-modal-content" ref={contentRef}>
          <ResourceBody tab={active} params={params} revision={revision} cwd={cwd} />
        </div>
      </div>
    </>
  )
}

/** Decorative type mark on a tab chip — only kinds backed by a real file
 *  path (file / diff / upload) get one; task/agent/snapshot chips stay
 *  text-only. Bare FileGlyph: no tile, and unknown formats render nothing. */
export function TabGlyph({ address }: { address: string }) {
  const path =
    parseFileResource(address)?.path
    ?? parseDiffResource(address)?.path
    ?? parseUploadResource(address)?.name
  if (!path) return null
  return <FileGlyph path={path} bare />
}

export function OpenInSystemBrowserButton({
  path,
  pending,
  onOpen,
}: {
  path: string
  pending: boolean
  onOpen: (path: string) => void
}) {
  const t = useT('resources')
  const local = useOpenPathCapability()
  if (local !== true) return null

  return (
    <button
      type="button"
      className="btn btn-icon-sm"
      aria-label={t('modal.openInBrowser')}
      title={t('modal.openInBrowser')}
      disabled={pending}
      onClick={() => onOpen(path)}
    >
      <IconExternalLink />
    </button>
  )
}

export function ResourceBody({
  tab,
  params,
  revision,
  cwd,
}: {
  tab: ResourceTab
  params?: ResourceParams
  revision: number
  cwd?: string
}) {
  const t = useT('resources')
  switch (tab.kind) {
    case 'file':
      return <FileResourceBody address={tab.address} params={params} revision={revision} />
    case 'diff':
      return <ResourceDiffBody address={tab.address} />
    case 'snapshot-diff':
      return <ResourceSnapshotDiffBody address={tab.address} params={params} revision={revision} />
    case 'turn-diff':
      return <ResourceTurnDiffBody address={tab.address} params={params} revision={revision} />
    case 'task':
      return <ResourceTaskBody address={tab.address} cwd={cwd} />
    case 'subagent':
      return <ResourceSubagentBody address={tab.address} cwd={cwd} />
    // Keyed per address: switching between two upload tabs must reset the
    // body's internal state (image error hint, markdown source toggle).
    case 'upload':
      return <ResourceUploadBody key={tab.address} address={tab.address} />
    default:
      return <div className="hint">{t('modal.invalidAddress')}</div>
  }
}

function FileResourceBody({
  address,
  params,
  revision,
}: {
  address: string
  params?: ResourceParams
  revision: number
}) {
  const snapshot = useResource<FileReadResult>(address)
  const registry = useResourceRegistry()
  const parsed = parseFileResource(address)
  // Relative links inside a previewed Markdown file resolve from that file's
  // directory; a bare `#L10` targets the file itself.
  const dir = parsed ? parsed.path.split('/').slice(0, -1).join('/') || '/' : ''
  return (
    <ResourceLinkProvider sessionId={parsed?.sessionId} baseDir={dir} baseFile={parsed?.path}>
      <FilePreviewBody
      key={address}
      address={address}
      path={parsed?.path ?? null}
      title={resourceTitle(address)}
      data={snapshot.value ?? null}
      error={
        snapshot.status === 'failed'
          ? (snapshot.failure?.message ?? 'Failed to read this file.')
          : null
      }
      loading={snapshot.status === 'loading'}
      line={typeof params?.line === 'number' ? params.line : undefined}
      endLine={typeof params?.endLine === 'number' ? params.endLine : undefined}
      revision={revision}
      onReload={() => registry.refresh(address)}
      />
    </ResourceLinkProvider>
  )
}