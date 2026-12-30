// Context + hook for per-message structured prompt-comment metadata
// (SessionInfo.messageMetadata, keyed by user message uuid). Mirrors
// usePlanStatus's PlanAnnotationsProvider: the provider lives in Chat so the
// deeply memoised MessageView / UserCommentCards trees can read a message's
// metadata without prop-drilling, and the context value stays referentially
// stable across unrelated session-update frames (JSON signature memo).

import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react'
import type { PromptCommentMetadata } from '../../shared/prompt-comments'

export interface MessageMetadataContextValue {
  /** Owning session id (UserCommentCards' edit/delete PUT route). */
  sessionId?: string
  metadata?: Readonly<Record<string, PromptCommentMetadata>>
}

const EMPTY: MessageMetadataContextValue = {}
const Ctx = createContext<MessageMetadataContextValue>(EMPTY)

export function MessageMetadataProvider({
  value,
  children,
}: {
  value: MessageMetadataContextValue
  children: ReactNode
}) {
  // Every WS session-update rebuilds SessionInfo (and thus the map) from fresh
  // JSON; keep the context value stable by content so transcript comment cards
  // do not re-render on unrelated updates.
  const signature = `${value.sessionId ?? ''}|${value.metadata === undefined ? '' : JSON.stringify(value.metadata)}`
  const stable = useMemo(
    () => value,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `signature` captures value's content
    [signature],
  )
  return createElement(Ctx.Provider, { value: stable }, children)
}

/** One message's prompt-comment metadata, or undefined (legacy text render). */
export function useMessageMetadata(messageUuid: string | undefined): PromptCommentMetadata | undefined {
  const { metadata } = useContext(Ctx)
  if (!messageUuid || metadata === undefined) return undefined
  return metadata[messageUuid]
}

/** Owning session id for comment-card mutations. */
export function useMessageMetadataSessionId(): string | undefined {
  return useContext(Ctx).sessionId
}
