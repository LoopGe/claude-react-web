// Lazy candidate menu for the composer's @ trigger: quotes, sessions, action
// candidates (agents / skills / plugins), folders, files and finally the typed-
// link entry. Isomorphic to CommandPicker (portal to <body>, fixed positioning
// above the editor, floating-surface Escape/outside-click ownership), but fed by
// the transcript's quote candidates, the session list, the action catalog, the
// debounced file-search hook and the typed-URL affordance, and owned by the
// Composer's keyboard routing — the editor keeps focus, so navigation is
// aria-activedescendant, not roving tabindex.
//
// Loaded through React.lazy so the startup bundle never carries the menu. The
// rows arrive pre-grouped from the Composer, which resolves the
// keyboard-selected index against that same flat order.

import { Fragment, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { PANEL_SELECTOR, markPortaledSurface } from '../theme'
import { clamp } from '../utils/clamp'
import type { FileSearchResult } from '../hooks/useFileSearch'
import type { AtPickerRow } from './at-picker-rows'
import { formatActionMention } from '../../shared/mention-actions'
import { IconFolder, IconFileText, IconChevronRight, IconMessageCircle, IconQuote, IconExternalLink, IconBot, IconZap, IconLayers } from './icons/ToolIcons'

interface Props {
  /** Flat render order: quotes, sessions, actions, folders, files, then the
   *  link entry (Composer's nav order). */
  rows: AtPickerRow[]
  loading: boolean
  /** The raw search query (no `@`/quote). A trailing `/` is the drill state. */
  query: string
  selectedIndex: number
  anchorRef: React.RefObject<HTMLElement | null>
  /** Settle a candidate (Enter on any row, Tab/mousedown on a session/file). */
  onPick: (row: AtPickerRow) => void
  /** Descend into a folder (Tab/chevron/mousedown on a folder, breadcrumb). */
  onDrill: (result: FileSearchResult) => void
  onClose: () => void
}

export default function FilePicker({
  rows,
  loading,
  query,
  selectedIndex,
  anchorRef,
  onPick,
  onDrill,
  onClose,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLDivElement>(null)

  // --- Positioning: fixed, above the editor, clamped to viewport (CommandPicker
  // parity — the portal exists because these are viewport coordinates). ---
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const anchor = anchorRef.current
    markPortaledSurface(el, anchor?.closest(PANEL_SELECTOR) ?? null)
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const pickerH = el.offsetHeight
    const pickerW = el.offsetWidth
    const vw = window.innerWidth
    const vh = window.innerHeight
    const gap = 4
    let top = rect.top - gap - pickerH
    if (top < 8) top = rect.bottom + gap
    let left = rect.left
    if (left + pickerW > vw - 8) left = vw - pickerW - 8
    if (left < 8) left = 8
    if (top + pickerH > vh - 8) el.style.maxHeight = `${vh - top - 8}px`
    el.style.left = `${left}px`
    el.style.top = `${top}px`
  }, [anchorRef, rows.length, query])

  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: 'open',
    getContainer: () => rootRef.current,
    getTrigger: () => anchorRef.current,
    onDismiss: onClose,
    onEscape: onClose,
  })
  useOutsideMouseDown({ ref: rootRef, onClose, surfaceId, capture: true })

  const idx = clamp(selectedIndex, 0, Math.max(0, rows.length - 1))
  useLayoutEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [idx])

  // Groups are contiguous by construction; a filter (not slice arithmetic on
  // one array) keeps the render order identical to the Composer's flat array
  // even when a group is empty. `sections` + running offset replace the manual
  // index math: every row's keyboard index is its position in that flat order.
  const quoteRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'quote' }> => r.kind === 'quote')
  const urlRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'url' }> => r.kind === 'url')
  const sessionRows = rows.filter((r) => r.kind === 'session')
  const actionRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'action' }> => r.kind === 'action')
  const fileRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'file' }> => r.kind === 'file')
  const folderRows = fileRows.filter((r) => r.result.dir)
  const plainFileRows = fileRows.filter((r) => !r.result.dir)
  const sections = [
    { title: 'Quotes', rows: quoteRows as AtPickerRow[] },
    { title: 'Sessions', rows: sessionRows as AtPickerRow[] },
    { title: 'Agents', rows: actionRows.filter((r) => r.action === 'agent') as AtPickerRow[] },
    { title: 'Skills', rows: actionRows.filter((r) => r.action === 'skill') as AtPickerRow[] },
    { title: 'Plugins', rows: actionRows.filter((r) => r.action === 'plugin') as AtPickerRow[] },
    { title: 'Folders', rows: folderRows as AtPickerRow[] },
    { title: 'Files', rows: plainFileRows as AtPickerRow[] },
    { title: 'Link', rows: urlRows as AtPickerRow[] },
  ]
  // Offset of each section's first row in the flat array.
  const sectionBase: number[] = []
  let offset = 0
  for (const section of sections) {
    sectionBase.push(offset)
    offset += section.rows.length
  }
  // Breadcrumbs only in the scoped drill state (query ends with `/`); they
  // navigate back up the drilled directory.
  const drillDir = query.endsWith('/') ? query.slice(0, -1) : ''
  const segments = drillDir ? drillDir.split('/').filter(Boolean) : []
  /** `@agent:` / `@plugin:` narrow the menu to actions, so the file copy would
   *  be wrong in the no-match state. */
  const isActionQuery = /^(agent:|plugin:)/u.test(query)

  const rowKey = (r: AtPickerRow): string => {
    if (r.kind === 'file') return r.result.path
    if (r.kind === 'action') return `${r.action}:${r.name}`
    return r.kind === 'url' ? 'url' : r.id
  }

  const row = (r: AtPickerRow, i: number) => {
    const isDir = r.kind === 'file' && r.result.dir
    const key = `file-picker:${r.kind}:${rowKey(r)}`
    return (
      <div
        key={key}
        id={`file-picker-opt-${i}`}
        ref={i === idx ? activeRef : undefined}
        role="option"
        aria-selected={i === idx}
        className={`file-picker-item${i === idx ? ' active' : ''}${isDir ? ' is-dir' : ''}${r.kind === 'session' ? ' is-session' : ''}${r.kind === 'quote' ? ' is-quote' : ''}${r.kind === 'url' ? ' is-url' : ''}`}
        onMouseDown={(e) => {
          // Keep focus in the editor; the pick/drill splices via the handle.
          e.preventDefault()
          if (isDir) onDrill((r as Extract<AtPickerRow, { kind: 'file' }>).result)
          else onPick(r)
        }}
      >
        {r.kind === 'url' ? (
          <>
            <IconExternalLink size={14} aria-hidden />
            <span className="file-picker-name">Link</span>
            <span className="file-picker-subtitle">paste a URL after @url:</span>
          </>
        ) : r.kind === 'quote' ? (
          <>
            <IconQuote size={14} aria-hidden />
            <span className="file-picker-name">{r.label}</span>
            <span className="file-picker-subtitle">{r.subtitle}</span>
          </>
        ) : r.kind === 'session' ? (
          <>
            <IconMessageCircle size={14} aria-hidden />
            <span className="file-picker-name">{r.label}</span>
            {r.subtitle && <span className="file-picker-subtitle">{r.subtitle}</span>}
          </>
        ) : r.kind === 'action' ? (
          <>
            {r.action === 'agent' ? <IconBot size={14} aria-hidden /> : r.action === 'skill' ? <IconZap size={14} aria-hidden /> : <IconLayers size={14} aria-hidden />}
            <span className="file-picker-name">{formatActionMention(r.action, r.name)}</span>
            <span className="file-picker-subtitle">{r.action}</span>
          </>
        ) : (
          <>
            {r.result.dir ? <IconFolder size={14} aria-hidden /> : <IconFileText size={14} aria-hidden />}
            <span className="file-picker-name">{r.result.path}{r.result.dir ? '/' : ''}</span>
            {r.result.dir && <IconChevronRight size={14} className="file-picker-chevron" aria-hidden />}
          </>
        )}
      </div>
    )
  }

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
        <div
          className="file-picker os-hidden"
          ref={rootRef}
          role="listbox"
          aria-label="Quote, link, session, action, file and folder candidates"
          aria-activedescendant={rows.length > 0 ? `file-picker-opt-${idx}` : undefined}
        >
          {query.endsWith('/') && (
            <div className="file-picker-crumbs">
              <button
                type="button"
                className="file-picker-crumb"
                onMouseDown={(e) => { e.preventDefault(); onDrill({ path: '', dir: true }) }}
              >
                root
              </button>
              {segments.map((seg, i) => (
                <Fragment key={`${seg}-${i}`}>
                  <span className="file-picker-crumb-sep" aria-hidden>/</span>
                  <button
                    type="button"
                    className="file-picker-crumb"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      onDrill({ path: segments.slice(0, i + 1).join('/'), dir: true })
                    }}
                  >
                    {seg}
                  </button>
                </Fragment>
              ))}
            </div>
          )}
          {rows.length === 0 ? (
            query === '' ? (
              <div className="file-picker-empty">Type to search files and folders</div>
            ) : (
              <div className="file-picker-empty">
                {loading ? 'Searching…' : isActionQuery ? 'No matching mentions' : 'No matching files'}
              </div>
            )
          ) : query === '' && quoteRows.length === 0 && sessionRows.length === 0 && actionRows.length === 0 ? (
            // Bare `@` with nothing but (invisible) file rows to offer: the
            // hint, while those rows stay navigable for a Tab drill.
            <div className="file-picker-empty">Type to search files and folders</div>
          ) : (
            <>
              {sections.map((section, si) =>
                section.rows.length === 0 ? null : (
                  <Fragment key={section.title}>
                    <div className="file-picker-group-header">{section.title}</div>
                    {section.rows.map((r, i) => row(r, sectionBase[si]! + i))}
                  </Fragment>
                ),
              )}
            </>
          )}
        </div>,
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
}
