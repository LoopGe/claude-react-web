// Side Chat drawer — slides in from the right edge of the parent session's
// ChatPanel. Renders a lightweight message list + input for the ephemeral
// Side Chat session. Uses the same overlay pattern as SubagentOverlay.
//
// Task 7: the drawer no longer takes a `stream: ChatStream` prop. ChatPanel
// owns the Side Chat synchronization/permission lifecycle (it calls
// useSessionSynchronizer + usePermissionChannel at the panel level so the WS
// subscription stays alive across collapse/expand). The drawer receives only
// the narrow `paging: TranscriptPaging` (for OlderHistoryFloat) and
// `permissions: UsePermissionChannel`, and reads every transcript field
// itself via the session-bound wrappers + narrow selectors:
//   · SessionMessageList  — items / replayReady / plan / tool maps / seq window
//   · SessionWorkingBubble — activeSubagents / apiRetry
//   · useSessionCommands  — insertUserMessage / ackUserMessage / rollbackUserMessage
//   · useSessionStreamError — the projected error banner string
//   · useSessionField('activeSubagents') — the waiting/mountBubble computation
//   · useSessionField('planContent')    — the PermissionDialog's plan map
// Drawer components never call hub.subscribe.

import { memo, useEffect, useRef, useState, useCallback } from 'react'
import type { SessionInfo } from '../types'
import { SUPPORTED_IMAGE_MEDIA_TYPES } from '../../shared/image-media'
import type { TranscriptPaging } from '../session-sync/useSessionSynchronizer'
import type { UsePermissionChannel } from '../hooks/usePermissionChannel'
import { SessionMessageList } from './SessionMessageList'
import { SessionWorkingBubble } from './message-list/SessionWorkingBubble'
import { OlderHistoryFloat } from './message-list/transcript-chrome'
import { PermissionDialog } from './PermissionDialog'
import { PlanReviewDialog } from './PlanReviewDialog'
import { RichPromptInput } from './RichPromptInput'
import { pasteAtCaret } from './richPromptApi'
import { IconX, IconArrowLeft, IconArrowUp, IconSquare, IconLoader, IconPaperclip, IconChevronRight, IconTrash } from './icons/ToolIcons'
import { ComposerImagePreviews } from './ComposerImagePreviews'
import { QueuedMessages } from './QueuedMessages'
import { HoverHint } from './HoverHint'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { api } from '../hooks/useApi'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { usePastedImages } from '../hooks/usePastedImages'
import { usePastedTexts } from '../hooks/usePastedTexts'
import { usePastedTextEditing } from '../hooks/usePastedTextEditing'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { useSessionCommands } from '../hooks/useSessionCommands'
import { useSessionStreamError } from '../session-sync/useSessionStreamError'
import { useSessionField, useOptionalSessionField } from '../session-store/selectors'
import { AnimatePresence } from 'motion/react'
import { BottomCardMotion } from './BottomCardMotion'
import { shouldMountWorkingBubble } from '../utils/task-actions'
import { sessionTitleOrFallback } from '../utils/session-title'
import { buildOutgoingBody } from '../utils/message-body'
import { composeOutgoing } from '../utils/outgoing-text'
import { motionSuppressed } from '../utils/reduced-motion'
import { computeWaiting } from '../session-store/normalize'
import { hasTranscriptBackground } from '../session-store/sidechain-index'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { FileInput } from './ui/FormControls'

interface SendMessageResponse {
  ok: boolean
  message?: { uuid?: string; receivedAt?: number }
}

interface Props {
  session: SessionInfo
  parentSession: SessionInfo
  /** Narrow paging snapshot (loadingOlder / olderError / loadOlder) from
   *  ChatPanel's useSessionSynchronizer. Drives ONLY the OlderHistoryFloat —
   *  SessionMessageList receives loadingOlder / loadOlder as independent props
   *  so an olderError-only paging flip re-renders the caller (this drawer) for
   *  its float without re-rendering the wrapper. */
  paging: TranscriptPaging
  /** Permission state from the ChatPanel-level usePermissionChannel hook. */
  permissions: UsePermissionChannel
  /** True close — deletes the ephemeral session. */
  onClose: () => void
  /** Collapse — hides the drawer but keeps the session alive. */
  onCollapse: () => void
  /** Rendered as the side panel's Side chat page (wide viewports): fills its
   *  slot, no floating-dialog layer, and "back" leaves the page instead of
   *  collapsing a drawer. */
  docked?: boolean
  /** Hosting session's effective transcript detail; the side chat inherits it. */
  transcriptDetail?: TranscriptDetailMode
}

