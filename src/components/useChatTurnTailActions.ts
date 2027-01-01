// Turn-tail row callbacks for Chat: copy text lookup, fork-to-anchor dispatch
// and safe fork-anchor resolution against the discard-anchors sidecar.

import { useCallback, useMemo } from 'react'
import type { SdkMessage } from '../types'
import { extractText } from '../utils/exportConversation'
import { resolveForkAnchor, type ForkAnchor } from './message-list/fork-anchor'

export interface UseChatTurnTailActionsOptions {
  sessionId: string
  fullMessages: readonly SdkMessage[]
  discardAnchors: ReadonlyMap<string, string>
  onForkFromAnchor?: (sessionId: string, assistantUuid: string) => void
}

export function useChatTurnTailActions({
  sessionId,
  fullMessages,
  discardAnchors,
  onForkFromAnchor,
}: UseChatTurnTailActionsOptions) {
  const copyTextForTurn = useCallback((assistantUuid: string) => {
    const msg = fullMessages.find((m) => m.uuid === assistantUuid)
    return msg ? extractText(msg) : null
  }, [fullMessages])
  const handleForkTurn = useCallback((assistantUuid: string) => {
    onForkFromAnchor?.(sessionId, assistantUuid)
  }, [onForkFromAnchor, sessionId])
  const safeForkAnchorIds = useMemo(() => new Set(discardAnchors.keys()), [discardAnchors])
  const resolveTailForkAnchor = useCallback(
    (resultMsg: SdkMessage, turnAssistantUuid: string | null): ForkAnchor =>
      resolveForkAnchor(fullMessages, resultMsg, turnAssistantUuid, safeForkAnchorIds),
    [fullMessages, safeForkAnchorIds],
  )
  return { copyTextForTurn, handleForkTurn, resolveTailForkAnchor }
}
