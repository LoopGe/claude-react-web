// Send/scheduled/bash orchestration for Chat: keeps the optimistic placeholder,
// rollback, draft/image cleanup and short-lived sending refs out of the panel
// component. Composer/transcript state stays owned by Chat; the controller
// receives the stable refs/setters and command callbacks it touches.

import { useCallback, type Dispatch, type SetStateAction } from 'react'
import { api } from '../hooks/useApi'
import type { TFunction } from '../i18n/useT'
import type { InputHistoryApi } from '../hooks/useInputHistory'
import type { UsePastedImages } from '../hooks/usePastedImages'
import type { UseFileDrafts } from '../hooks/useFileDrafts'
import type { ScheduledSendsApi } from '../hooks/useScheduledSends'
import type { ScrollNavigator } from './MessageList'
import type { SlashCommand, SdkMessage } from '../types'
import type { ClearSessionOptions, SettingsTabName } from '../local-commands'
import type { PendingQuote } from '../utils/prompt-comments'
import { setupRequiredDisplay } from '../setup-required'
import { composeOutgoing } from '../utils/outgoing-text'
import { planSubmission } from '../utils/submission'
import { buildPromptMetadata, composePromptModelText } from '../utils/prompt-comments'
import { isSlashInvocation } from '../../shared/skills'
import { matchLocalCommand } from '../local-commands'
import { buildOutgoingBody, type OutgoingContentBlock } from '../utils/message-body'
import { toPersistedImage, deleteDraftImages } from '../state/inputHistoryImages'
import {
  autoTitleDescription,
  autoTitleImages,
  isHumanUserMessage,
} from '../session-store/normalize'
import { buildScheduledBody } from './chat-drafts'

interface SendMessageResponse {
  ok: boolean
  message?: {
    uuid?: string
    receivedAt?: number
    clientOperationId?: string
  }
}

export interface UseChatSendControllerOptions {
  sessionId: string
  input: string
  setInput: (value: string) => void
  expandPastedText: (text: string) => string
  mergedCommands: SlashCommand[]
  quotes: readonly PendingQuote[]
  consumePendingQuotes: (keys: readonly number[]) => void
  history: InputHistoryApi
  pastedImages: UsePastedImages
  fileDrafts: UseFileDrafts
  scheduled: ScheduledSendsApi
  insertUserMessage: (content: string | OutgoingContentBlock[], midTurn?: boolean) => string
  ackUserMessage: (pendingId: string, serverUuid: string, receivedAt?: number) => void
  rollbackUserMessage: (pendingId: string) => void
  clearError: () => void
  clearPastedImages: () => void
  requestClearSession: (sessionId: string, opts?: ClearSessionOptions) => void
  requestHandoffSession: (sessionId: string) => void
  onRequestResumeForPanel: (sessionId: string) => void
  onOpenSettingsTab: (sessionId: string, tab: SettingsTabName) => void
  onShowHelp: (commands: SlashCommand[]) => void
  toast: { info: (message: string) => void }
  tRuntime: TFunction<'runtime'>
  setSending: Dispatch<SetStateAction<boolean>>
  setLocalError: Dispatch<SetStateAction<string | null>>
  setPendingTurnSince: Dispatch<SetStateAction<number | null>>
  setComposerFocusSignal: Dispatch<SetStateAction<number>>
  sendingRef: { current: boolean }
  turnActiveRef: { current: boolean }
  workingRef: { current: boolean }
  scrollNavRef: { current: ScrollNavigator | null }
  messagesRef: { current: readonly SdkMessage[] }
  sessionTitleRef: { current: string | undefined }
}

