// Helpers behind the inline plan card's status pill.
//
// The plan-mode PROPOSAL tool (ExitPlanMode) emits a
// tool_use whose result determines whether the user approved the plan
// (the SDK switched out of plan mode and replied with the plan text
// echoed back) or kept planning (Claude got a deny message and is now
// revising). We cannot tell from the tool_use alone — only after the
// tool_result lands.
//
// This module is pure so it can be tested without React.

import type { Block, SdkMessage } from '../types'
import { classifyPlanResult } from '../session-store/normalize'
import { PLAN_PROPOSAL_TOOL_NAMES } from '../constants/toolNames'

/** Lookup: tool_use_id → 'approved' | 'revising' | 'dismissed' | 'pending'. */
export type PlanStatusMap = ReadonlyMap<string, 'approved' | 'revising' | 'dismissed' | 'pending'>

/**
 * Walk the transcript and decide a status for every plan-mode tool_use.
 *
 * - Plan-mode tool_use without a matching tool_result → 'pending'
 * - Matched tool_result mapped by `classifyPlanResult` → approved / revising /
 *   dismissed (the three review outcomes, plus legacy markers)
 */
export function computePlanStatus(messages: readonly SdkMessage[]): PlanStatusMap {
  const out = new Map<string, 'approved' | 'revising' | 'dismissed' | 'pending'>()

  // First pass: collect all plan tool_use ids — start as pending.
  for (const m of messages) {
    if (m.type !== 'assistant') continue
    const blocks = blocksFromMessage(m)
    for (const b of blocks) {
      if (b.type === 'tool_use' && PLAN_PROPOSAL_TOOL_NAMES.has(b.name ?? '')) {
        const id = typeof b.tool_use_id === 'string' ? b.tool_use_id : b.id
        if (id) out.set(id, 'pending')
      }
    }
  }
  if (out.size === 0) return out

  // Second pass: scan user messages for tool_result whose tool_use_id we
  // have. Decide approve vs reject from the result's content.
  for (const m of messages) {
    if (m.type !== 'user') continue
    const blocks = blocksFromMessage(m)
    for (const b of blocks) {
      if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
      if (!out.has(b.tool_use_id)) continue
      out.set(b.tool_use_id, classifyPlanResult(b.content, b.is_error === true))
    }
  }

  return out
}

function blocksFromMessage(m: SdkMessage): Block[] {
  const content = m.message?.content
  if (Array.isArray(content)) return content as Block[]
  return []
}
