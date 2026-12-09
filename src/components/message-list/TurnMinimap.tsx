// Desktop-only turn rail in the transcript's left gutter.
//
// The rail is INDEX-proportional, not a scrollbar: one marker per turn (evenly
// bucketed past MAX_TICKS), mapped against the WHOLE session outline so the
// shape survives a partially loaded window. Loaded turns are solid and jump
// locally; outline-only turns are faint and page history in through Chat's
// `handleOutlineJump` before landing. Hovering floats a preview card beside the
// rail; the card is portalled to <body> because fixed descendants of the app's
// transformed panes are otherwise trapped by their containing block.

import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'

import { useLocale, useT } from '../../i18n/useT'
import { summarizeTurnResult } from '../../../shared/turn-summary'
import { formatRelativeFromMsLocalized } from '../../utils/format'
import type { PinnedMessageRow } from '../../utils/outline-merge'
import {
  bucketOfOrdinal, bucketTurns, buildMarkers, markerPosition, pointerToTurnIndex, turnSelectionKey,
  type TurnMarker,
} from './turn-minimap-model'
import { useTurnNav, type TurnNavValue } from './turn-nav-context'

const MIN_TURNS = 2
const MIN_GUTTER_PX = 40
const MIN_PANE_WIDTH_PX = 560
/** Matches the rail's CSS breakpoint: below this the nav is display-hidden. */
const MD_BREAKPOINT_PX = 768
const MARKER_STEP_PX = 9
const PREVIEW_WIDTH_PX = 264
const PREVIEW_GAP_PX = 10
const TITLE_PREVIEW_MAX_CHARS = 80
const RESPONSE_PREVIEW_MAX_CHARS = 120
const VIEWPORT_EDGE_PX = 12
const PREVIEW_ESTIMATE_BASE_PX = 40
const PREVIEW_ESTIMATE_NEIGHBOUR_PX = 17
const PREVIEW_ESTIMATE_RESPONSE_PX = 36
const PREVIEW_ESTIMATE_HINT_PX = 18
const PREVIEW_ESTIMATE_META_PX = 18
/** Delay before the card first opens; movement retargets without restarting. */
const HOVER_INTENT_MS = 150
const CLOSE_DELAY_MS = 120
const FISHEYE_W = [26, 20, 15, 12]
const REST_W = 10
const UNLOADED_W = 8

export interface TurnMinimapProps {
  scroller: HTMLElement | null
  firstItemIndex: number
  bottomInset: number
  onNavigate: (row: PinnedMessageRow) => void
}

/** Whether the hosting edge has free space between the pane edge and the
 *  content column. Rows carry the reading inset as padding, so the first
 *  mounted row's computed padding-left is the authoritative gutter width. */
function hasSafeGutter(scroller: HTMLElement): boolean {
  if (window.innerWidth < MD_BREAKPOINT_PX) return false
  if (scroller.clientWidth < MIN_PANE_WIDTH_PX) return false
  const row = scroller.querySelector<HTMLElement>('[data-message-id]')
  if (!row) return false
  const inset = Number.parseFloat(getComputedStyle(row).paddingLeft)
  return Number.isFinite(inset) && inset >= MIN_GUTTER_PX
}

interface LoadedStart {
  index: number
  ordinal: number
}

/** The turn whose start row is the last one at or above `displayIndex` — a
 *  long reply keeps its turn lit after its prompt has scrolled away. */
function ordinalForDisplayIndex(starts: readonly LoadedStart[], displayIndex: number): number | null {
  let lo = 0
  let hi = starts.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid].index <= displayIndex) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found >= 0 ? starts[found].ordinal : null
}

function previewTitle(value: string): string {
  return summarizeTurnResult(value, TITLE_PREVIEW_MAX_CHARS) ?? ''
}

function markerWidth(index: number, selected: number | null, loaded: boolean): number {
  const rest = loaded ? REST_W : UNLOADED_W
  if (selected === null) return rest
  const distance = Math.abs(index - selected)
  return distance < FISHEYE_W.length ? FISHEYE_W[distance] : rest
}

/** At rest, on-screen turns read as text and the rest is one gray. While
 *  scrubbing, only the lens is lit — the scrubbed marker reads as text with a
 *  muted rim on its immediate neighbours. */
