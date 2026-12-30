// Storage key constants live in the single registry (`src/storage/registry.ts`).
// This module stays the import surface existing call sites and tests use.
import { TERMINAL_BINDING_KEY_PREFIX } from '../storage/registry'

export {
  SIDEBAR_WIDTH_KEY,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_MIN_KEY,
  SIDEBAR_MAX_KEY,
  PANEL_RATIOS_KEY,
  PANEL_MIN_RATIO_KEY,
  LAST_SEEN_TURN_KEY,
  TEAM_LAST_READ_SEQ_KEY,
  DRAFT_KEY_PREFIX,
  DRAFT_BODIES_KEY_PREFIX,
  DRAFT_QUOTES_KEY_PREFIX,
  FILE_DRAFT_KEY_PREFIX,
  ACTIVE_LOCALE_KEY,
  TERMINAL_BINDING_KEY_PREFIX,
  SIDE_PANEL_OPEN_KEY,
  SIDE_PANEL_WIDTH_KEY,
  // Legacy keys of the removed multi-column layout (reset clears them).
} from '../storage/registry'

export const SIDEBAR_MIN_DEFAULT = 180
export const SIDEBAR_MAX_DEFAULT = 480

/** Debounce for persisting the composer draft, shared by its text half
 *  (Chat.tsx's sessionStorage writes) and its image half (useDraftImages'
 *  IDB side-store writes). Tune once - both follow. */
export const DRAFT_WRITE_DEBOUNCE_MS = 400

/** localStorage key prefix for the per-session terminal binding: the
 *  terminalId of the generation this tab last saw running. A remembered tab
 *  meeting a restored-idle snapshot after a server restart auto-creates the
 *  fresh shell; an explicit close clears the binding. */
export function terminalBindingKey(sessionId: string): string {
  return TERMINAL_BINDING_KEY_PREFIX + sessionId
}
