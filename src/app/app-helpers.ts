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
    if (k === 'planAnnotations') {
      // A nested object rebuilt by every WS frame's JSON parse (and replaced
      // only when a review records annotations): compare structurally so a
      // session with annotations keeps the sidebar render guard intact.
      if (!samePlanAnnotations(a.planAnnotations, b.planAnnotations)) return false
      continue
    }
    if (k === 'messageMetadata') {
      // Same reasoning as planAnnotations, and the value is bounded (≤200
      // entries, capped fields): a structural compare keeps the sidebar guard
      // intact when a session carries prompt comments.
      if (!sameMessageMetadata(a.messageMetadata, b.messageMetadata)) return false
      continue
    }
    if (a[k as keyof SessionInfo] !== b[k as keyof SessionInfo]) return false
  }
  return true
}

type PlanAnnotationsValue = SessionInfo['planAnnotations']

function samePlanAnnotations(a: PlanAnnotationsValue, b: PlanAnnotationsValue): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const aIds = Object.keys(a)
  const bIds = Object.keys(b)
  if (aIds.length !== bIds.length) return false
  for (const id of aIds) {
    const left = a[id]
    const right = b[id]
    if (left === right) continue
    if (left === undefined || right === undefined || left.length !== right.length) return false
    for (let i = 0; i < left.length; i++) {
      const x = left[i]
      const y = right[i]
      if (x === y) continue
      if (x === undefined || y === undefined) return false
      if (x.blockIndex !== y.blockIndex || x.quote !== y.quote || x.comment !== y.comment) return false
    }
  }
  return true
}

type MessageMetadataValue = SessionInfo['messageMetadata']

function sameMessageMetadata(a: MessageMetadataValue, b: MessageMetadataValue): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const aIds = Object.keys(a)
  const bIds = Object.keys(b)
  if (aIds.length !== bIds.length) return false
  for (const id of aIds) {
    const left = a[id]
    const right = b[id]
    if (left === right) continue
    if (left === undefined || right === undefined) return false
    // Entries are small and bounded; a JSON compare is the simplest exact
    // structural equality across the Quote | File | Note union.
    if (JSON.stringify(left) !== JSON.stringify(right)) return false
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

