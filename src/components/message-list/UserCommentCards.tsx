// One-piece prompt-comment cards rendered under a sent user message that
// carries `metadata.comments` (Quote / File / Note records). The message's
// displayed prose comes from `metadata.body`; the quote/comment pairs live
// here instead of being parsed back out of the wire text.
//
// Each card is clickable: it opens the shared AnnotationCommentPopover
// anchored to the card (edit comment / Delete removes the entry). Saving and
// deleting write through `PUT /sessions/:id/messages/:messageUuid/comments`;
// the server updates SessionMeta.messageMetadata and broadcasts, and a local
// override keeps the card responsive until that frame lands.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AnchorRect } from '../AnchoredPopover'
import { AnnotationCommentPopover } from '../AnnotationCommentPopover'
import { Markdown } from '../Markdown'
import { useT } from '../../i18n/useT'
import { api } from '../../hooks/useApi'
import { countMatches, extractPlainText } from '../../search'
import { truncate } from '../../utils/text'
import { PROMPT_COMMENT_MAX, type PromptComment } from '../../../shared/prompt-comments'

export interface UserCommentCardsProps {
  /** Durable user message uuid (the SessionMeta.messageMetadata key). */
  messageUuid: string
  comments: readonly PromptComment[]
  /** Owning session id (PUT route); absent → editing is disabled. */
  sessionId?: string
  searchQuery?: string
  /** Local active-match ordinal inside the cards (body matches consumed
   *  first); undefined when the active hit is elsewhere. */
  activeMatchInCards?: number
}

function headerTextOf(comment: PromptComment): string {
  if (comment.type === 'quote') return comment.text
  if (comment.type === 'file') {
    if (comment.selection === undefined) return comment.path
    const { startLine, endLine } = comment.selection
    return startLine === endLine ? `${comment.path}:${startLine}` : `${comment.path}:${startLine}-${endLine}`
  }
  return comment.title ?? comment.label
}

function commentTextOf(comment: PromptComment): string {
  return comment.comment ?? ''
}

function toAnchorRect(rect: DOMRect): AnchorRect {
  return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height }
}

