import { createContext, useContext } from 'react'
import type { MentionStatValue } from '../../hooks/useMentionStat'

/** Session-level mention probe cache for the card rows. Provided by MessageList
 *  (one instance per Chat panel — the cache survives row unmount/remount from
 *  Virtuoso scrolling). Default null: rows outside a provider render with the
 *  unknown-state fallback and never fetch. */
export const MentionStatCtx = createContext<MentionStatValue | null>(null)

export function useMentionStats(): MentionStatValue | null {
  return useContext(MentionStatCtx)
}
