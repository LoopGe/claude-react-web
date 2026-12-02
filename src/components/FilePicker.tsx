// Lazy candidate menu for the composer's @ trigger: quotes, sessions, folders,
// files and finally the typed-link entry. Isomorphic to CommandPicker (portal
// to <body>, fixed positioning above the editor, floating-surface
// Escape/outside-click ownership), but fed by the transcript's quote
// candidates, the session list, the debounced file-search hook and the typed-URL
// affordance, and owned by the Composer's keyboard routing — the editor keeps
// focus, so navigation is aria-activedescendant, not roving tabindex.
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
import { IconFolder, IconFileText, IconChevronRight, IconMessageCircle, IconQuote, IconExternalLink } from './icons/ToolIcons'

interface Props {
  /** Flat render order: quotes, sessions, folders, files, then the link entry
   *  (Composer's nav order). */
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
  // even when a group is empty.
  const quoteRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'quote' }> => r.kind === 'quote')
  const urlRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'url' }> => r.kind === 'url')
  const sessionRows = rows.filter((r) => r.kind === 'session')
  const fileRows = rows.filter((r): r is Extract<AtPickerRow, { kind: 'file' }> => r.kind === 'file')
  const folderCount = fileRows.filter((r) => r.result.dir).length
  // Breadcrumbs only in the scoped drill state (query ends with `/`); they
  // navigate back up the drilled directory.
  const drillDir = query.endsWith('/') ? query.slice(0, -1) : ''
  const segments = drillDir ? drillDir.split('/').filter(Boolean) : []

  const rowKey = (r: AtPickerRow): string => {
    if (r.kind === 'file') return r.result.path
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
          aria-label="Quote, link, session, file and folder candidates"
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
              <div className="file-picker-empty">{loading ? 'Searching…' : 'No matching files'}</div>
            )
          ) : query === '' && quoteRows.length === 0 && sessionRows.length === 0 ? (
            // Bare `@` with nothing but (invisible) file rows to offer: the
            // hint, while those rows stay navigable for a Tab drill.
            <div className="file-picker-empty">Type to search files and folders</div>
          ) : (
            <>
              {quoteRows.length > 0 && <div className="file-picker-group-header">Quotes</div>}
              {quoteRows.map((r, i) => row(r, i))}
              {sessionRows.length > 0 && <div className="file-picker-group-header">Sessions</div>}
              {sessionRows.map((r, i) => row(r, quoteRows.length + i))}
              {folderCount > 0 && <div className="file-picker-group-header">Folders</div>}
              {fileRows.slice(0, folderCount).map((r, i) => row(r, quoteRows.length + sessionRows.length + i))}
              {folderCount < fileRows.length && <div className="file-picker-group-header">Files</div>}
              {fileRows
                .slice(folderCount)
                .map((r, i) => row(r, quoteRows.length + sessionRows.length + folderCount + i))}
              {urlRows.length > 0 && <div className="file-picker-group-header">Link</div>}
              {urlRows.map((r, i) => row(r, rows.length - urlRows.length + i))}
            </>
          )}
        </div>,
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
}