export const UserCommentCards = memo(function UserCommentCards({
  messageUuid,
  comments,
  sessionId,
  searchQuery,
  activeMatchInCards,
}: UserCommentCardsProps) {
  const t = useT('transcript')
  const [override, setOverride] = useState<PromptComment[] | null>(null)
  const commentsKey = JSON.stringify(comments)
  // Server metadata is authoritative: once the broadcast refreshes the
  // comments prop, drop the optimistic local copy.
  useEffect(() => {
    setOverride(null)
  }, [commentsKey])
  const list = override ?? comments

  const [editing, setEditing] = useState<{ index: number; anchor: AnchorRect } | null>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const closeEditing = useCallback(() => {
    triggerRef.current = null
    setEditing(null)
  }, [])

  const persist = useCallback((next: PromptComment[]) => {
    if (sessionId === undefined) return
    setOverride(next)
    void api.put(`/sessions/${sessionId}/messages/${messageUuid}/comments`, { comments: next })
      .catch((err: unknown) => {
        // The session store stays authoritative; drop the optimistic copy.
        console.warn('prompt comment update failed', err)
        setOverride(null)
      })
  }, [messageUuid, sessionId])

  const openEditor = useCallback((index: number, trigger: HTMLElement) => {
    if (sessionId === undefined) return
    triggerRef.current = trigger
    setEditing({ index, anchor: toAnchorRect(trigger.getBoundingClientRect()) })
  }, [sessionId])

  const handleSave = useCallback((text: string) => {
    if (editing === null) return
    const current = list[editing.index]
    if (current === undefined) {
      closeEditing()
      return
    }
    const trimmed = text.trim()
    const updated: PromptComment = current.type === 'quote'
      ? { ...current, ...(trimmed === '' ? {} : { comment: trimmed }) }
      : { ...current, comment: trimmed }
    const next = list.map((c, i) => (i === editing.index ? updated : c))
    persist(next)
    closeEditing()
  }, [editing, list, persist, closeEditing])

  const handleDelete = useCallback(() => {
    if (editing === null) return
    persist(list.filter((_, i) => i !== editing.index))
    closeEditing()
  }, [editing, list, persist, closeEditing])

  // Search-highlight ordinals: header text then comment text per card, in
  // the same order the cards render.
  const active = useMemo(() => {
    const q = searchQuery?.trim()
    if (!q || activeMatchInCards == null || activeMatchInCards < 0) return null
    let remaining = activeMatchInCards
    for (let i = 0; i < list.length; i++) {
      const c = list[i]!
      const headerCount = countMatches(extractPlainText(headerTextOf(c)), q)
      if (remaining < headerCount) return { index: i, field: 'header' as const, ordinal: remaining }
      remaining -= headerCount
      const bodyCount = countMatches(extractPlainText(commentTextOf(c)), q)
      if (remaining < bodyCount) return { index: i, field: 'body' as const, ordinal: remaining }
      remaining -= bodyCount
    }
    return null
  }, [list, searchQuery, activeMatchInCards])

  if (list.length === 0) return null
  const editingComment = editing === null ? undefined : list[editing.index]

  return (
    <div className="prompt-comments" data-text-interaction-exclude="">
      {list.map((comment, index) => {
        const header = headerTextOf(comment)
        const body = commentTextOf(comment)
        const headerActive = active !== null && active.index === index && active.field === 'header'
          ? active.ordinal
          : undefined
        const bodyActive = active !== null && active.index === index && active.field === 'body'
          ? active.ordinal
          : undefined
        const clickable = sessionId !== undefined
        return (
          <div
            key={`${comment.type}:${index}`}
            className={`prompt-comment-card${clickable ? ' prompt-comment-card-clickable' : ''}`}
            role={clickable ? 'button' : undefined}
            tabIndex={clickable ? 0 : undefined}
            aria-label={clickable ? t('quote.comment.editCardAria', { quote: truncate(header, 60) }) : undefined}
            onClick={clickable ? (e) => openEditor(index, e.currentTarget) : undefined}
            onKeyDown={clickable
              ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    openEditor(index, e.currentTarget)
                  }
                }
              : undefined}
          >
            {comment.type === 'quote' ? (
              <div className="prompt-comment-quote" title={header}>
                <Markdown text={header} breaks searchQuery={searchQuery} activeMatchIdx={headerActive} />
              </div>
            ) : (
              <div className="prompt-comment-source" title={header}>
                {comment.type === 'file' ? (
                  <>
                    <span className="prompt-comment-path">{comment.path}</span>
                    {comment.selection !== undefined && (
                      <span className="prompt-comment-lines">
                        {comment.selection.startLine === comment.selection.endLine
                          ? `:${comment.selection.startLine}`
                          : `:${comment.selection.startLine}-${comment.selection.endLine}`}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="prompt-comment-path">{header}</span>
                )}
              </div>
            )}
            {body !== '' && (
              <div className="prompt-comment-text">
                <Markdown text={body} breaks searchQuery={searchQuery} activeMatchIdx={bodyActive} />
              </div>
            )}
          </div>
        )
      })}
      {editing !== null && editingComment !== undefined && (
        <AnnotationCommentPopover
          key={`${messageUuid}:${editing.index}`}
          quote={editingComment.type === 'quote' ? editingComment.text : undefined}
          header={editingComment.type === 'quote' ? undefined : (
            <div className="annotation-popover-source" title={headerTextOf(editingComment)}>
              {headerTextOf(editingComment)}
            </div>
          )}
          initialComment={commentTextOf(editingComment)}
          anchor={editing.anchor}
          triggerRef={triggerRef}
          existing
          maxLength={PROMPT_COMMENT_MAX}
          onSave={handleSave}
          onCancel={closeEditing}
          onDelete={handleDelete}
        />
      )}
    </div>
  )
})