/** Owns the 12.5 Hz streamingContent subscription that drives the drawer's
 *  auto-scroll. Renders null — a flush re-renders ONLY this component, never
 *  the drawer body (editor/footer would otherwise re-render every
 *  LIVE_TURN_FLUSH). Subscribes to `items` (for length) and `streamingContent`
 *  itself — the drawer does not thread an itemsLength prop. */
function SideChatAutoScroll({ sessionId, bodyRef }: {
  sessionId: string
  bodyRef: React.RefObject<HTMLDivElement | null>
}) {
  const items = useSessionField(sessionId, 'items')
  const itemsLength = items.length
  const streamingContent = useOptionalSessionField(sessionId, 'streamingContent')
  useEffect(() => {
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [bodyRef, itemsLength, streamingContent])
  return null
}

export const SideChatDrawer = memo(function SideChatDrawer({
  session,
  parentSession,
  paging,
  permissions,
  onClose,
  onCollapse,
  docked = false,
  transcriptDetail,
}: Props) {
  const t = useT('chat')
  const [isExiting, setIsExiting] = useState(false)
  const [isCollapsing, setIsCollapsing] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  // Fallback overlay scrollbar for the drawer body. When <MessageList> is
  // present its Virtuoso scroller takes over (and has its own overlay); this
  // only shows a thumb when the body itself scrolls (e.g. empty drawer).
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const editorRef = useRef<HTMLDivElement>(null)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const pastedImages = usePastedImages(session.id)
  const toast = useToast()
  // Collapsed pastes: a long clipboard is replaced in the input by a
  // `[Pasted text #N]` reference whose body lives here and is spliced back in
  // on send, same as the main composer.
  const { add: addPastedText, expand: expandPastedText } = usePastedTexts()
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Paste policy — the rich editor handles Backspace/Delete/arrows natively.
  const { placePastedText } = usePastedTextEditing({ addPastedText })

  // Session-bound optimistic-delivery commands (the same five actions the old
  // useChatStream exposed). Stable per session store (WeakMap cache).
  const { insertUserMessage, ackUserMessage, rollbackUserMessage } = useSessionCommands(session.id)
  // Projected stream-error banner. Re-renders this drawer only when the store
  // error OR the hub status actually changes — not on every transcript flush.
  const streamError = useSessionStreamError(session.id)

  /** Waiting = a background subagent is still in flight after the side-chat
   *  turn ended. Uses the SHARED predicates (computeWaiting /
   *  shouldMountWorkingBubble) so the RULE is the main panel's, with the task
   *  leg deliberately zeroed out: the drawer passes no `onOpenTasks` (the Tasks
   *  overlay is owned by the main panel), and WorkingBubble renders the count
   *  pill only when `onOpenTasks` is present — so a wait driven purely by a
   *  background task record would be an empty `Waiting...` bar with no pill and
   *  no entry point.
   *
   *  The INPUTS are the drawer's own, not Chat's: `turnActive` is
   *  `session.working` alone — no optimistic `pendingTurnSince` bridge and no
   *  `activePhase` leg. That mirrors the drawer's existing behaviour (it can
   *  show nothing during an SDK auto-continuation turn while the main panel
   *  shows its bubble); it is not a claim that the two surfaces agree on which
   *  turns count. The transcript-side leg is shared (hasTranscriptBackground).
   *
   *  `activeSubagents` is read directly from the store (a narrow selector) so
   *  the drawer re-renders only when the subagent list actually changes — not
   *  on every streaming flush the old aggregate ChatStream pulled along.
   */
  const activeSubagents = useSessionField(session.id, 'activeSubagents')
  const hasBackgroundSubagent = hasTranscriptBackground(activeSubagents)
  const waiting = computeWaiting({
    turnActive: session.working,
    terminated: session.terminated,
    runningCount: 0,
    hasTranscriptBackground: hasBackgroundSubagent,
  })
  /** Same shared predicate as the main panel, task leg zeroed (see above). */
  const mountBubble = shouldMountWorkingBubble({
    turnActive: session.working,
    terminated: session.terminated,
    compacting: session.compacting === true,
    taskCount: 0,
    hasTranscriptBackground: hasBackgroundSubagent,
    hasLiveSyncSubagent: false,
  })
  // Mount rise-in + staggered exit for the bubble, same as the main panel,
  // via the shared BottomCardMotion wrapper (also the exit-only overflow
  // clip); AnimatePresence keeps it mounted through the exit. Snaps under
  // reduced motion.

  // Plan-content map for the PermissionDialog (plan-permission cards). Read
  // from the store so the drawer doesn't carry it off the aggregate stream.
  // Queued-not-published prompts dock above the editor here too — the side
  // chat is its own session/store and its sends queue the same way.
  const queuedItems = useSessionField(session.id, 'queuedItems')

  const handleSend = useCallback(async () => {
    // The same outgoing chokepoint as the main composer and scheduled sends:
    // expands live paste refs, keeps quote runs opaque (a quoted `[Pasted text
    // #N]` stays literal), and never trims into a quote's leading indent.
    const { text } = composeOutgoing(input, expandPastedText)
    if (sending) return
    if (pastedImages.pending) {
      toast.info(t('sideChat.imagesProcessing'))
      return
    }
    if (!text && pastedImages.images.length === 0) return
    setSending(true)
    // Optimistic insert — message appears immediately in the transcript, carrying
    // the full outgoing content (text + image refs) so a queued mid-turn send
    // renders its images before materialization (no text-only '(image)' stand-in).
    const outgoing = buildOutgoingBody(text, pastedImages.images)
    const pendingId = insertUserMessage('content' in outgoing ? outgoing.content : outgoing.text, session.working)
    try {
      const res: SendMessageResponse = await api.post<SendMessageResponse>(
        `/sessions/${session.id}/messages`,
        // clientOperationId lets applyQueuedMessage recognize this tab's own
        // queued placeholder (spec §8.3) — without it a mid-turn send paints a
        // duplicate queued bubble.
        { ...outgoing, clientOperationId: pendingId },
      )
      ackUserMessage(pendingId, res.message?.uuid ?? '', res.message?.receivedAt)
      setInput('')
      pastedImages.clear()
    } catch (e) {
      console.warn('Side Chat send failed:', (e as Error).message)
      rollbackUserMessage(pendingId)
    } finally {
      setSending(false)
    }
  }, [input, sending, session.id, session.working, insertUserMessage, ackUserMessage, rollbackUserMessage, pastedImages, expandPastedText, toast, t])

  const handleInterrupt = useCallback(async () => {
    try { await api.post(`/sessions/${session.id}/interrupt`, {}) } catch { /* */ }
  }, [session.id])

  /** Per-card queued-prompt withdrawal (the dock ×). Same server route as the
   *  main composer, scoped to the drawer's own session. */
  const handleCancelQueuedMessage = useCallback((uuid: string) => {
    void api.post(`/sessions/${session.id}/messages/${encodeURIComponent(uuid)}/withdraw`).catch(() => {
      toast.error(t('queued.cancelFailed'))
    })
  }, [session.id, toast, t])

  /** Per-card steer (the dock zap). Same server route as the main composer;
   *  `steered: false` just means the turn already ended — the prompt keeps its
   *  normal queue slot. */
  const handleSteerQueuedMessage = useCallback((uuid: string) => {
    void api
      .post<{ steered?: boolean }>(`/sessions/${session.id}/messages/${encodeURIComponent(uuid)}/steer`)
      .then((res) => {
        if (res?.steered !== true) toast.info(t('queued.steerMissed'))
      })
      .catch(() => {
        toast.error(t('queued.steerFailed'))
      })
  }, [session.id, toast, t])

  const drawerRef = useRef<HTMLDivElement>(null)
  const { surfaceId } = useFloatingSurface({
    kind: 'dialog',
    // Docked it is a side-panel page, not a floating dialog: no Esc dismiss,
    // no outside-press layering.
    active: !docked,
    phase: isExiting || isCollapsing ? 'exiting' : 'open',
    getContainer: () => drawerRef.current,
    onDismiss: () => setIsCollapsing(true),
    onEscape: isExiting || isCollapsing ? undefined : () => setIsCollapsing(true),
  })

  // Auto-scroll on new messages and streaming content lives in the
  // SideChatAutoScroll child below — the 12.5 Hz subscription must not sit on
  // the drawer root, or the whole drawer (editor, footer, buttons) re-renders
  // on every LIVE_TURN_FLUSH (review finding).

  // Auto-focus the editor on mount.
  useEffect(() => { editorRef.current?.focus() }, [])

  // When the user prefers reduced motion, CSS animations are disabled
  // (animation: none) so onAnimationEnd never fires. Skip straight to
  // the final callback so the drawer doesn't get stuck.
  // Docked has no drawer exit animation either (the side panel animates its
  // own page switch), so both paths finish immediately.
  const reduceMotion = motionSuppressed() || docked

  useEffect(() => {
    if (isCollapsing && reduceMotion) onCollapse()
  }, [isCollapsing, reduceMotion, onCollapse])

  useEffect(() => {
    if (isExiting && reduceMotion) onClose()
  }, [isExiting, reduceMotion, onClose])

  const handleExited = useCallback(() => { onClose() }, [onClose])
  const handleCollapsed = useCallback(() => { onCollapse() }, [onCollapse])
  const pendingHead = permissions.pending[0] ?? null

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      <div
        ref={drawerRef}
      className={`side-chat-drawer${docked ? ' side-chat-drawer-docked' : ''}${isExiting ? ' exiting' : ''}${isCollapsing ? ' collapsing' : ''}`}
      data-state={isExiting ? 'closing' : isCollapsing ? 'collapsing' : 'open'}
      onAnimationEnd={() => {
        if (isExiting) handleExited()
        else if (isCollapsing) handleCollapsed()
      }}
    >
      <SideChatAutoScroll sessionId={session.id} bodyRef={bodyRef} />
      {docked ? (
        // Docked header: the parent conversation is on screen beside the
        // panel, so "back" makes no sense — show what this thread forked
        // from, a Hide (leaves the page, thread kept) and a Delete.
        <div className="side-chat-drawer-header side-chat-docked-header">
          <div className="side-chat-docked-heading">
            <span className="side-chat-drawer-title">{t('sideChat.title')}</span>
            <span className="side-chat-docked-parent" title={sessionTitleOrFallback(parentSession)}>
              {sessionTitleOrFallback(parentSession)}
            </span>
          </div>
          <HoverHint label={t('sideChat.backTo', { name: sessionTitleOrFallback(parentSession) })} side="bottom">
            <button
              type="button"
              className="btn btn-icon"
              disabled={isExiting || isCollapsing}
              onClick={() => setIsCollapsing(true)}
              aria-label={t('sideChat.backTo', { name: sessionTitleOrFallback(parentSession) })}
            >
              <IconChevronRight size={14} />
            </button>
          </HoverHint>
          <HoverHint label={t('sideChat.closeDelete')} side="bottom">
            <button
              type="button"
              className="btn btn-icon"
              disabled={isExiting || isCollapsing}
              onClick={() => setIsExiting(true)}
              aria-label={t('sideChat.closeAria')}
            >
              <IconTrash size={14} />
            </button>
          </HoverHint>
        </div>
      ) : (
      <div className="side-chat-drawer-header">
        <HoverHint
          label={t('sideChat.backTo', { name: sessionTitleOrFallback(parentSession) })}
          side="bottom"
        >
          <button
            type="button"
            className="btn btn-sm side-chat-drawer-back"
            onClick={() => setIsCollapsing(true)}
          >
            <IconArrowLeft size={14} />
            <span className="side-chat-drawer-parent-title">
              {sessionTitleOrFallback(parentSession)}
            </span>
          </button>
        </HoverHint>
        <span className="side-chat-drawer-title">{t('sideChat.title')}</span>
        <HoverHint label={t('sideChat.closeDelete')} side="bottom">
          <button
            type="button"
            className="btn btn-icon"
            disabled={isExiting || isCollapsing}
            onClick={() => setIsExiting(true)}
            aria-label={t('sideChat.closeAria')}
          >
            <IconX size={14} />
          </button>
        </HoverHint>
      </div>
      )}

      {/* Positioned wrapper for the older-history float: the body below is
          the scroll container, so an absolutely-anchored pill inside it would
          scroll away with the content. The stage stays put. */}
      <div className="side-chat-drawer-stage">
        <OlderHistoryFloat
          loading={paging.loadingOlder}
          error={paging.olderError}
          onRetry={paging.loadOlder}
        />
        <div className="side-chat-drawer-body" ref={bodyRefMerged}>
        <SessionMessageList
          sessionId={session.id}
          transcriptDetail={transcriptDetail}
          loadingOlder={paging.loadingOlder}
          loadOlder={paging.loadOlder}
          working={session.working}
          transcriptRevealKey={session.id}
          emptyStateContent={(
            // Side Chat-specific empty state. The drawer is ephemeral —
            // closing it deletes the conversation — and most users only
            // discover this when they accidentally lose work. The empty
            // state is the natural place to teach that property before
            // they invest in a long thread.
            <div className="chat-messages-empty-side">
              <div className="chat-messages-empty-title">{t('sideChat.emptyTitle')}</div>
              <div className="chat-messages-empty-hint">{t('sideChat.ephemeralHint')}</div>
            </div>
          )}
        />
        <AnimatePresence initial={false}>
          {mountBubble && (
            <BottomCardMotion key="working-bubble" fixed>
              {/* Raw phase (no dwell) and no thinking-token hint — the
                  drawer's behaviour before the telemetry moved into the
                  leaf. SessionWorkingBubble subscribes to activeSubagents /
                  apiRetry itself; ChatPanel owns the sync lifecycle. */}
              <SessionWorkingBubble
                sessionId={session.id}
                active={session.working}
                startedAt={session.workingSince}
                recapping={session.compacting === true}
                waiting={waiting}
              />
            </BottomCardMotion>
          )}
        </AnimatePresence>
        </div>
      </div>

      {streamError && (
        <div className="error-bar u-shrink-0">
          {streamError}
        </div>
      )}

      {pendingHead?.kind === 'plan-review' && (
        <div className="side-chat-drawer-permission">
          <PlanReviewDialog
            key={pendingHead.id}
            open
            request={pendingHead}
            onDecide={(action, feedback) => {
              void permissions.reviewPlan(pendingHead.id, { action, feedback })
            }}
          />
        </div>
      )}

      {pendingHead?.kind === 'permission' && (
        <div className="side-chat-drawer-permission">
          <PermissionDialog
            key={pendingHead.id}
            open
            request={pendingHead}
            onDecide={(d) => void permissions.decide(pendingHead.id, d)}
          />
        </div>
      )}

      <div className="side-chat-drawer-footer">
        {queuedItems.length > 0 && (
          <QueuedMessages
            items={queuedItems}
            onCancel={handleCancelQueuedMessage}
            onSteer={session.steeringSupported === false ? undefined : handleSteerQueuedMessage}
          />
        )}
        {pastedImages.images.length > 0 && (
          <ComposerImagePreviews images={pastedImages.images} onRemove={pastedImages.removeImage} />
        )}
        {pastedImages.error && (
          <div className="side-chat-image-error">{pastedImages.error}</div>
        )}
        <div className="side-chat-drawer-input-row">
          <RichPromptInput
            editorRef={editorRef}
            value={input}
            onChange={setInput}
            ariaLabel={t('sideChat.messageAria')}
            className="side-chat-drawer-input"
            placeholder={
              session.terminated
                ? t('sideChat.endedPlaceholder')
                : t('sideChat.askPlaceholder')
            }
            disabled={session.terminated || sending}
            onSubmit={() => void handleSend()}
            onPasteImages={(files) => void pastedImages.addImages(files)}
            onNewline={() => {
              // Insert a literal \n at the live caret. execCommand is a jsdom
              // no-op (it does not exist there) but works in real browsers;
              // the onInput handler then reports the serialized DOM back
              // through onChange. Matches the main Composer's onNewline.
              if (typeof document.execCommand === 'function') {
                document.execCommand('insertText', false, '\n')
              }
            }}
            onPasteText={pasteAtCaret(placePastedText)}
          />
          <div className="side-chat-drawer-actions">
            <button
              type="button"
              className="btn btn-icon"
              onClick={() => fileInputRef.current?.click()}
              disabled={session.terminated || sending}
              title={t('sideChat.attachImage')}
              aria-label={t('sideChat.attachImage')}
            >
              <IconPaperclip size={16} />
            </button>
            <button
              type="button"
              className={`btn btn-icon ${session.working ? 'btn-danger-solid' : 'btn-primary'}`}
              onClick={session.working ? handleInterrupt : handleSend}
              disabled={(!session.working && ((!input.trim() && pastedImages.images.length === 0) || pastedImages.pending)) || sending}
              title={
                session.working
                  ? t('sideChat.interrupt')
                  : pastedImages.pending
                    ? t('sideChat.imagesProcessing')
                    : t('sideChat.sendHint')
              }
              aria-label={
                session.working
                  ? t('sideChat.interrupt')
                  : pastedImages.pending
                    ? t('sideChat.imagesProcessing')
                    : t('sideChat.sendAria')
              }
            >
              {(sending || pastedImages.pending) && !session.working ? (
                <IconLoader size={16} className="glyph-spin" />
              ) : (
                <span className={`composer-action-toggle ${session.working ? 'interrupt' : 'send'}`}>
                  <IconArrowUp size={16} className="slot-morph composer-toggle-send" />
                  <IconSquare size={14} className="slot-morph composer-toggle-stop" />
                </span>
              )}
            </button>
          </div>
        </div>
        <FileInput
          ref={fileInputRef}
          accept={SUPPORTED_IMAGE_MEDIA_TYPES.join(',')}
          multiple
          aria-hidden
          tabIndex={-1}
          className="u-hidden"
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : []
            e.target.value = ''
            void pastedImages.addImages(files)
          }}
        />
      </div>
      </div>
    </FloatingSurfaceProvider>
  )
})