export function useChatSendController({
  sessionId,
  input,
  setInput,
  expandPastedText,
  mergedCommands,
  quotes,
  consumePendingQuotes,
  history,
  pastedImages,
  fileDrafts,
  scheduled,
  insertUserMessage,
  ackUserMessage,
  rollbackUserMessage,
  clearError,
  clearPastedImages,
  requestClearSession,
  requestHandoffSession,
  onRequestResumeForPanel,
  onOpenSettingsTab,
  onShowHelp,
  toast,
  tRuntime,
  setSending,
  setLocalError,
  setPendingTurnSince,
  setComposerFocusSignal,
  sendingRef,
  turnActiveRef,
  workingRef,
  scrollNavRef,
  messagesRef,
  sessionTitleRef,
}: UseChatSendControllerOptions) {
  /** Run a `!`/`!!` bash command: optimistic placeholder → POST /exec →
   *  ack/rollback. `share:true` (`!!`) injects the result into the SDK
   *  transcript so the model sees it (triggers a model turn); the default
   *  `share:false` (`!`) is local-only — zero model round-trips. */
  const runBashCommand = useCallback(async (command: string, opts: { share?: boolean } = {}) => {
    clearError()
    const placeholder = `<bash-input>${command}</bash-input>`
    const pendingId = insertUserMessage(placeholder, turnActiveRef.current)
    // A user send always returns to the live tail and re-arms follow.
    scrollNavRef.current?.toBottom()
    sendingRef.current = true
    setSending(true)
    // Shared bash (`!!`) triggers a real model turn — bridge the WorkingBubble
    // the same way a normal send does. Local `!` produces no turn, so skip it.
    if (opts.share && !workingRef.current) setPendingTurnSince(Date.now())
    try {
      const res = await api.post<{
        message: { uuid: string; receivedAt?: number }
      }>(`/sessions/${sessionId}/exec`, { command, confirm: true, share: opts.share }, { timeoutMs: 0 })
      if (pendingId && typeof res.message?.uuid === 'string') {
        ackUserMessage(pendingId, res.message.uuid, res.message.receivedAt)
      }
      // Preserve the share mode in history: `!cmd` vs `!!cmd` so recalling a
      // previously-shared command re-runs it shared, not silently downgraded
      // to local. The bash-history filter matches both (`startsWith('!')`).
      history.add(`${opts.share ? '!!' : '!'}${command}`)
      setInput('')
      setComposerFocusSignal((n) => n + 1)
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
      if (pendingId) rollbackUserMessage(pendingId)
      setPendingTurnSince(null)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [sessionId, history, insertUserMessage, ackUserMessage, rollbackUserMessage, clearError, setInput, setComposerFocusSignal, sendingRef, turnActiveRef, scrollNavRef, setSending, workingRef, setPendingTurnSince, setLocalError])

  const send = useCallback(async () => {
    // Synchronous guard FIRST — before any await or React state read, so two
    // rapid Enter presses (within one frame) can't both pass.
    if (sendingRef.current) return
    const typed = input.trim()
    const plan = planSubmission(typed, expandPastedText)
    if (plan.mode === 'bash') {
      setInput('')
      await runBashCommand(plan.command, plan.share ? { share: true } : undefined)
      return
    }
    // Expanded here, after routing, so every path below works on the pasted
    // bodies instead of `[Pasted text #N]`.
    const { text: bodyExpanded } = composeOutgoing(input, expandPastedText)
    // A slash invocation is a command, not a prompt: send its body alone and
    // keep the pending quote cards for the next normal message.
    const slashCommand = isSlashInvocation(typed)
    const sentQuotes = slashCommand ? [] : quotes
    const full = composePromptModelText(bodyExpanded, sentQuotes)
    const promptMetadata = buildPromptMetadata(bodyExpanded, sentQuotes)
    const local = matchLocalCommand(typed)
    if (local) {
      setInput('')
      local.run({
        sessionId,
        commands: mergedCommands,
        requestResumeForPanel: onRequestResumeForPanel,
        openSettingsTab: onOpenSettingsTab,
        showHelp: onShowHelp,
        clearSession: requestClearSession,
        handoffSession: requestHandoffSession,
      })
      return
    }
    if (pastedImages.pending || fileDrafts.pending) {
      toast.info(tRuntime('chat.attachmentsProcessing'))
      return
    }
    if (fileDrafts.failed) {
      toast.info(tRuntime('chat.attachmentsFailedSend'))
      return
    }
    if (!full && pastedImages.images.length === 0 && fileDrafts.ready.length === 0) return
    sendingRef.current = true
    setSending(true)
    if (!workingRef.current) setPendingTurnSince(Date.now())
    clearError()
    const isFirstUserTurn = !messagesRef.current.some(isHumanUserMessage)
    const outgoing = buildOutgoingBody(full, pastedImages.images, fileDrafts.ready)
    const titleImages = isFirstUserTurn ? autoTitleImages(pastedImages.images) : []
    const pendingId = insertUserMessage('content' in outgoing ? outgoing.content : outgoing.text, turnActiveRef.current)
    scrollNavRef.current?.toBottom()
    const clientOperationId = pendingId

    try {
      const res: SendMessageResponse = await api.post<SendMessageResponse>(
        `/sessions/${sessionId}/messages`,
        { ...outgoing, ...(promptMetadata === undefined ? {} : { metadata: promptMetadata }), clientOperationId },
      )
      if (typeof res.message?.uuid === 'string') {
        ackUserMessage(pendingId, res.message.uuid, res.message.receivedAt)
      }
      history.add(full, pastedImages.images.map(toPersistedImage))
      setInput('')
      consumePendingQuotes(sentQuotes.map((q) => q.key))
      clearPastedImages()
      fileDrafts.clearFiles()
      // Delete the draft's image record IMPERATIVELY (the effect is gone if
      // this panel unmounted mid-POST).
      void deleteDraftImages(sessionId)
      setComposerFocusSignal((n) => n + 1)
      if (isFirstUserTurn && !sessionTitleRef.current) {
        const description = autoTitleDescription(bodyExpanded, full)
        void api.post(`/sessions/${sessionId}/title`, {
          description,
          ...(titleImages.length > 0 ? { images: titleImages } : {}),
        }).catch(() => {})
      }
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
      rollbackUserMessage(pendingId)
      setPendingTurnSince(null)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [input, sessionId, history, insertUserMessage, ackUserMessage, rollbackUserMessage, clearError, setInput, clearPastedImages, pastedImages, fileDrafts, expandPastedText, quotes, consumePendingQuotes, mergedCommands, onRequestResumeForPanel, onOpenSettingsTab, onShowHelp, requestClearSession, requestHandoffSession, runBashCommand, toast, tRuntime, setSending, setLocalError, setPendingTurnSince, setComposerFocusSignal, sendingRef, turnActiveRef, workingRef, scrollNavRef, messagesRef, sessionTitleRef])

  /** Schedule the current draft for a future time; on success clears the
   *  composer exactly like a send. */
  const handleSendScheduled = useCallback(async (fireAtMs: number) => {
    if (pastedImages.pending || fileDrafts.pending) {
      toast.info(tRuntime('chat.attachmentsProcessing'))
      return
    }
    if (fileDrafts.ready.length > 0) {
      toast.info(tRuntime('chat.filesCannotSchedule'))
      return
    }
    if (fileDrafts.failed) {
      toast.info(tRuntime('chat.attachmentsFailedSchedule'))
      return
    }
    const slashCommand = isSlashInvocation(input.trim())
    const sentQuotes = slashCommand ? [] : quotes
    const built = buildScheduledBody(input, pastedImages.images, expandPastedText, sentQuotes)
    if (!built) return
    try {
      await scheduled.schedule(fireAtMs, built)
      setInput('')
      consumePendingQuotes(sentQuotes.map((q) => q.key))
      clearPastedImages()
      void deleteDraftImages(sessionId)
      setComposerFocusSignal((n) => n + 1)
    } catch (e) {
      setLocalError(setupRequiredDisplay((e as Error).message) ?? (e as Error).message)
    }
  }, [input, scheduled, setInput, consumePendingQuotes, clearPastedImages, pastedImages, fileDrafts, expandPastedText, quotes, setComposerFocusSignal, setLocalError, sessionId, toast, tRuntime])

  return { runBashCommand, send, handleSendScheduled }
}
