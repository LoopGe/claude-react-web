// Uploads Manager dialog — app-level inventory of composer file uploads.
//
// Lists every recorded upload (id-keyed registry on the server) with
// provenance (cwd tail + session title snapshot), per-row View file /
// Copy path / Delete, a "Clean missing entries" batch action, and
// client-derived usage stats. Fetch-on-open via useUploads — no WS
// subscription. The row eye opens the upload in the focused panel's resource
// preview (an `upload`-protocol tab — see ResourceUploadBody), not a dialog-
// scoped modal; the portalled 'modal' surface stacks above this card and
// outlives it.
//
// Shell reuses the Overlay 'perm' variant (.perm-overlay/.perm-card) and
// the modal-header/modal-section family, so dark/light theming comes from
// the shared sheets; only the row layout gets scoped CSS
// (src/styles/uploads-manager.css).

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Overlay } from './Overlay'
import { ConfirmDialog } from './ConfirmDialog'
import { HoverHint } from './HoverHint'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { writeClipboard } from '../hooks/useCopy'
import { useUploads } from '../hooks/useUploads'
import { useUploadQueue, startUploads, dismissItem, consumeCompletion, type BatchCompletion } from '../hooks/useUploadQueue'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { useOpenResource } from '../resources/context'
import { uploadResource } from '../../shared/resource-address'
import { SidePanelDockContext } from '../side-panel/dock-context'
import { formatBytes, formatRelativeTime } from '../utils/format'
import type { UploadListItem } from '../../shared/uploads'
import {
  IconCopy,
  IconEye,
  IconFolderSearch,
  IconLoader,
  IconPaperclip,
  IconTrash,
  IconX,
} from './icons/ToolIcons'

/** Tail of the cwd for display: last two segments. */
function cwdTail(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts.length <= 2 ? cwd : `…/${parts.slice(-2).join('/')}`
}

interface Props {
  open?: boolean
  onClose: () => void
  /** Session whose resource strip receives the eye's preview tab — the app
   *  passes `focusedId ?? openIds[0]`, the same selection rule as the header
   *  ResourcePreviewButton beside this dialog's opener. Null (no open panel)
   *  disables the eyes: the resource host is per-panel, so with no panel there
   *  is nowhere for the tab to live. */
  resourceSessionId?: string | null
}

