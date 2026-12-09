// Chat-owned data and actions for the transcript's turn minimap.
//
// The component lives inside MessageList (it owns the scroller geometry and
// bottom-stack inset), but the whole-session outline, the load-through jump
// and its progress live in Chat. A context carries those across without
// threading five more props through SessionMessageList, and only the minimap
// consumes it — jump progress never re-renders the row list.
//
// Provided only around the MAIN transcript. Side chat, subagent drawers and
// search previews render no provider, so they cannot grow a rail even by
// accident.

import { createContext, useContext, type ReactNode } from 'react'
import type { PinnedMessageRow } from '../../utils/outline-merge'

export interface TurnNavValue {
  /** Whole-session outline order, merged with the rows currently loaded. */
  rows: readonly PinnedMessageRow[]
  /** True when some turns are not loaded yet, so the card says "loaded". */
  windowed: boolean
  /** Page history back until the row is loadable, then land on it (Chat's
   *  `handleOutlineJump`). */
  onJumpToUnloaded: (row: PinnedMessageRow) => void
  /** UUID of the row currently paging in, from `paging.jump`. */
  jumpingUuid: string | null
  /** Messages pulled in so far by the in-flight jump. */
  jumpLoaded: number | null
  /** One-line jump failure, already localized by its owner. */
  jumpError: string | null
}

const TurnNavContext = createContext<TurnNavValue | null>(null)

export function TurnNavProvider({ value, children }: { value: TurnNavValue; children: ReactNode }) {
  return <TurnNavContext.Provider value={value}>{children}</TurnNavContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components -- the hook is this context's read side; it belongs beside the provider
export function useTurnNav(): TurnNavValue | null {
  return useContext(TurnNavContext)
}