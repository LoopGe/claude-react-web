// Safe fork-anchor resolution for the turn-tail row (turn-tail spec).
// A success turn forks at its own last assistant; an interrupted/error turn
// may dangle a tool_use with no tool_result, and forking there would produce
// an invalid continuation — so it degrades to the newest completed-turn
// anchor BEFORE the result (the crash-recovery fork's semantics). Anchors
// come from the discard-anchors sidecar, which records only success turns.

import type { SdkMessage } from '../../types'

export interface ForkAnchor {
  anchorUuid: string | null
  /** True when the anchor is the turn's own end ("Fork from here"); false
   *  when it degraded to a previous completed turn. */
  isTurnEnd: boolean
}

export function resolveForkAnchor(
  messages: readonly SdkMessage[],
  resultMsg: SdkMessage,
  turnAssistantUuid: string | null,
  safeAnchors: ReadonlySet<string>,
): ForkAnchor {
  const turnEndedWell = resultMsg.subtype === 'success' && resultMsg.is_error !== true
  if (turnEndedWell && turnAssistantUuid) return { anchorUuid: turnAssistantUuid, isTurnEnd: true }
  const idx = messages.findIndex((m) => m.uuid === resultMsg.uuid)
  const end = idx >= 0 ? idx : messages.length
  for (let i = end - 1; i >= 0; i--) {
    const u = messages[i]!.uuid
    if (typeof u === 'string' && safeAnchors.has(u)) return { anchorUuid: u, isTurnEnd: false }
  }
  return { anchorUuid: null, isTurnEnd: false }
}