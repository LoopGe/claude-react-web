// Resume-session picker — lists sessions discoverable on disk (via the
// server's GET /sessions/resumable, backed by the SDK's listSessions) and
// lets the user search + pick one to resume. Unlike the sidebar (which only
// shows sessions this app created), this surfaces sessions the `claude` CLI
// created directly in the same project dirs too.
//
// Structure mirrors NewSessionDialog (modal-backdrop / modal / useFocusTrap /
// Esc-to-close) and the keyboard-navigation pattern of CommandPalette
// (↑↓ to move, Enter to confirm, Esc to dismiss).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IconX } from '../icons/ToolIcons'
import { api, type ApiError } from '../../hooks/useApi'
import { useListSelection } from '../../hooks/useListSelection'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../../hooks/useAutoHeightTransition'
import { useMergedRef } from '../../utils/mergedRef'
import { measureCappedContentHeight } from '../../utils/capped-height-measure'
import { shortenPath } from '../../utils/paths'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import type { LocalizedText } from '../../../shared/app-plugins/localized-text'
import type { ResumableSession } from '../../types'
import type {
  ImportableTranscript,
  ImportableTranscriptsResponse,
  TranscriptImportResponse,
  TranscriptImporterDiagnostic,
} from '../../../shared/transcript-importers'
import { PanelOverlay } from '../PanelOverlay'
import { Overlay } from '../Overlay'
import { formatBytes, formatRelativeFromMs } from '../../utils/format'

/** Shared inline style for the first/last prompt preview lines: display:block
 *  (spans don't honor width otherwise) + maxWidth:100% overriding
 *  .palette-item-hint's 200px cap, so each preview spans the full row and
 *  truncates via the .truncate utility. */
const PROMPT_PREVIEW_STYLE: React.CSSProperties = {
  display: 'block',
  fontSize: 'var(--fs-xs)',
  width: '100%',
  maxWidth: '100%',
}

/** Native and plugin rows share the same label track so their trailing badges
 *  align on the right edge instead of following the title text. */
const ROW_LABEL_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  width: '100%',
}

/** Rows are host-issued proposals; drop malformed wire entries instead of
 *  letting one bad plugin response break the native resume list. */
function isImportableTranscript(value: unknown): value is ImportableTranscript {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<ImportableTranscript>
  return (
    typeof row.importerId === 'string' &&
    row.importerId.length > 0 &&
    typeof row.importerTitle === 'string' &&
    typeof row.format === 'string' &&
    typeof row.ref === 'string' &&
    row.ref.length > 0 &&
    typeof row.sourceId === 'string' &&
    typeof row.cwd === 'string' &&
    typeof row.updatedAt === 'number' &&
    Number.isFinite(row.updatedAt) &&
    typeof row.bytes === 'number' &&
    Number.isFinite(row.bytes)
  )
}

/** POST /sessions/import refuses with HTTP 409 and `{ ok:false, reason }`, so
 *  the typed reason arrives on ApiError.body rather than as the message. */
function importRefusalReason(error: unknown): string | null {
  const body = (error as Partial<ApiError>).body
  if (!body || typeof body !== 'object') return null
  const refusal = body as { ok?: unknown; reason?: unknown }
  return refusal.ok === false && typeof refusal.reason === 'string' ? refusal.reason : null
}

/** One row in the merged picker. Native sessions and importable plugin
 *  transcripts share a single timeline; `timestamp` is the sort key. */
type ResumeRow =
  | { kind: 'native'; session: ResumableSession; timestamp: number }
  | { kind: 'import'; transcript: ImportableTranscript; timestamp: number }

export interface ResumeSessionDialogProps {
  open?: boolean
  /** Default working directory — used to scope the initial "this project"
   *  list. When empty, the dialog opens in "all projects" mode. */
  defaultCwd?: string
  /** Resume the chosen session. The parent reuses its existing resume flow
   *  (App.resumeSession) which also handles the unknown-session adoption. */
  onResume: (sessionId: string) => void
  onCancel: () => void
  /** Visual form.
   *  - 'modal' (default): full-app centered modal (`.modal-backdrop`). Used
   *    for the global / empty-state resume flow where no panel is targeted.
   *  - 'panel': column-scoped overlay (`.resume-overlay`) rendered inside a
   *    single chat panel, mirroring `.settings-overlay` / `.git-overlay`.
   *    Used when the picker targets a specific panel (Ctrl+Shift+O with a
   *    focused panel, or the `/resume` local command). Content is identical;
   *    only the wrapper chrome differs. */
  variant?: 'modal' | 'panel'
}