export function UploadsManagerDialog({ open = true, onClose, resourceSessionId = null }: Props) {
  const { uploads, error, refresh, remove, removeMany } = useUploads(open)
  const toast = useToast()
  const tRuntime = useT('runtime')
  const openResource = useOpenResource()
  const sidePanelDocked = useContext(SidePanelDockContext)
  const { items, lastCompletion } = useUploadQueue()

  const [filter, setFilter] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<UploadListItem | null>(null)
  const [cleanMissingOpen, setCleanMissingOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // When the dialog opens, consume (clear) any stale lastCompletion so
  // no toast/auto-close fires for a batch the user wasn't watching.
  useEffect(() => {
    if (open) consumeCompletion()
  }, [open])

  // ── Completion effect ──────────────────────────────────────────────
  // Capture completion data BEFORE consumeCompletion() — the notify()
  // it calls can trigger synchronous re-renders that empty `items`.
  const processedCompletionRef = useRef<BatchCompletion | null>(null)
  useEffect(() => {
    if (!lastCompletion || lastCompletion === processedCompletionRef.current) return
    const { allSucceeded, paths, autoClose } = lastCompletion
    const failed = items.filter((it) => it.status === 'error').length
    processedCompletionRef.current = lastCompletion
    consumeCompletion()
    void (async () => {
      await refresh()
      if (allSucceeded) {
        toast.success(tRuntime.plural('uploads.pathsCopied', paths.length, { count: paths.length }))
        if (autoClose) onClose()
      } else {
        toast.error(tRuntime.plural('uploads.uploadFailed', failed, { count: failed }))
      }
    })()
  }, [lastCompletion, refresh, toast, onClose, items, tRuntime])

  // ── Drag handlers (mirroring Chat.tsx composer drop zone) ──────────
  const onDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      setDragOver(true)
    },
    [],
  )

  const onDragLeave = useCallback(
    (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
      setDragOver(false)
    },
    [],
  )

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      const files = Array.from(e.dataTransfer.files)
      if (files.length > 0) void startUploads(files, { t: tRuntime })
    },
    [tRuntime],
  )

  // ── Paperclip file input ───────────────────────────────────────────
  const onFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? [])
      if (files.length > 0) void startUploads(files, { t: tRuntime })
      // Reset so the same file can be picked again.
      e.target.value = ''
    },
    [tRuntime],
  )

  const rows = useMemo(() => {
    const list = uploads ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.cwd.toLowerCase().includes(q) ||
        u.sessionTitle.toLowerCase().includes(q),
    )
  }, [uploads, filter])

  const stats = useMemo(() => {
    const list = uploads ?? []
    return {
      count: list.length,
      bytes: list.reduce((s, u) => s + u.size, 0),
      missing: list.filter((u) => !u.exists).length,
    }
  }, [uploads])

  // Shared by the header text and its title: the span ellipsizes on narrow
  // viewports, so the tooltip keeps the full aggregate readable.
  const statsText = `${stats.count} ${stats.count === 1 ? 'file' : 'files'} · ${formatBytes(stats.bytes)}`

  // The body height tweens between content changes: the fetch-on-open
  // loading→list swap, the in-flight progress section mounting/clearing, the
  // filter shrinking the list, and row deletes. A persistent box wraps the
  // whole conditional region so the loading→list swap animates (the list alone
  // only mounts after the fetch). The measure caps at the .perm-card ceiling
  // (pin-independent); the observer watches the content-sized wrapper.
  //
  // The nested ConfirmDialog renders as a CHILD of this card (its absolute
  // .perm-overlay backdrop is card-scoped). While it is mounted it enters the
  // cap's chrome sum and collapses the ceiling, so the measure refuses
  // (returns null) until it closes — the height change behind a nested modal
  // rebases cleanly on close rather than tweening to a poisoned target. (The
  // resource preview the eye opens is a portalled surface OUTSIDE the card —
  // it never touches this measurement.)
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  // Same overlay scrollbar every other dialog uses; without it a long upload
  // list shows the native 10px scrollbar instead of the project's floating thumb.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const nestedOverlayOpen = deleteTarget !== null || cleanMissingOpen
  const measureBodyHeight = useCallback(() => {
    if (nestedOverlayOpen) return null
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.perm-card') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [nestedOverlayOpen])
  const bodyAnimationKey = `${uploads === null}|${error !== null}|${rows.length}|${items.length}|${filter}|${nestedOverlayOpen}`
  useAutoHeightTransition(bodyRef, bodyAnimationKey, {
    measureTargetHeight: measureBodyHeight,
    observe: bodyContentRef,
  })

  const viewFile = (u: UploadListItem) => {
    // The button is disabled without a session; the narrowing is for types.
    if (resourceSessionId === null) return
    openResource(resourceSessionId, uploadResource({ id: u.id, name: u.name, size: u.size }))
    // Docked previews open in the side panel UNDER this modal, so the
    // manager steps aside; the modal host stacks above it and stays.
    if (sidePanelDocked) onClose()
  }

  const copyPath = async (u: UploadListItem) => {
    // Plain `writeClipboard`: this row reports BOTH outcomes itself, with
    // wording that names the fallback ("select the path manually").
    if (await writeClipboard(u.path)) toast.success(tRuntime('uploads.pathCopied'))
    else toast.error(tRuntime('uploads.copyFailed'))
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setBusy(true)
    try {
      await remove(deleteTarget.id)
      setDeleteTarget(null)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const confirmCleanMissing = async () => {
    if (!uploads) return
    const ids = uploads.filter((u) => !u.exists).map((u) => u.id)
    setBusy(true)
    try {
      await removeMany(ids)
      toast.success(tRuntime.plural('uploads.removedMissing', ids.length, { count: ids.length }))
      setCleanMissingOpen(false)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Overlay
      variant="perm"
      open={open}
      onClose={onClose}
      ariaLabel="Uploaded files"
      cardClassName={`uploads-manager-card${dragOver ? ' uploads-manager-drag' : ''}`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="modal-header">
        <h3>
          <IconFolderSearch size={16} aria-hidden /> Uploaded files
        </h3>
        <HoverHint label={statsText} side="bottom">
          <span className="uploads-stats truncate">
            {statsText}
          </span>
        </HoverHint>
        {/* Paperclip: dialog-level action, so it lives in the header next
            to Close rather than in the toolbar row (where the conditional
            "Clean missing entries" button pushed it into the middle). */}
        <HoverHint label="Upload files" side="bottom">
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Upload files"
            onClick={() => fileInputRef.current?.click()}
          >
            <IconPaperclip size={16} />
          </button>
        </HoverHint>
        <button type="button" className="btn btn-icon" onClick={onClose} aria-label="Close">
          <IconX size={16} />
        </button>
        {/* Hidden file input driven by the paperclip button above. Kept at
            the end of the header; useFocusTrap also skips hidden inputs
            when computing its Tab-wrap boundaries. */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={onFileInputChange}
        />
      </div>

      {/* Persistent animated body: wraps the whole conditional region (progress,
          loading/error, toolbar, list) so the loading→list swap tweens. The
          content wrapper is content-sized; the body is the scroll container. */}
      <div className="uploads-body" ref={bodyRefMerged}>
      <div className="uploads-body-content" ref={bodyContentRef}>
      {/* ── In-flight upload progress ─────────────────────────────── */}
      {items.length > 0 && (
        <div className="modal-section uploads-progress-section">
          {items.map((it) => {
            const pct = it.total > 0 ? Math.round((it.loaded / it.total) * 100) : 0
            return (
              <div key={it.key} className={`uploads-progress-row uploads-progress-${it.status}`}>
                <span className="uploads-progress-name">{it.name}</span>
                {it.status === 'uploading' && (
                  <div className="uploads-progress-bar">
                    <div className="uploads-progress-fill" style={{ transform: `scaleX(${Math.min(Math.max(pct, 0), 100) / 100})` }} />
                  </div>
                )}
                {it.status === 'done' && (
                  <span className="uploads-progress-done">&#10003;</span>
                )}
                {it.status === 'error' && (
                  <>
                    <span className="uploads-progress-error">{it.error}</span>
                    <button
                      type="button"
                      className="btn btn-icon uploads-progress-dismiss"
                      aria-label="Dismiss"
                      onClick={() => dismissItem(it.key)}
                    >
                      <IconX size={12} />
                    </button>
                  </>
                )}
              </div>
            )
          })}
        </div>
      )}

      {uploads === null && error === null && (
        <div className="modal-section uploads-state">
          <IconLoader size={16} className="glyph-spin" /> Loading…
        </div>
      )}

      {error !== null && (
        <div className="modal-section uploads-state">
          <span>{error}</span>
          <button type="button" className="btn" onClick={() => void refresh()}>
            Retry
          </button>
        </div>
      )}

      {uploads !== null && (
        <>
          <div className="modal-section uploads-toolbar">
            <input
              className="input"
              type="text"
              placeholder="Filter by name, cwd, or session…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filter uploads"
            />
            {stats.missing > 0 && (
              <button type="button" className="btn" onClick={() => setCleanMissingOpen(true)}>
                Clean missing entries
              </button>
            )}
          </div>

          {uploads.length === 0 && items.length === 0 && (
            <div className="modal-section uploads-state uploads-empty">
              No files uploaded yet. Attach files from any composer's paperclip, or drop files here
              to add them to the shared folder.
            </div>
          )}

          {uploads.length > 0 && (
            <div className="uploads-list">
              {rows.length === 0 && <div className="uploads-state">No uploads match the filter.</div>}
              {rows.map((u) => (
              <div key={u.id} className={`uploads-row${u.exists ? '' : ' uploads-row-missing'}`}>
                <div className="uploads-row-main">
                  <span className="uploads-name">
                    {u.name}
                    {!u.exists && <span className="uploads-missing-badge">missing</span>}
                    {u.origin === 'common' && <span className="uploads-common-badge">common</span>}
                  </span>
                  <HoverHint label={u.path} side="top" align="start">
                    <span className="uploads-meta truncate">
                      {u.origin === 'common'
                        ? `${formatBytes(u.size)} · ${formatRelativeTime(new Date(u.uploadedAt).toISOString())}`
                        : <>
                            {formatBytes(u.size)} · {cwdTail(u.cwd)}
                            {u.sessionTitle ? ` · ${u.sessionTitle}` : ''} ·{' '}
                            {formatRelativeTime(new Date(u.uploadedAt).toISOString())}
                          </>
                      }
                    </span>
                  </HoverHint>
                </div>
                <div className="uploads-row-actions">
                  <HoverHint
                    label={
                      resourceSessionId === null
                        ? 'Preview opens in a chat panel — open one first'
                        : 'View file'
                    }
                    side="left"
                  >
                    <button
                      type="button"
                      className="btn btn-icon"
                      aria-label="View file"
                      disabled={!u.exists || resourceSessionId === null}
                      onClick={() => viewFile(u)}
                    >
                      <IconEye size={14} />
                    </button>
                  </HoverHint>
                  <HoverHint label="Copy absolute path" side="left">
                    <button
                      type="button"
                      className="btn btn-icon"
                      aria-label="Copy path"
                      onClick={() => void copyPath(u)}
                    >
                      <IconCopy size={14} />
                    </button>
                  </HoverHint>
                  <HoverHint label="Delete file" side="left">
                    <button
                      type="button"
                      className="btn btn-icon"
                      aria-label="Delete file"
                      onClick={() => setDeleteTarget(u)}
                    >
                      <IconTrash size={14} />
                    </button>
                  </HoverHint>
                </div>
              </div>
            ))}
            </div>
          )}
        </>
      )}
      </div>
      </div>

      {deleteTarget && (
        <ConfirmDialog
          title="Delete uploaded file?"
          message={
            <>
              This permanently deletes the file from disk:
              <br />
              <code>{deleteTarget.path}</code>
            </>
          }
          confirmLabel="Delete"
          destructive
          busy={busy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {cleanMissingOpen && (
        <ConfirmDialog
          title="Clean missing entries?"
          message={
            <>
              {stats.missing} registry {stats.missing === 1 ? 'entry' : 'entries'} point to files
              that no longer exist on disk. They will be removed from the list (the files are
              already gone).
            </>
          }
          confirmLabel={`Clean ${stats.missing} ${stats.missing === 1 ? 'entry' : 'entries'}`}
          destructive
          busy={busy}
          onConfirm={() => void confirmCleanMissing()}
          onCancel={() => setCleanMissingOpen(false)}
        />
      )}
    </Overlay>
  )
}
