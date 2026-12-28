// Pure app-shell helpers (no JSX) extracted from App.tsx.
import type { SessionInfo } from '../types'
import type { PanelOverlayKind } from './useAppOverlays'
import type { SidePanelPage } from '../../shared/resource-address'

/** Panel overlays that become side-panel pages on wide viewports. Worktree
 *  stays an overlay (its docked entry is the Git page's Worktree segment). */
export const DOCKED_OVERLAY_PAGES: Partial<Record<PanelOverlayKind, SidePanelPage>> = {
  settings: 'settings',
  tasks: 'tasks',
  search: 'search',
  terminal: 'terminal',
}

/** Shallow-compare two SessionInfo objects across every own property.
 *
 * The server broadcasts a `session-update` frame for *every* SDK message in
 * any session (metadata churn: lastTurnAt, pendingPermissionCount, working,
 * messageCount, …). Without this guard, each frame produces a brand-new
 * `sessions` array → `orderedSessions` memo rebuilds → `sidebarSections`
 * rebuilds → the memo'd `<SessionList>` receives a new `sessions` prop and
 * re-renders every `<SessionCard>`. With 3 panels streaming that's 3 full
 * sidebar re-renders per token burst, even when the metadata is byte-for-byte
 * identical to the previous broadcast (the server re-broadcasts the same
 * SessionInfo on many frames).
 *
 * Bailing here (returning the previous array) keeps `sessions` referentially
 * stable so the sidebar memo holds. The post-setSessions side-effects below
 * (lastSeenTurn bump, maybeNotify, dismissPermissionToast) still run on every
 * frame because they read `frame.session` directly, not the state array — so
 * notifications and unread flags are unaffected.
 *
 * Arrays (betas, effortOptions, recap.toolsUsed) are compared by reference.
 * The server constructs a fresh array only when the underlying value changes,
 * so a shared reference means the value is unchanged; when it does change the
 * new reference correctly triggers an update. */
export function sessionMetaEqual(a: SessionInfo, b: SessionInfo): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (a[k as keyof SessionInfo] !== b[k as keyof SessionInfo]) return false
  }
  return true
}

/** Shared no-op for the drag ghost's inert SessionCard — the handlers are
 *  required props, but the ghost never receives pointer events. Module-level
 *  so the card's React.memo keeps holding across ghost re-renders. */
export function dndNoop(): void {}

/** Idempotent Set-remove updater for the reset-flows' state mirrors
 *  (clearingIds / handoffingIds in App). Returns the SAME Set when the id is
 *  absent so the setState call bails out without a re-render. */
export function withoutId(prev: Set<string>, id: string): Set<string> {
  if (!prev.has(id)) return prev
  const next = new Set(prev)
  next.delete(id)
  return next
}