export function ResumeSessionDialog({ open = true, defaultCwd, onResume, onCancel, variant = 'modal' }: ResumeSessionDialogProps) {
  const t = useT('nav')
  const text = useLocalizedText()
  const importerLabel = useCallback(
    (row: { importerTitle: LocalizedText; importerId: string }) => text(row.importerTitle) ?? row.importerId,
    [text],
  )
  const [query, setQuery] = useState('')
  const [allProjects, setAllProjects] = useState(!defaultCwd)
  const [sessions, setSessions] = useState<ResumableSession[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [importable, setImportable] = useState<ImportableTranscript[]>([])
  const [importDiagnostics, setImportDiagnostics] = useState<TranscriptImporterDiagnostic[]>([])
  const [importLoading, setImportLoading] = useState(true)
  const [importLoadError, setImportLoadError] = useState<string | null>(null)
  const [pendingImport, setPendingImport] = useState<ImportableTranscript | null>(null)
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  const listRefMerged = useMergedRef(listRef, setListOs)

  const filtered = useMemo(() => {
    if (!query.trim()) return sessions
    const q = query.toLowerCase()
    return sessions.filter(
      (s) =>
        s.title?.toLowerCase().includes(q) ||
        s.firstPrompt?.toLowerCase().includes(q) ||
        s.lastPrompt?.toLowerCase().includes(q) ||
        s.cwd?.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q),
    )
  }, [sessions, query])

  const filteredImports = useMemo(() => {
    if (!query.trim()) return importable
    const q = query.toLowerCase()
    return importable.filter(
      (s) =>
        s.title?.toLowerCase().includes(q) ||
        s.preview?.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.sourceId.toLowerCase().includes(q) ||
        importerLabel(s).toLowerCase().includes(q),
    )
  }, [importable, query, importerLabel])

  // Native history and plugin transcripts are the same product surface here:
  // one timeline, newest activity first. Timestamps come from different fields
  // per source, so normalize them before sorting.
  const visibleRows = useMemo<ResumeRow[]>(() => {
    const rows: ResumeRow[] = [
      ...filtered.map((session) => ({
        kind: 'native' as const,
        session,
        timestamp: session.lastModified,
      })),
      ...filteredImports.map((transcript) => ({
        kind: 'import' as const,
        transcript,
        timestamp: transcript.updatedAt,
      })),
    ]
    return rows.sort((a, b) => b.timestamp - a.timestamp)
  }, [filtered, filteredImports])

  const importTranscript = async (row: ImportableTranscript) => {
    setImporting(true)
    setImportError(null)
    try {
      const result = await api.post<TranscriptImportResponse>('/sessions/import', {
        importerId: row.importerId,
        ref: row.ref,
      })
      if (!result.ok) {
        setImportError(result.reason)
        return
      }
      setPendingImport(null)
      onResume(result.sessionId)
    } catch (e) {
      setImportError(importRefusalReason(e) ?? (e instanceof Error ? e.message : String(e)))
    } finally {
      setImporting(false)
    }
  }

  // The list's height changes — "Loading…" placeholder → N rows, query
  // filtering, scope-toggle refetch — tween instead of jumping. Like the other
  // panel overlays (GitPanel/TasksPanel), the list is a flex:1 scroller with no
  // own vh cap: it fills the card, whose max-height (100% of the panel for the
  // panel variant, 84vh for the modal variant) is the ceiling the measure reads.
  // The observer watches the content-sized inner wrapper, stable during the
  // tween, so it fires once per content change rather than per frame. The key
  // drives the same tween where ResizeObserver is unavailable. The dialog
  // mounts/unmounts with the open cycle (presence-gated callers), so the hook
  // gets a fresh baseline on every open.
  const measureListHeight = useCallback(() => {
    const list = listRef.current
    const content = listContentRef.current
    const card = list?.closest('.modal, .panel-overlay-card') as HTMLElement | null
    if (!list || !content || !card) return null
    return measureCappedContentHeight(list, content, card)
  }, [])
  const listAnimationKey = [
    loading,
    error ?? '',
    visibleRows.length,
    importLoading,
    importLoadError ?? '',
    importDiagnostics.length,
  ].join('|')
  useAutoHeightTransition(listRef, listAnimationKey, {
    measureTargetHeight: measureListHeight,
    observe: listContentRef,
  })

  const choose = (s: ResumableSession | undefined) => {
    // Hard-terminal sessions can't be resumed; transiently-terminated ones
    // (canRetryResume) can — let them through so the user can retry.
    if (!open || !s || (s.terminated && !s.canRetryResume)) return
    onResume(s.sessionId)
  }

  const activateRow = (row: ResumeRow | undefined) => {
    if (!open || !row) return
    if (row.kind === 'native') {
      choose(row.session)
      return
    }
    setPendingImport(row.transcript)
    setImportError(null)
  }

  // Hover only moves the highlight; arrow keys and the row-0 resets also
  // scroll the selected row into view (see useListSelection).
  const { activeIndex, hover, reset, handleKeyDown } = useListSelection({
    count: visibleRows.length,
    // Address rows by attribute, not child index: the list also renders
    // loading/empty placeholders, so `children[i]` is not the i-th row.
    getRow: (i) => listRef.current?.querySelector<HTMLElement>(`[data-resume-index="${i}"]`),
    onActivate: (i) => activateRow(visibleRows[i]),
  })

  // While a plugin-row confirmation is open, it owns Enter/arrows so they
  // can't resume a native row underneath it. Escape is routed through the
  // overlay's escapeBehavior below (the floating-surface registry owns it,
  // not this card-level keydown handler). Tab still reaches the buttons.
  const handleDialogKeyDown = (e: React.KeyboardEvent) => {
    if (pendingImport && (e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      return
    }
    handleKeyDown(e)
  }

  const handleEscape = () => {
    if (pendingImport && !importing) {
      setPendingImport(null)
      setImportError(null)
      return
    }
    onCancel()
  }

  // Fetch the resumable list whenever the scope toggles. Aborts in-flight
  // requests so a fast toggle doesn't race a stale response onto the list.
  /* eslint-disable react-hooks/set-state-in-effect -- intentional: reset
     loading/error state synchronously when the fetch scope changes so the
     list shows a spinner before the async response resolves. */
  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    setError(null)
    const path =
      allProjects || !defaultCwd
        ? '/sessions/resumable'
        : `/sessions/resumable?dir=${encodeURIComponent(defaultCwd)}`
    api
      .get<{ sessions: ResumableSession[] }>(path, { signal: ac.signal })
      .then((r) => {
        setSessions(r.sessions)
        // Fresh scope: the cursor returns to row 0.
        reset()
      })
      .catch((e) => {
        if (ac.signal.aborted) return
        setError((e as Error).message)
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => ac.abort()
  }, [allProjects, defaultCwd, reset])
  /* eslint-enable react-hooks/set-state-in-effect */

  // Importable rows come from active host plugins (T1: bundled Claude
  // adoption). A failure here must not hide the native resume list, so this
  // request has its own loading/error state and the section simply stays
  // absent on failure.
  /* eslint-disable react-hooks/set-state-in-effect -- same synchronous
     reset as the resumable fetch: scope changes must clear stale rows. */
  useEffect(() => {
    const ac = new AbortController()
    setImportLoading(true)
    setImportLoadError(null)
    setPendingImport(null)
    setImportError(null)
    const path =
      allProjects || !defaultCwd
        ? '/sessions/importable'
        : `/sessions/importable?dir=${encodeURIComponent(defaultCwd)}`
    api
      .get<ImportableTranscriptsResponse>(path, { signal: ac.signal })
      .then((r) => {
        const rows = Array.isArray(r?.sessions) ? r.sessions : []
        setImportable(rows.filter(isImportableTranscript))
        setImportDiagnostics(Array.isArray(r?.diagnostics) ? r.diagnostics : [])
      })
      .catch((e) => {
        if (ac.signal.aborted) return
        setImportLoadError((e as Error).message)
      })
      .finally(() => {
        if (!ac.signal.aborted) setImportLoading(false)
      })
    return () => ac.abort()
  }, [allProjects, defaultCwd])
  /* eslint-enable react-hooks/set-state-in-effect */

  // Refocus the search input whenever the dialog (re)opens. useExitPresence
  // keeps the component mounted through the ~180ms exit animation, so a rapid
  // close→reopen (Esc then Ctrl+Shift+O within the exit window) would otherwise
  // leave the input unfocused — the mount-only effect wouldn't re-run. Gating
  // on `open` re-fires on each true transition.
  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  // The inner content is identical across variants; only the wrapper chrome
  // differs. The 'panel' variant delegates backdrop/Esc/focus-trap/exit
  // animation to <PanelOverlay> (column-scoped to the hosting chat panel);
  // the 'modal' variant is the full-app centered modal for the global /
  // empty-state flow.
  const content = (
    <>
      <div className="modal-header">
        <h3>{t('resume.title')}</h3>
        <button
          className="btn btn-icon-sm"
          onClick={onCancel}
          aria-label={t('resume.closeAria')}
        >
          <IconX size={14} />
        </button>
      </div>

      <div className="modal-section">
        <input
          ref={inputRef}
          className="input"
          type="text"
          placeholder={t('resume.searchPlaceholder')}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setPendingImport(null)
            setImportError(null)
            reset()
          }}
          aria-label={t('resume.searchAria')}
        />

        {defaultCwd && (
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              marginTop: 8,
              fontSize: 'var(--fs-base)',
              color: 'var(--fg-muted)',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={allProjects}
              onChange={(e) => setAllProjects(e.target.checked)}
            />
            {t('resume.allProjects')}
            {allProjects ? '' : <> {t('resume.showing', { path: shortenPath(defaultCwd) })}</>}
          </label>
        )}

        {pendingImport && (
          <div
            role="alertdialog"
            aria-label={t('resume.importConfirmAria')}
            style={{
              marginTop: 10,
              padding: 12,
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elev-2)',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('resume.importTitle')}</div>
            <div className="truncate" title={pendingImport.title || pendingImport.preview}>
              {pendingImport.title || pendingImport.preview || pendingImport.sourceId}
            </div>
            <div className="palette-item-hint truncate" style={{ display: 'block', marginTop: 4 }}>
              {importerLabel(pendingImport)} · {pendingImport.format} · {pendingImport.sourceId}
            </div>
            <div className="palette-item-hint" style={{ display: 'block', marginTop: 2 }}>
              {shortenPath(pendingImport.cwd)} · {formatRelativeFromMs(pendingImport.updatedAt)} ·{' '}
              {formatBytes(pendingImport.bytes)}
            </div>
            {pendingImport.preview && (
              <div className="palette-item-hint truncate" style={{ display: 'block', marginTop: 6 }} title={pendingImport.preview}>
                {pendingImport.preview}
              </div>
            )}
            {importError && (
              <div className="palette-empty" style={{ padding: '6px 0 0', textAlign: 'left', color: 'var(--danger)' }}>
                {t('resume.importFailed', { error: importError })}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setPendingImport(null)
                  setImportError(null)
                }}
                disabled={importing}
                autoFocus
              >
                {t('action.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => { void importTranscript(pendingImport) }}
                disabled={importing}
              >
                {importing ? t('resume.importing') : t('resume.importResume')}
              </button>
            </div>
          </div>
        )}

        <div
          className="palette-list"
          ref={listRefMerged}
          role="listbox"
          aria-label={t('resume.listAria')}
          style={{ marginTop: 10, overflowY: 'auto' }}
        >
          <div className="resume-list-content" ref={listContentRef} role="presentation">
          {loading && <div className="palette-empty">{t('resume.loading')}</div>}
          {!loading && error && (
            <div className="palette-empty">
              {t('resume.loadSessionsFailed', { error })}
            </div>
          )}
          {!importLoading && importLoadError && (
            <div className="palette-empty">
              {t('resume.loadTranscriptsFailed', { error: importLoadError })}
            </div>
          )}
          {visibleRows.map((row, i) => {
            if (row.kind === 'import') {
              const s = row.transcript
              const label = s.title || s.preview || s.sourceId.slice(0, 12)
              return (
                <button
                  key={`import:${s.importerId}:${s.ref}`}
                  data-resume-index={i}
                  className={`palette-item${i === activeIndex ? ' selected' : ''}`}
                  role="option"
                  aria-selected={i === activeIndex}
                  onMouseEnter={() => hover(i)}
                  onClick={() => {
                    hover(i)
                    activateRow(row)
                  }}
                  title={t('resume.importFrom', { name: importerLabel(s) })}
                  style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2, width: '100%' }}
                >
                  <span
                    className="palette-item-label truncate"
                    style={ROW_LABEL_STYLE}
                  >
                    <span className="truncate" style={{ flex: 1, minWidth: 0 }}>
                      {label}
                    </span>
                    <span className="resume-badge">{importerLabel(s)}</span>
                  </span>
                  {s.preview && (
                    <span className="palette-item-hint truncate" style={PROMPT_PREVIEW_STYLE} title={s.preview}>
                      {s.preview}
                    </span>
                  )}
                  <span
                    className="palette-item-hint"
                    style={{ display: 'flex', gap: 8, fontSize: 'var(--fs-xs)', maxWidth: '100%' }}
                  >
                    <span className="truncate" style={{ minWidth: 0 }} title={s.cwd}>
                      {shortenPath(s.cwd)}
                    </span>
                    <span style={{ flexShrink: 0 }}>· {formatRelativeFromMs(row.timestamp)}</span>
                  </span>
                </button>
              )
            }

            const s = row.session
            const label = s.title || s.firstPrompt || s.sessionId.slice(0, 12)
            return (
              <button
                key={`native:${s.sessionId}`}
                data-resume-index={i}
                className={`palette-item${i === activeIndex ? ' selected' : ''}`}
                role="option"
                aria-selected={i === activeIndex}
                disabled={s.terminated && !s.canRetryResume}
                onMouseEnter={() => hover(i)}
                onClick={() => choose(s)}
                style={{
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 2,
                  opacity: s.terminated && !s.canRetryResume ? 0.5 : 1,
                }}
              >
                <span
                  className="palette-item-label truncate"
                  style={ROW_LABEL_STYLE}
                >
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      flex: 1,
                    }}
                  >
                    {label}
                  </span>
                  {s.running && <span className="resume-badge resume-badge-running">
                    {t('resume.statusRunning')}
                  </span>}
                  {s.terminated && !s.canRetryResume && <span className="resume-badge">{t('resume.statusEnded')}</span>}
                  {s.terminated && s.canRetryResume && <span className="resume-badge">{t('resume.statusRetry')}</span>}
                  {!s.known && !s.terminated && (
                    <span className="resume-badge">{s.provider === 'native' ? t('resume.native') : 'CLI'}</span>
                  )}
                </span>
                {/* First / last user prompt previews (display-only). The
                    server condenses both sides and already suppresses
                    lastPrompt when it equals firstPrompt, so the client
                    renders verbatim. The FIRST line is skipped on untitled
                    rows — the label fallback already IS the first prompt.
                    display:block + maxWidth:100% override the hint class's
                    inline default (max-width: 200px) so each preview spans
                    the full row and truncates via .truncate. */}
                {s.title && s.firstPrompt && (
                  <span
                    className="palette-item-hint truncate"
                    style={PROMPT_PREVIEW_STYLE}
                    title={s.firstPrompt}
                  >
                    {s.firstPrompt}
                  </span>
                )}
                {s.lastPrompt && (
                  <span
                    className="palette-item-hint truncate"
                    style={PROMPT_PREVIEW_STYLE}
                    title={s.lastPrompt}
                  >
                    → {s.lastPrompt}
                  </span>
                )}
                {/* cwd · time · branch meta row. maxWidth:100% overrides
                    the hint class's 200px cap (same reason as the prompt
                    previews above): as a flex container its overflow is
                    hard-clipped, not ellipsized, so the cap used to slice
                    the branch name mid-glyph. The path shrinks with an
                    ellipsis (minWidth:0 lets it go below content width);
                    time/branch never shrink. */}
                <span
                  className="palette-item-hint"
                  style={{ display: 'flex', gap: 8, fontSize: 'var(--fs-xs)', maxWidth: '100%' }}
                >
                  {s.cwd && (
                    <span className="truncate" style={{ minWidth: 0 }} title={s.cwd}>
                      {shortenPath(s.cwd)}
                    </span>
                  )}
                  <span style={{ flexShrink: 0 }}>· {formatRelativeFromMs(row.timestamp)}</span>
                  {s.gitBranch && <span style={{ flexShrink: 0 }}>· {s.gitBranch}</span>}
                </span>
              </button>
            )
          })}
          {!loading && !importLoading && !error && !importLoadError && visibleRows.length === 0 && (
            <div className="palette-empty">{t('resume.noResults')}</div>
          )}
          {importLoading && (
            <div className="palette-empty">{t('resume.loadingTranscripts')}</div>
          )}
          {importDiagnostics.map((d) => (
            <div key={`${d.importerId}:${d.message}`} className="palette-item-hint" style={{ padding: '2px 12px' }}>
              {d.importerId}: {d.message}
            </div>
          ))}
          </div>
        </div>
      </div>

      <div className="modal-footer">
        <span className="hint hint-keys">
          <span>{t('resume.hintNavigate')}</span>
          <span>{t('resume.hintEnter')}</span>
          <span>{t('resume.hintEscape')}</span>
        </span>
      </div>
    </>
  )

  if (variant === 'panel') {
    return (
      <PanelOverlay
        open={open}
        onClose={onCancel}
        ariaLabel={t('resume.aria')}
        panelClassName="resume-overlay-panel"
        onKeyDown={handleDialogKeyDown}
        onEscape={handleEscape}
      >
        {content}
      </PanelOverlay>
    )
  }

  return (
    <Overlay
      variant="modal"
      cardClassName="modal-resume-session"
      ariaLabel={t('resume.aria')}
      open={open}
      onClose={onCancel}
      onKeyDown={handleDialogKeyDown}
      escapeBehavior="custom"
      onEscape={handleEscape}
    >
      {content}
    </Overlay>
  )
}
