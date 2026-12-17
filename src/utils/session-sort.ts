// Sidebar ordering bands. The view derives its order from these ranks; the
// persisted order arrays (sidebarOrder / group.sessionIds) stay untouched so
// a session that sleeps and later resumes returns to its original slot.

import type { SessionInfo } from '../types'

/** 0 = pinned, 1 = live/non-dormant, 2 = dormant. Terminated sessions are NOT
 *  dormant (phase 'terminated') and keep their place in the middle band. */
export type SidebarRank = 0 | 1 | 2

export function sidebarRank(s: Pick<SessionInfo, 'pinned' | 'phase'>): SidebarRank {
  if (s.pinned === true) return 0
  if (s.phase === 'dormant') return 2
  return 1
}

export function sameSidebarBand(
  a: Pick<SessionInfo, 'pinned' | 'phase'>,
  b: Pick<SessionInfo, 'pinned' | 'phase'>,
): boolean {
  return sidebarRank(a) === sidebarRank(b)
}

/** Stable bucket sort preserving the caller's relative order inside each
 *  band (pinned -> active -> dormant). */
export function sortSessionsForSidebar<T extends Pick<SessionInfo, 'pinned' | 'phase'>>(
  list: readonly T[],
): T[] {
  return list
    .map((item, index) => ({ item, index, rank: sidebarRank(item) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item)
}

/** Team members are full sessions, but the sidebar lists one row per team
 *  (the lead). They stay in the global sessions list for the Team page roster
 *  and can be opened from there. */
export function isTeamMemberSession(s: { team?: SessionInfo['team'] }): boolean {
  return s.team?.role === 'member'
}

/** Raw sidebar order before band sorting: sidebarOrder wins for ids it
 *  contains, remaining visible (non-side-chat, non-team-member) sessions
 *  append in server order. Reorder handlers splice THIS order so
 *  dormant/pinned items keep their underlying slots when they wake or unpin. */
export function mergeSidebarOrder<T extends Pick<SessionInfo, 'id' | 'parentId' | 'team'>>(
  sessions: readonly T[],
  sidebarOrder: readonly string[],
): T[] {
  const visible = sessions.filter((s) => !s.parentId && !isTeamMemberSession(s))
  const byId = new Map(visible.map((s) => [s.id, s]))
  const ordered: T[] = []
  const seen = new Set<string>()
  for (const id of sidebarOrder) {
    const s = byId.get(id)
    if (s) {
      ordered.push(s)
      seen.add(id)
    }
  }
  for (const s of visible) if (!seen.has(s.id)) ordered.push(s)
  return ordered
}

/** Splice `draggedId` next to `targetId` in a raw id order. Returns null when
 *  `targetId` is absent (caller treats it as a no-op). */
export function reorderSidebarIds(
  currentIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] | null {
  const without = currentIds.filter((id) => id !== draggedId)
  const targetIdx = without.indexOf(targetId)
  if (targetIdx < 0) return null
  const insertAt = position === 'before' ? targetIdx : targetIdx + 1
  without.splice(insertAt, 0, draggedId)
  return without
}
