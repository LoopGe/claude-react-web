import type { SessionGroup } from '../types'

/** Record `sessionId` as the member `groupId` shows when activated. Returns
 *  the SAME array when nothing changes (unknown group, non-member, already
 *  recorded), so a functional `setGroups` updater stays a no-op. */
export function rememberActiveSession(
  groups: SessionGroup[],
  groupId: string,
  sessionId: string,
): SessionGroup[] {
  const index = groups.findIndex((g) => g.id === groupId)
  if (index === -1) return groups
  const group = groups[index]
  if (group.activeSessionId === sessionId || !group.sessionIds.includes(sessionId)) return groups
  const next = groups.slice()
  next[index] = { ...group, activeSessionId: sessionId }
  return next
}

/** The member to show when a group is activated: its remembered
 *  `activeSessionId` while that is still a live member, otherwise the first
 *  live member in group order. `null` when the group has no live member. */
export function groupActivationTarget(
  group: Pick<SessionGroup, 'sessionIds' | 'activeSessionId'>,
  liveSessionIds: Iterable<string>,
): string | null {
  const live = new Set(liveSessionIds)
  const remembered = group.activeSessionId
  if (remembered && group.sessionIds.includes(remembered) && live.has(remembered)) return remembered
  return group.sessionIds.find((id) => live.has(id)) ?? null
}

/** A group's member count for menus: `3/5` under a finite capacity, plain
 *  `3` when groups are unbounded (the single-session view). */
export function groupSizeLabel(count: number, maxGroupSize: number): string {
  return Number.isFinite(maxGroupSize) ? `${count}/${maxGroupSize}` : String(count)
}
