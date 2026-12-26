// Lifted fold state for Team delivery cards: the coalesced batch card's
// whole-batch disclosure (default collapsed; an explicit user choice — Map
// tri-state — so a search-forced-open batch can still be collapsed) plus each
// block's clamp toggle (single-delivery cards share the same per-block Set).
//
// Read ONLY by TeamDeliveryView — MessageView itself never subscribes, so a
// child inside a row can re-render on a toggle without re-rendering every
// other transcript row the way a prop change on the memoized MessageView
// would. Keys are content-derived (fold-key.ts) so the state survives
// Virtuoso row unmounts; MessageList clears both sets on transcriptRevealKey
// changes, the same reset expandedBodies gets.
import { createContext, useContext } from 'react'

export interface TeamFoldState {
  /** Explicit user open/closed choices for batch cards (key → open). Absent
   *  means the default: collapsed, or open while a search hit force-opens it.
   *  A Map (not a Set) keeps the tri-state so the user can still collapse a
   *  search-opened batch from its header. */
  batchChoice: ReadonlyMap<string, boolean>
  /** Per-block clamp keys the user expanded (`teamBlockFoldKey`). */
  blockOpen: ReadonlySet<string>
  setBatchOpen: (key: string, open: boolean) => void
  toggleBlock: (key: string) => void
}

const EMPTY_KEYS: ReadonlySet<string> = new Set()
const EMPTY_CHOICES: ReadonlyMap<string, boolean> = new Map()
const noop = (): void => {}
const DEFAULT_TEAM_FOLD: TeamFoldState = {
  batchChoice: EMPTY_CHOICES,
  blockOpen: EMPTY_KEYS,
  setBatchOpen: noop,
  toggleBlock: noop,
}

const TeamFoldContext = createContext<TeamFoldState>(DEFAULT_TEAM_FOLD)

export const TeamFoldProvider = TeamFoldContext.Provider

/** Default outside MessageList (standalone MessageView renders/tests): every
 *  batch stays collapsed and toggles are no-ops. */
export function useTeamFold(): TeamFoldState {
  return useContext(TeamFoldContext)
}
