// Global (not per-session) side-panel chrome state: open/closed and the
// per-page widths. Per-session content — which tabs are open, which is
// active — lives in the resource pane store (`crw.resource-pane.v1.<sessionId>`).

import { useCallback, useRef } from 'react'
import { parsePageResource, parsePluginPageResource } from '../../shared/resource-address'
import { pluginSlotKey, type PluginSlotKey } from './page-slots'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { useDragResize } from '../hooks/useDragResize'
import { clamp } from '../utils/clamp'

export const SIDE_PANEL_OPEN_KEY = 'crw.side-panel.open'
export const SIDE_PANEL_WIDTH_KEY = 'crw.side-panel.width'
export const SIDE_PANEL_MIN_WIDTH = 280
export const SIDE_PANEL_MAX_WIDTH = 720
export const SIDE_PANEL_DEFAULT_WIDTH = 400
const KEYBOARD_STEP = 24

export function clampSidePanelWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANEL_DEFAULT_WIDTH
  return clamp(Math.round(width), SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_MAX_WIDTH)
}

// ── Per-page widths ────────────────────────────────────────────────
// The panel's width follows what it shows: a wide preview and a narrow
// settings page each keep their own width (opencode keeps one per panel,
// app-wide). Tabs map to a WIDTH GROUP; the `default` group keeps the
// original single-width key, so an existing width carries over as-is and
// every other group starts from its own default.

export const SIDE_PANEL_WIDTHS_KEY = 'crw.side-panel.widths'
/** The conversation keeps at least this much room beside a docked panel. */
export const CHAT_MIN_WIDTH = 400

type BuiltinWidthGroup = 'default' | 'preview' | 'git' | 'files' | 'settings' | 'terminal'
/** Built-in groups, plus one group per plugin side page (keyed like its
 *  slot) whose default comes from the manifest's `width`. */
export type SidePanelWidthGroup = BuiltinWidthGroup | PluginSlotKey

const GROUP_DEFAULT_WIDTH: Record<BuiltinWidthGroup, number> = {
  default: SIDE_PANEL_DEFAULT_WIDTH,
  preview: 560,
  git: 480,
  files: 360,
  settings: 400,
  terminal: 520,
}

/** A group's default width. Plugin groups use `pluginDefault` (from the
 *  manifest), else the `default` group's default. */
export function defaultWidthFor(group: SidePanelWidthGroup, pluginDefault?: number): number {
  if (group in GROUP_DEFAULT_WIDTH) return GROUP_DEFAULT_WIDTH[group as BuiltinWidthGroup]
  return pluginDefault ?? SIDE_PANEL_DEFAULT_WIDTH
}

/** A plugin manifest `width` as pixels (`narrow` = the panel minimum). */
export function pluginWidthPx(width: number | 'narrow' | undefined): number | undefined {
  if (width === 'narrow') return SIDE_PANEL_MIN_WIDTH
  return typeof width === 'number' ? clampSidePanelWidth(width) : undefined
}

/** Resource kinds that render a document preview. */
const PREVIEW_KINDS = new Set(['file', 'diff', 'snapshot-diff', 'upload'])

/** Which width group a tab belongs to (no tab → `default`). */
export function sidePanelWidthGroup(tab: { kind: string; address: string } | undefined): SidePanelWidthGroup {
  if (!tab) return 'default'
  if (PREVIEW_KINDS.has(tab.kind)) return 'preview'
  if (tab.kind === 'plugin') {
    const ref = parsePluginPageResource(tab.address)
    return ref ? pluginSlotKey(ref.pluginId, ref.panelId) : 'default'
  }
  if (tab.kind !== 'page') return 'default'
  const page = parsePageResource(tab.address)
  if (page === 'git' || page === 'files' || page === 'settings' || page === 'terminal') return page
  return 'default'
}

/** The width actually drawn: the group's width, shrunk so the conversation
 *  keeps `CHAT_MIN_WIDTH` in a row of `rowWidth` px (never below the panel
 *  minimum). Unknown row width → the stored width. */
export function fitSidePanelWidth(width: number, rowWidth: number | null): number {
  if (rowWidth == null || !Number.isFinite(rowWidth) || rowWidth <= 0) return width
  return Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(width, rowWidth - CHAT_MIN_WIDTH))
}

function isWidthMap(value: unknown): value is Partial<Record<SidePanelWidthGroup, number>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every((v) => typeof v === 'number' && Number.isFinite(v))
}

export function useSidePanelLayout() {
  const [open, setOpen] = useLocalStorage<boolean>(SIDE_PANEL_OPEN_KEY, true)
  const [rawDefaultWidth, setRawDefaultWidth] = useLocalStorage<number>(SIDE_PANEL_WIDTH_KEY, SIDE_PANEL_DEFAULT_WIDTH)
  const [rawWidths, setRawWidths] = useLocalStorage<Partial<Record<SidePanelWidthGroup, number>>>(
    SIDE_PANEL_WIDTHS_KEY,
    {},
    { validate: isWidthMap },
  )

  const widthFor = useCallback(
    (group: SidePanelWidthGroup, pluginDefault?: number): number =>
      clampSidePanelWidth(
        group === 'default' ? rawDefaultWidth : (rawWidths[group] ?? defaultWidthFor(group, pluginDefault)),
      ),
    [rawDefaultWidth, rawWidths],
  )
  const setWidthFor = useCallback(
    (group: SidePanelWidthGroup, width: number) => {
      const next = clampSidePanelWidth(width)
      if (group === 'default') setRawDefaultWidth(next)
      else setRawWidths((prev) => ({ ...prev, [group]: next }))
    },
    [setRawDefaultWidth, setRawWidths],
  )

  // The handle sits on the panel's LEFT edge, so dragging left (negative
  // delta) widens the panel. The start width (the DRAWN width, which may be
  // narrower than the stored one) and the group are captured at drag start.
  const dragRef = useRef<{ group: SidePanelWidthGroup; start: number } | null>(null)
  const setWidthForRef = useRef(setWidthFor)
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync (the drag handler reads the latest setter)
  setWidthForRef.current = setWidthFor
  const resize = useDragResize((delta) => {
    const drag = dragRef.current
    if (drag) setWidthForRef.current(drag.group, drag.start - delta)
  })
  const startResize = useCallback(
    (e: React.MouseEvent, group: SidePanelWidthGroup, drawnWidth: number) => {
      dragRef.current = { group, start: drawnWidth }
      resize.startDrag(e)
    },
    [resize],
  )

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent, group: SidePanelWidthGroup, drawnWidth: number) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      const delta = e.key === 'ArrowLeft' ? KEYBOARD_STEP : -KEYBOARD_STEP
      setWidthFor(group, drawnWidth + delta)
    },
    [setWidthFor],
  )

  const resetWidth = useCallback(
    (group: SidePanelWidthGroup, pluginDefault?: number) => setWidthFor(group, defaultWidthFor(group, pluginDefault)),
    [setWidthFor],
  )

  // The terminal is a side-panel page (`crw-resource://page/terminal`), not
  // a lower pane, so there is no terminal open/height state here. The old
  // `crw.side-panel.terminal-open` / `terminal-height` keys are no longer
  // read.

  return {
    open,
    setOpen,
    widthFor,
    dragging: resize.dragging,
    startResize,
    onResizeKeyDown,
    resetWidth,
  }
}
