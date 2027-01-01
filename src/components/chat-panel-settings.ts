// Pure thinking-setting projections for ChatPanel's composer controls. Kept
// outside the component so the display/preservation rules are testable and
// cannot drift between the optimistic commit path and the menu rendering.

import type { ThinkingDisplay, ThinkingSetting } from '../types'

/** Current thinking display mode, or undefined when unset / thinking off. */
export function thinkingDisplayOf(t: ThinkingSetting | undefined): ThinkingDisplay | undefined {
  return t && t.type !== 'disabled' ? t.display : undefined
}

/** Attach a display mode (no-op when thinking is off — the disabled variant
 *  carries no display, matching SDK ThinkingDisabled). */
export function withThinkingDisplay(t: ThinkingSetting, display: ThinkingDisplay): ThinkingSetting {
  return t.type === 'disabled'
    ? t
    : t.type === 'adaptive'
      ? { type: 'adaptive', display }
      : { type: 'enabled', budgetTokens: t.budgetTokens, display }
}

/** Strip the display mode — the "use default" choice. */
export function withoutThinkingDisplay(t: ThinkingSetting): ThinkingSetting {
  return t.type === 'disabled'
    ? t
    : t.type === 'adaptive'
      ? { type: 'adaptive' }
      : { type: 'enabled', budgetTokens: t.budgetTokens }
}

/** Carry the current display onto a budget/type change so switching budget
 *  never silently resets the user's display choice. */
export function preserveThinkingDisplay(
  next: ThinkingSetting,
  currentDisplay: ThinkingDisplay | undefined,
): ThinkingSetting {
  return next.type !== 'disabled' && next.display === undefined && currentDisplay
    ? { ...next, display: currentDisplay }
    : next
}

/** True when the thinking setting is a semantic no-op for a commit (budget /
 *  type / display all unchanged). */
export function sameThinkingSetting(
  prev: ThinkingSetting | undefined,
  next: ThinkingSetting,
): boolean {
  if (prev == null) return false
  if (thinkingDisplayOf(next) !== thinkingDisplayOf(prev)) return false
  if (next.type === 'adaptive' && prev.type === 'adaptive') return true
  if (next.type === 'disabled' && prev.type === 'disabled') return true
  return next.type === 'enabled' && prev.type === 'enabled' && prev.budgetTokens === next.budgetTokens
}

/** A live display switch is only expressible with a concrete token budget
 *  (setMaxThinkingTokens(tokens, display)); a bare `{type:'enabled'}` — no
 *  budget, accepted at create — has none, so the reasoning section is hidden
 *  there instead of shipping buttons that 400 on the live session. */
export function isThinkingDisplaySwitchable(thinking: ThinkingSetting | undefined): boolean {
  return thinking?.type !== 'enabled' || thinking.budgetTokens != null
}
