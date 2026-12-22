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
import { formatPluginMention } from '../../shared/app-plugins/mention-sources'
import { IconFolder, IconFileText, IconChevronRight, IconMessageCircle, IconQuote, IconExternalLink, IconBot, IconZap, IconLayers } from './icons/ToolIcons'
import { SessionStatusDot } from './SessionStatusDot'
import { useT } from '../i18n/useT'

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
  const t = useT('files')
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

  // Sections are derived from the rows themselves: a new section starts when
  // the label of a row differs from the previous one. That keeps the render
  // order EXACTLY the Composer's flat order (keyboard index = row index) for
  // any row mix, including a plugin source whose title is only known at runtime.
  const sectionTitle = (r: AtPickerRow): string => {
    switch (r.kind) {
      case 'quote': return t('picker.quotes')
      case 'session': return t('picker.sessions')
      case 'action': return r.action === 'agent' ? t('picker.agents') : r.action === 'skill' ? t('picker.skills') : t('picker.plugins')
      case 'source': return r.title
      case 'sourceHint': return t('picker.mentions')
      case 'file': return r.result.dir ? t('picker.folders') : t('picker.files')
      case 'url': return t('picker.link')
    }
  }
  const sections: Array<{ title: string; rows: AtPickerRow[]; base: number }> = []
  rows.forEach((r, i) => {
    const title = sectionTitle(r)
    const last = sections.at(-1)
    if (last !== undefined && last.title === title) last.rows.push(r)
    else sections.push({ title, rows: [r], base: i })
  })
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
    if (r.kind === 'source') return `${r.sourceId}:${r.id}`
    if (r.kind === 'sourceHint') return `hint:${r.sourceId}`
    return r.kind === 'url' ? 'url' : r.id
  }

  const row = (r: AtPickerRow, i: number) => {
    const isDir = r.kind === 'file' && r.result.dir
    // Only an INFORMATIVE sentence reaches this point (sessionAtRow drops the
    // bare "Dormant"/"Live" ones), so it is always worth the space.
    const sessionStatusText = r.kind === 'session' ? r.statusText ?? null : null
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
            <span className="file-picker-name">{t('picker.link')}</span>
            <span className="file-picker-subtitle">{t('picker.urlHint')}</span>
          </>
        ) : r.kind === 'quote' ? (
          <>
            <IconQuote size={14} aria-hidden />
            <span className="file-picker-name">{r.label}</span>
            <span className="file-picker-subtitle">{r.subtitle}</span>
          </>
        ) : r.kind === 'session' ? (
          <>
            {r.status !== undefined && (
              <SessionStatusDot
                status={r.status}
                role="img"
                aria-label={r.statusText ?? r.status}
              />
            )}
            <IconMessageCircle size={14} aria-hidden />
            <span className="file-picker-name">{r.label}</span>
            {(sessionStatusText !== null || r.subtitle !== undefined) && (
              <span className="file-picker-subtitle">
                {[sessionStatusText, r.subtitle].filter((part) => part !== undefined && part !== null).join(' · ')}
              </span>
            )}
          </>
        ) : r.kind === 'action' ? (
          <>
            {r.action === 'agent' ? <IconBot size={14} aria-hidden /> : r.action === 'skill' ? <IconZap size={14} aria-hidden /> : <IconLayers size={14} aria-hidden />}
            <span className="file-picker-name">{formatActionMention(r.action, r.name)}</span>
            <span className="file-picker-subtitle">{r.hint}</span>
          </>
        ) : r.kind === 'source' ? (
          <>
            <IconExternalLink size={14} aria-hidden />
            <span className="file-picker-name">{r.label}</span>
            <span className="file-picker-subtitle">
              {r.description ?? formatPluginMention(r.prefix, r.id)}
            </span>
          </>
        ) : r.kind === 'sourceHint' ? (
          <>
            <IconLayers size={14} aria-hidden />
            <span className="file-picker-name">@{r.prefix}</span>
            <span className="file-picker-subtitle">{r.title}</span>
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
          aria-label={t('picker.listAria')}
          aria-activedescendant={rows.length > 0 ? `file-picker-opt-${idx}` : undefined}
        >
          {query.endsWith('/') && (
            <div className="file-picker-crumbs">
              <button
                type="button"
                className="file-picker-crumb"
                onMouseDown={(e) => { e.preventDefault(); onDrill({ path: '', dir: true }) }}
              >
                {t('picker.root')}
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
              <div className="file-picker-empty">{t('picker.typeToSearch')}</div>
            ) : (
              <div className="file-picker-empty">
                {loading ? t('picker.searching') : isActionQuery ? t('picker.noMentions') : t('picker.noFiles')}
              </div>
            )
          ) : query === '' && !rows.some((r) => r.kind !== 'file') ? (
            // Bare `@` with nothing but (invisible) file rows to offer: the
            // hint, while those rows stay navigable for a Tab drill.
            <div className="file-picker-empty">{t('picker.typeToSearch')}</div>
          ) : (
            <>
              {sections.map((section) => (
                <Fragment key={section.title}>
                  <div className="file-picker-group-header">{section.title}</div>
                  {section.rows.map((r, i) => row(r, section.base + i))}
                </Fragment>
              ))}
            </>
          )}
        </div>,
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
}
