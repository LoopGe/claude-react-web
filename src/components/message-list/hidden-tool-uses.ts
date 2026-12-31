// Transcript-hidden tool calls.
//
// Some tool calls have no transcript card of their own because a dedicated
// surface carries their outcome: a successful Present call renders as the
// turn-tail delivery card (TurnDeliveriesCard), so the generic raw-JSON card
// would only duplicate its input. The row model projects those tool_use blocks
// out of the message BEFORE rows / tool groups / Work Runs are derived, so no
// summary, count or search space can mention a card that never renders.
//
// The projection returns the SAME message object when nothing is hidden, and a
// memoised projection keyed by (message, hidden-state) otherwise, so every
// consumer (row model, split search route) joins on object identity and the
// split cache stays warm.

import type { Block, SdkMessage } from '../../types'
import type { ToolResultEntry } from '../../session-store/types'
import { extractToolUseId, getBlocks } from '../../session-store/normalize'
import { isTranscriptHiddenToolName } from '../../../shared/present'

interface Projection {
  /** Hidden/visible state of every hidden-name tool_use block, in block order. */
  key: string
  msg: SdkMessage
}

const projectionCache = new WeakMap<SdkMessage, Projection>()

/** True when this tool_use block's card is hidden from the transcript: the
 *  tool is a hidden-name tool (Present) and its merged result is not an error.
 *  A pending call (no merged result yet) is hidden too — a successful Present
 *  must never flash its raw input while in flight. A FAILED call is never
 *  hidden: the delivery card only exists for a successful call, and a silent
 *  failure would leave no trace (fail-visible). */
export function isHiddenToolUseBlock(
  block: Block,
  toolResults: ReadonlyMap<string, ToolResultEntry> | undefined,
): boolean {
  if (block.type !== 'tool_use' || !isTranscriptHiddenToolName(block.name)) return false
  const id = extractToolUseId(block)
  const result = id ? toolResults?.get(id) : undefined
  return result?.isError !== true
}

/** The message with its hidden tool_use blocks removed (see
 *  isHiddenToolUseBlock for the rule). Non-assistant messages and messages
 *  with no hidden blocks are returned unchanged. */
export function withoutHiddenToolUses(
  msg: SdkMessage,
  toolResults: ReadonlyMap<string, ToolResultEntry> | undefined,
): SdkMessage {
  if (msg.type !== 'assistant') return msg
  const blocks = getBlocks(msg)
  const hiddenIdx = new Set<number>()
  const keyParts: string[] = []
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block == null || block.type !== 'tool_use' || !isTranscriptHiddenToolName(block.name)) continue
    const hidden = isHiddenToolUseBlock(block, toolResults)
    keyParts.push(`${i}:${hidden ? 'h' : 'v'}`)
    if (hidden) hiddenIdx.add(i)
  }
  if (hiddenIdx.size === 0) return msg
  const key = keyParts.join(',')
  const cached = projectionCache.get(msg)
  if (cached && cached.key === key) return cached.msg
  const kept = blocks.filter((_, i) => !hiddenIdx.has(i))
  const projected = { ...msg, message: { ...msg.message, content: kept } } as SdkMessage
  projectionCache.set(msg, { key, msg: projected })
  return projected
}