function markerColor(index: number, selected: number | null, visible: ReadonlySet<number>, loaded: boolean): string {
  if (selected !== null) {
    if (index === selected) return 'var(--fg)'
    if (Math.abs(index - selected) === 1) return 'var(--fg-muted)'
    return 'var(--border)'
  }
  return loaded && visible.has(index) ? 'var(--fg)' : 'var(--border)'
}

function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false
  for (const value of b) if (!a.has(value)) return false
  return true
}

export function TurnMinimap(props: TurnMinimapProps) {
  const nav = useTurnNav()
  if (!nav) return null
  return <TurnMinimapBody {...props} nav={nav} />
}

function TurnMinimapBody({ scroller, firstItemIndex, bottomInset, onNavigate, nav }: TurnMinimapProps & { nav: TurnNavValue }) {
  const t = useT('transcript')
  const locale = useLocale()
  const [coarsePointer, setCoarsePointer] = useState(false)
  const [hasGutter, setHasGutter] = useState(false)
  const [focused, setFocused] = useState(false)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set())
  const [previewTop, setPreviewTop] = useState(0)
  const [previewLeft, setPreviewLeft] = useState(0)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const cardId = useId()
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingOpenIndex = useRef<number | null>(null)

  const rows = nav.rows
  const buckets = useMemo(() => bucketTurns(rows.length), [rows.length])
  const markers = useMemo(() => buildMarkers(rows), [rows])
  const loadedCount = useMemo(() => rows.reduce((count, row) => count + (row.loaded ? 1 : 0), 0), [rows])
  const loadedStarts = useMemo<LoadedStart[]>(
    () => rows
      .map((row, ordinal) => (row.index != null ? { index: row.index, ordinal } : null))
      .filter((entry): entry is LoadedStart => entry !== null)
      .sort((a, b) => a.index - b.index),
    [rows],
  )
  // Geometry work keys on what actually changes the rail — the ordered loaded
  // row indexes, not the response text that the outline refreshes in place.
  const displayKey = loadedStarts.map(entry => `${entry.index}:${entry.ordinal}`).join(',')

  // Lazily-read geometry for the scroll listener and card placement: syncing in
