// Composer snippets manager. CRUD UI for the localStorage-backed list
// of reusable text blocks driven by useComposerSnippets.
//
// Layout: vertical list of existing snippets with inline edit + delete +
// move-up/down, followed by an "Add new" form. Mirrors the .perm-overlay /
// .perm-card / .modal-* structure used by ConfirmDialog and PromptDialog
// so it inherits dark/light theme handling without bespoke CSS.
//
// Close / dismiss handling deliberately routes through `tryClose`:
// pressing Escape, clicking the backdrop, or clicking the Close button
// all check `isDirty` (any unsaved edit or non-empty new-form draft)
// and switch the footer into a "Discard unsaved changes?" mode rather
// than silently destroying the work. This is in-band rather than a
// stacked ConfirmDialog because nested modals create focus-trap and
// z-index ambiguity that's not worth the complexity.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IconPencil, IconTrash, IconArrowUp, IconArrowDown } from './icons/ToolIcons'
import type { ComposerSnippet, ComposerSnippetsApi } from '../hooks/useComposerSnippets'
import { Overlay } from './Overlay'
import { HoverHint } from './HoverHint'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { useT } from '../i18n/useT'

interface Props {
  open?: boolean
  api: ComposerSnippetsApi
  onClose: () => void
}

export function SnippetsManagerDialog({ open = true, api, onClose }: Props) {
  const t = useT('chat')
  // Inline-edit state — only one snippet is editable at a time. The draft
  // is a local copy so cancelling cleanly reverts; on save we forward to
  // the api.
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editLabel, setEditLabel] = useState('')
  const [editContent, setEditContent] = useState('')

  // New-snippet form state.
  const [newLabel, setNewLabel] = useState('')
  const [newContent, setNewContent] = useState('')

  /** When the user has unsaved changes and tries to close, the footer
   *  flips to a "Discard?" prompt instead of unmounting. They can either
   *  go back to editing or confirm the discard. */
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)

  /** Ref on the new-form label input — used to override useFocusTrap's
   *  default first-focusable-child behaviour, which would otherwise
   *  land on the row-0 Move-up button (often disabled, always
   *  surprising). */
  const initialFocusRef = useRef<HTMLInputElement>(null)

  const startEdit = (s: ComposerSnippet) => {
    setEditingId(s.id)
    setEditLabel(s.label)
    setEditContent(s.content)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditLabel('')
    setEditContent('')
  }

  const commitEdit = () => {
    const id = editingId
    if (!id) return
    const label = editLabel.trim()
    const content = editContent
    if (!label || !content) return
    api.update(id, { label, content })
    cancelEdit()
  }

  const addNew = () => {
    const label = newLabel.trim()
    const content = newContent
    if (!label || !content) return
    api.add(label, content)
    setNewLabel('')
    setNewContent('')
  }

  const canAdd = newLabel.trim() !== '' && newContent !== ''
  const canCommitEdit = editLabel.trim() !== '' && editContent !== ''

  /** True when there's a real edit in progress whose draft would be lost
   *  on close. We compare against the persisted snippet rather than just
   *  checking `editingId !== null` so that "clicked Edit then immediately
   *  closed without typing" doesn't pester the user. */
  const isDirty = useMemo(() => {
    const editing = editingId ? api.snippets.find((s) => s.id === editingId) : null
    const editDirty = editing
      ? editLabel !== editing.label || editContent !== editing.content
      : false
    const addDirty = newLabel.trim() !== '' || newContent.trim() !== ''
    return editDirty || addDirty
  }, [editingId, editLabel, editContent, newLabel, newContent, api.snippets])

  const tryClose = useCallback(() => {
    if (isDirty) {
      setConfirmingDiscard(true)
    } else {
      onClose()
    }
  }, [isDirty, onClose])

  // The list grows/shrinks as rows are added/deleted and as a row expands into
  // the inline edit form (input + textarea + actions). Tween its height instead
  // of jumping. The measure caps at the .perm-card ceiling (pin-independent);
  // the observer watches the content-sized wrapper. confirmingDiscard re-measures
  // so a footer swap that changes the ceiling (card capped) tweens the list too.
  const listRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  // Same overlay scrollbar every other dialog uses; without it a long snippet
  // list shows the native 10px scrollbar instead of the project's floating thumb.
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  const listRefMerged = useMergedRef(listRef, setListOs)
  const measureListHeight = useCallback(() => {
    const list = listRef.current
    const content = listContentRef.current
    const card = list?.closest('.perm-card') as HTMLElement | null
    if (!list || !content || !card) return null
    return measureCappedContentHeight(list, content, card)
  }, [])
  const listAnimationKey = `${api.snippets.length}|${editingId ?? ''}|${confirmingDiscard}`
  useAutoHeightTransition(listRef, listAnimationKey, {
    measureTargetHeight: measureListHeight,
    observe: listContentRef,
  })

  // Override the focus trap's default first-focusable-child behaviour. The
  // trap's effect also runs after mount; this one runs after-after so it
  // wins. We also intentionally don't re-focus on every state change — the
  // user may have moved focus elsewhere and we shouldn't yank it back.
  useEffect(() => {
    initialFocusRef.current?.focus()
  }, [])

  return (
    <Overlay
      variant="perm"
      ariaLabel={t('snippets.manage')}
      cardClassName="snippets-manager-card"
      open={open}
      onClose={tryClose}
    >
      <div className="modal-header">
        <h3>{t('snippets.title')}</h3>
      </div>

      <div className="modal-section snippets-manager-list" ref={listRefMerged}>
        <div className="snippets-manager-list-content" ref={listContentRef}>
        {api.snippets.length === 0 ? (
          <div className="snippets-manager-empty">{t('snippets.empty')}</div>
        ) : (
          api.snippets.map((s, i) => {
            const isEditing = editingId === s.id
            return (
              <div key={s.id} className={`snippet-row ${isEditing ? 'snippet-row-editing' : ''}`}>
                {isEditing ? (
                  <div className="snippet-edit-form">
                    <input
                      type="text"
                      className="input"
                      value={editLabel}
                      onChange={(e) => setEditLabel(e.target.value)}
                      aria-label={t('snippets.labelAria')}
                      placeholder={t('snippets.labelPlaceholder')}
                      autoFocus
                    />
                    <textarea
                      className="textarea"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      aria-label={t('snippets.contentAria')}
                      placeholder={t('snippets.contentPlaceholder')}
                      rows={4}
                    />
                    <div className="snippet-edit-actions">
                      <button type="button" className="btn" onClick={cancelEdit}>
                        {t('action.cancel')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={commitEdit}
                        disabled={!canCommitEdit}
                      >
                        {t('action.save')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="snippet-meta">
                      <div className="snippet-label">{s.label}</div>
                      <HoverHint label={s.content} side="top" align="start">
                        <div className="snippet-preview">{s.content}</div>
                      </HoverHint>
                    </div>
                    <div className="snippet-actions">
                      <HoverHint label={t('action.moveUp')} side="top">
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t('action.moveUp')}
                          disabled={i === 0}
                          onClick={() => api.move(i, -1)}
                        >
                          <IconArrowUp size={12} />
                        </button>
                      </HoverHint>
                      <HoverHint label={t('action.moveDown')} side="top">
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t('action.moveDown')}
                          disabled={i === api.snippets.length - 1}
                          onClick={() => api.move(i, 1)}
                        >
                          <IconArrowDown size={12} />
                        </button>
                      </HoverHint>
                      <HoverHint label={t('action.edit')} side="top">
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t('action.edit')}
                          onClick={() => startEdit(s)}
                        >
                          <IconPencil size={14} />
                        </button>
                      </HoverHint>
                      <HoverHint label={t('action.delete')} side="top">
                        <button
                          type="button"
                          className="btn btn-icon btn-danger"
                          aria-label={t('action.delete')}
                          onClick={() => api.remove(s.id)}
                        >
                          <IconTrash size={14} />
                        </button>
                      </HoverHint>
                    </div>
                  </>
                )}
              </div>
            )
          })
        )}
        </div>
      </div>

      <div className="modal-section snippets-manager-add">
        <div className="snippets-manager-add-title">{t('snippets.addTitle')}</div>
        <input
          ref={initialFocusRef}
          type="text"
          className="input"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          aria-label={t('snippets.labelAria')}
          placeholder={t('snippets.labelMenuPlaceholder')}
        />
        <textarea
          className="textarea"
          value={newContent}
          onChange={(e) => setNewContent(e.target.value)}
          aria-label={t('snippets.contentAria')}
          placeholder={t('snippets.contentCaretPlaceholder')}
          rows={3}
        />
        <div className="snippet-edit-actions">
          <button type="button" className="btn btn-primary" onClick={addNew} disabled={!canAdd}>
            {t('snippets.add')}
          </button>
        </div>
      </div>

      <div className="modal-footer">
        {confirmingDiscard ? (
          <>
            <span className="snippets-discard-warning">{t('snippets.discardTitle')}</span>
            <div className="snippets-discard-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmingDiscard(false)}
                autoFocus
              >
                {t('snippets.keepEditing')}
              </button>
              <button type="button" className="btn btn-danger" onClick={onClose}>
                {t('snippets.discard')}
              </button>
            </div>
          </>
        ) : (
          <button type="button" className="btn" onClick={tryClose}>
            {t('action.close')}
          </button>
        )}
      </div>
    </Overlay>
  )
}