// a layout effect keeps the refs fresh without render-time ref writes (the
// listener only runs after commit anyway).
const bucketsRef = useRef(buckets)
const markersRef = useRef(markers)
const loadedStartsRef = useRef(loadedStarts)
const firstItemIndexRef = useRef(firstItemIndex)
useLayoutEffect(() => {
  bucketsRef.current = buckets
  markersRef.current = markers
  loadedStartsRef.current = loadedStarts
  firstItemIndexRef.current = firstItemIndex
}, [buckets, markers, loadedStarts, firstItemIndex])

  // `selected` is a MARKER index. Identity is carried by the turn's uuid/seq
  // so selection survives a bucket re-layout and the loaded id swap.
  const selected = useMemo(() => {
    if (selectedKey === null) return null
    const direct = markers.findIndex(marker => turnSelectionKey(marker.row) === selectedKey)
    if (direct >= 0) return direct
    const ordinal = rows.findIndex(row => turnSelectionKey(row) === selectedKey)
    return ordinal >= 0 ? bucketOfOrdinal(buckets, ordinal) : null
  }, [selectedKey, markers, buckets, rows])
  const selectedRef = useRef<number | null>(selected)
  useLayoutEffect(() => {
    selectedRef.current = selected
  }, [selected])
  // A selected turn dropped by a reset/session swap closes the card.
  useEffect(() => {
    if (selectedKey !== null && selected === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear a selection the outline no longer contains
      setSelectedKey(null)
    }
  }, [selectedKey, selected])

  const placePreview = useCallback((markerIndex: number) => {
    const button = buttonRef.current
    const currentMarkers = markersRef.current
    const marker = currentMarkers[markerIndex]
    if (!button || !marker) return
    const rect = button.getBoundingClientRect()
    const markerY = rect.top + markerPosition(markerIndex, currentMarkers.length) * rect.height
    const neighbours = (markerIndex > 0 ? PREVIEW_ESTIMATE_NEIGHBOUR_PX : 0)
      + (markerIndex + 1 < currentMarkers.length ? PREVIEW_ESTIMATE_NEIGHBOUR_PX : 0)
    const hasHint = !marker.row.loaded
    const estimatedHeight = PREVIEW_ESTIMATE_BASE_PX
      + neighbours
      + (marker.row.response ? PREVIEW_ESTIMATE_RESPONSE_PX : 0)
      + (hasHint ? PREVIEW_ESTIMATE_HINT_PX : 0)
      + PREVIEW_ESTIMATE_META_PX
    setPreviewTop(Math.min(
      window.innerHeight - estimatedHeight - VIEWPORT_EDGE_PX,
      Math.max(VIEWPORT_EDGE_PX, markerY - estimatedHeight / 2),
    ))
    setPreviewLeft(Math.max(
      VIEWPORT_EDGE_PX,
      Math.min(
        window.innerWidth - PREVIEW_WIDTH_PX - VIEWPORT_EDGE_PX,
        rect.right + PREVIEW_GAP_PX,
      ),
    ))
  }, [])

  const clearClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = null
  }, [])
  const clearOpen = useCallback(() => {
    if (openTimer.current) clearTimeout(openTimer.current)
    openTimer.current = null
    pendingOpenIndex.current = null
  }, [])
  const scheduleClose = useCallback(() => {
    clearClose()
    closeTimer.current = setTimeout(() => setSelectedKey(null), CLOSE_DELAY_MS)
  }, [clearClose])

  const selectMarker = useCallback((markerIndex: number) => {
    clearClose()
    const marker = markers[markerIndex]
    if (!marker) return
    setSelectedKey(turnSelectionKey(marker.row))
    placePreview(markerIndex)
  }, [markers, clearClose, placePreview])

  const activate = useCallback((markerIndex: number) => {
    const marker = markers[markerIndex]
    if (!marker) return
    if (marker.row.index != null) {
      onNavigate(marker.row)
      return
    }
    if (marker.row.uuid != null && marker.row.seq != null) {
      nav.onJumpToUnloaded(marker.row)
    }
  }, [markers, nav, onNavigate])

  useEffect(() => {
    const query = window.matchMedia?.('(pointer: coarse)')
    const update = () => setCoarsePointer(!!query?.matches)
    update()
    query?.addEventListener?.('change', update)
    return () => query?.removeEventListener?.('change', update)
  }, [])

  useEffect(() => () => { clearClose(); clearOpen() }, [clearClose, clearOpen])

  useEffect(() => {
    const el = scroller
    if (!el || rows.length < MIN_TURNS || coarsePointer) {
      // Asynchronous so entering this branch is not a synchronous setState in
      // the effect body; the rail is already gated off in render.
      const clearFrame = requestAnimationFrame(() => {
        setHasGutter(false)
        setVisible(prev => (prev.size === 0 ? prev : new Set()))
      })
      return () => cancelAnimationFrame(clearFrame)
    }
    let frame = 0
    let settleFrames = 4
    const measure = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const gutter = hasSafeGutter(el)
        setHasGutter(gutter)
        if (!gutter) {
          setVisible(prev => (prev.size === 0 ? prev : new Set()))
          return
        }
        const viewport = el.getBoundingClientRect()
        const next = new Set<number>()
        for (const row of el.querySelectorAll<HTMLElement>('[data-item-index]')) {
          const raw = row.dataset.itemIndex
          const offsetIndex = raw == null ? Number.NaN : Number.parseInt(raw, 10)
          if (!Number.isFinite(offsetIndex)) continue
          const rect = row.getBoundingClientRect()
          if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue
          const ordinal = ordinalForDisplayIndex(loadedStartsRef.current, offsetIndex - firstItemIndexRef.current)
          if (ordinal === null) continue
          next.add(bucketOfOrdinal(bucketsRef.current, ordinal))
        }
        setVisible(prev => (sameSet(prev, next) ? prev : next))
        if (selectedRef.current !== null) placePreview(selectedRef.current)
        if (settleFrames-- > 0) measure()
      })
    }
    measure()
    el.addEventListener('scroll', measure, { passive: true })
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    resizeObserver?.observe(el)
    // Only a row appearing, disappearing or being re-labelled by the
    // virtualizer changes the geometry this pass reads. Streaming text mutates
    // deep inside a row every frame; those records are skipped.
    const rowMutation = (records: MutationRecord[]) => records.some(record => {
      if (record.type === 'attributes') return true
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (!(node instanceof HTMLElement)) continue
        if (node.hasAttribute('data-item-index') || node.querySelector('[data-item-index]')) return true
      }
      return false
    })
    const mutationObserver = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(records => { if (rowMutation(records)) measure() })
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-item-index'],
    })
    window.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', measure)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [scroller, coarsePointer, rows.length, displayKey, firstItemIndex, placePreview])

  useEffect(() => {
    if (selected === null) return
    const onResize = () => placePreview(selected)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [selected, placePreview])

  // Gate the card's top glide on the LAST COMMITTED visibility: the card glides
// between markers while open but snaps into place when it first appears.
// A layout effect (not a render-time ref read) keeps StrictMode's double
// render from turning the first open into a glide.
const [glideTop, setGlideTop] = useState(false)
const wasOpenRef = useRef(false)
useLayoutEffect(() => {
  const open = selected !== null
  setGlideTop(wasOpenRef.current && open)
  wasOpenRef.current = open
}, [selected])

  if (rows.length < MIN_TURNS || !hasGutter || coarsePointer) return null

  const activeMarker: TurnMarker | null = selected !== null ? markers[selected] : null
  const prevMarker = selected !== null && selected > 0 ? markers[selected - 1] : null
  const nextMarker = selected !== null && selected + 1 < markers.length ? markers[selected + 1] : null
  const activeMeta = activeMarker
    ? activeMarker.size > 1
      ? t(nav.windowed ? 'turnMinimap.metaRangeWindowed' : 'turnMinimap.metaRange', {
        first: activeMarker.firstOrdinal,
        last: activeMarker.lastOrdinal,
        total: rows.length,
        loaded: loadedCount,
      })
      : t(nav.windowed ? 'turnMinimap.metaPositionWindowed' : 'turnMinimap.metaPosition', {
        n: activeMarker.rowIndex + 1,
        total: rows.length,
        loaded: loadedCount,
      })
    : null
  // The outline previews still carry markdown decoration; the card is a
  // one-line / two-line surface, so clean them the same way the turn-complete
  // toast does (fences, emphasis, inline code, links, table pipes).
  const activePrompt = activeMarker
    ? previewTitle(activeMarker.row.text) || t('turnMinimap.emptyPrompt')
    : ''
  const activeResponse = activeMarker
    ? summarizeTurnResult(activeMarker.row.response, RESPONSE_PREVIEW_MAX_CHARS) ?? ''
    : ''
  const activeLabel = activeMarker && activeMeta
    ? `${t('turnMinimap.active', { position: activeMeta, prompt: activePrompt })}${
      activeMarker.row.loaded ? '' : ` · ${t('turnMinimap.notLoaded')}`
    }`
    : t('turnMinimap.navigate')
  const activeTime = activeMarker?.row.ts != null
    ? formatRelativeFromMsLocalized(activeMarker.row.ts, locale)
    : null
  const jumping = activeMarker?.row.uuid != null && activeMarker.row.uuid === nav.jumpingUuid
  const canJump = activeMarker?.row.uuid != null && activeMarker?.row.seq != null
  const hint = activeMarker && !activeMarker.row.loaded
    ? jumping
      ? t('turnMinimap.loading', { count: nav.jumpLoaded ?? 0 })
      : nav.jumpError && canJump
        ? nav.jumpError
        : canJump
          ? t('turnMinimap.clickToLoad')
          : t('turnMinimap.unavailable')
    : null
  const hintIsError = !!nav.jumpError && !jumping && canJump && !activeMarker?.row.loaded
  const railHeight = Math.max(24, (markers.length - 1) * MARKER_STEP_PX)

  const onMouseMove = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const index = pointerToTurnIndex(event.clientY, rect.top, rect.height, markers.length)
    if (selectedRef.current !== null) {
      selectMarker(index)
      return
    }
    pendingOpenIndex.current = index
    if (openTimer.current === null) {
      openTimer.current = setTimeout(() => {
        openTimer.current = null
        const target = pendingOpenIndex.current
        pendingOpenIndex.current = null
        if (target !== null) selectMarker(target)
      }, HOVER_INTENT_MS)
    }
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    // With nothing selected, the first arrow reveals the reading position —
    // the last turn on screen — rather than stepping past it.
    let lastVisible = -1
    for (const index of visible) lastVisible = Math.max(lastVisible, index)
    const current = selected ?? (lastVisible >= 0 ? lastVisible : 0)
    let next = current
    if (event.key === 'ArrowDown') next = selected === null ? current : Math.min(markers.length - 1, current + 1)
    else if (event.key === 'ArrowUp') next = selected === null ? current : Math.max(0, current - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = markers.length - 1
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activate(current)
      return
    } else if (event.key === 'Escape') {
      if (selected === null) return
      event.preventDefault()
      setSelectedKey(null)
      return
    } else return
    event.preventDefault()
    selectMarker(next)
  }

  return (
    <nav
      className="turn-minimap"
      data-testid="turn-minimap"
      aria-label={t('turnMinimap.landmark')}
      style={{ bottom: bottomInset + 16 }}
    >
      {/* Accessible-name changes on an already-focused control are announced
          inconsistently across AT; this live region speaks the keyboard
          selection while the rail has focus and stays silent for hover. */}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {focused && selected !== null ? activeLabel : ''}
      </span>
      <button
        ref={buttonRef}
        type="button"
        aria-label={activeLabel}
        aria-describedby={activeMarker ? cardId : undefined}
        className="turn-minimap-rail"
        style={{ height: `min(calc(100% - 8px), ${railHeight}px)` }}
        onMouseMove={onMouseMove}
        onMouseLeave={() => { clearOpen(); scheduleClose() }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          clearOpen()
          const rect = event.currentTarget.getBoundingClientRect()
          selectMarker(pointerToTurnIndex(event.clientY, rect.top, rect.height, markers.length))
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); scheduleClose() }}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          const index = event.detail > 0
            ? pointerToTurnIndex(event.clientY, rect.top, rect.height, markers.length)
            : (selected ?? 0)
          selectMarker(index)
          activate(index)
        }}
        onKeyDown={onKeyDown}
      >
        {markers.map((marker, index) => {
          const loaded = marker.row.loaded
          return (
            <span
              key={turnSelectionKey(marker.row)}
              data-testid="turn-minimap-marker"
              data-target-ordinal={marker.rowIndex + 1}
              data-loaded={loaded ? 'true' : 'false'}
              data-in-view={visible.has(index) ? 'true' : 'false'}
              aria-hidden
              className={`turn-minimap-marker${
                marker.row.uuid != null && marker.row.uuid === nav.jumpingUuid ? ' turn-minimap-marker-jumping' : ''
              }`}
              style={{
                top: `${markerPosition(index, markers.length) * 100}%`,
                width: markerWidth(index, selected, loaded),
                height: index === selected ? 3 : loaded ? 2.5 : 1.5,
                background: markerColor(index, selected, visible, loaded),
                opacity: loaded || index === selected ? 1 : 0.55,
              }}
            />
          )
        })}
      </button>
      {activeMarker && createPortal(
        // The text is deliberately selectable; hover handlers only keep it
        // open while the pointer crosses from the rail. All navigation stays
        // on the single keyboard-accessible button above.
        <div
          id={cardId}
          role="tooltip"
          data-testid="turn-minimap-preview"
          className={`turn-minimap-card${glideTop ? ' turn-minimap-card-glide' : ''}`}
          style={{ top: previewTop, left: previewLeft }}
          onMouseEnter={clearClose}
          onMouseLeave={scheduleClose}
        >
          {prevMarker && (
            <div className="turn-minimap-card-neighbor" data-testid="turn-minimap-preview-neighbor">
              <span className="turn-minimap-card-index">#{prevMarker.rowIndex + 1}</span>
              {previewTitle(prevMarker.row.text) || t('turnMinimap.emptyPrompt')}
            </div>
          )}
          <div className="turn-minimap-card-title">
            <span className="turn-minimap-card-index">#{activeMarker.rowIndex + 1}</span>
            {activePrompt}
          </div>
          {nextMarker && (
            <div className="turn-minimap-card-neighbor" data-testid="turn-minimap-preview-neighbor">
              <span className="turn-minimap-card-index">#{nextMarker.rowIndex + 1}</span>
              {previewTitle(nextMarker.row.text) || t('turnMinimap.emptyPrompt')}
            </div>
          )}
          {activeResponse && (
            <div className="turn-minimap-card-response">{activeResponse}</div>
          )}
          {hint && (
            <div className={`turn-minimap-card-hint${hintIsError ? ' turn-minimap-card-hint-error' : ''}`}>
              {hint}
            </div>
          )}
          <div className="turn-minimap-card-meta" data-testid="turn-minimap-preview-meta">
            <span>{activeMeta}</span>
            {activeTime && <span>{activeTime}</span>}
          </div>
        </div>,
        document.body,
      )}
    </nav>
  )
}