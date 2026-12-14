// Shared UI-layout state (session groups, group/sidebar order, collapsed
// groups) and the explicit operation list hosts exchange to edit it.
//
// A full-document PUT cannot be merged across hosts: "this id is missing"
// means either "the user deleted it" or "this client never saw it". The op
// list carries the intent instead; the server keeps per-entity revisions and
// deletion tombstones on disk.

export interface UiStateGroup {
  id: string
  name: string
  sessionIds: string[]
  /** The member shown when the group is activated. Absent or stale (not a
   *  member) means the first live member. */
  activeSessionId?: string
}

export interface UiStateSnapshot {
  groups: UiStateGroup[]
  sidebarOrder: string[]
  collapsedGroups: Record<string, boolean>
}

export type UiStateOp =
  | { type: 'group.add'; group: UiStateGroup; index?: number }
  | { type: 'group.delete'; id: string }
  | { type: 'group.rename'; id: string; name: string }
  | { type: 'group.active'; id: string; sessionId?: string }
  | { type: 'group.reorder'; ids: string[] }
  | { type: 'member.add'; groupId: string; sessionId: string; index?: number }
  | { type: 'member.remove'; groupId: string; sessionId: string }
  | { type: 'member.reorder'; groupId: string; sessionIds: string[] }
  | { type: 'sidebar.order'; ids: string[] }
  | { type: 'collapsed.set'; groupId: string; collapsed: boolean }

export const EMPTY_UI_STATE: UiStateSnapshot = {
  groups: [],
  sidebarOrder: [],
  collapsedGroups: {},
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((item): item is string => typeof item === 'string')
}

function uniqueStrings(ids: string[]): string[] {
  return [...new Set(ids)]
}

/** Validate one client op. Returns null for anything malformed so the route
 *  can reject the whole batch instead of applying half of it. */
export function coerceUiStateOp(raw: unknown): UiStateOp | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const op = raw as Record<string, unknown>
  switch (op.type) {
    case 'group.add': {
      const group = coerceUiStateGroup(op.group)
      if (!group) return null
      const index = typeof op.index === 'number' && op.index >= 0 ? Math.floor(op.index) : undefined
      return { type: 'group.add', group, ...(index === undefined ? {} : { index }) }
    }
    case 'group.delete': {
      const id = asString(op.id)
      return id === null ? null : { type: 'group.delete', id }
    }
    case 'group.rename': {
      const id = asString(op.id)
      const name = asString(op.name)
      return id === null || name === null ? null : { type: 'group.rename', id, name }
    }
    case 'group.active': {
      const id = asString(op.id)
      if (id === null) return null
      if (op.sessionId === undefined) return { type: 'group.active', id }
      const sessionId = asString(op.sessionId)
      return sessionId === null ? null : { type: 'group.active', id, sessionId }
    }
    case 'group.reorder': {
      const ids = asStringArray(op.ids)
      return ids === null ? null : { type: 'group.reorder', ids: uniqueStrings(ids) }
    }
    case 'member.add': {
      const groupId = asString(op.groupId)
      const sessionId = asString(op.sessionId)
      if (groupId === null || sessionId === null) return null
      const index = typeof op.index === 'number' && op.index >= 0 ? Math.floor(op.index) : undefined
      return { type: 'member.add', groupId, sessionId, ...(index === undefined ? {} : { index }) }
    }
    case 'member.remove': {
      const groupId = asString(op.groupId)
      const sessionId = asString(op.sessionId)
      return groupId === null || sessionId === null ? null : { type: 'member.remove', groupId, sessionId }
    }
    case 'member.reorder': {
      const groupId = asString(op.groupId)
      const sessionIds = asStringArray(op.sessionIds)
      return groupId === null || sessionIds === null
        ? null
        : { type: 'member.reorder', groupId, sessionIds: uniqueStrings(sessionIds) }
    }
    case 'sidebar.order': {
      const ids = asStringArray(op.ids)
      return ids === null ? null : { type: 'sidebar.order', ids: uniqueStrings(ids) }
    }
    case 'collapsed.set': {
      const groupId = asString(op.groupId)
      if (groupId === null || typeof op.collapsed !== 'boolean') return null
      return { type: 'collapsed.set', groupId, collapsed: op.collapsed }
    }
    default:
      return null
  }
}

export function coerceUiStateGroup(raw: unknown): UiStateGroup | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || typeof obj.name !== 'string' || !Array.isArray(obj.sessionIds)) {
    return null
  }
  const sessionIds = uniqueStrings(
    obj.sessionIds.filter((id): id is string => typeof id === 'string'),
  )
  const group: UiStateGroup = { id: obj.id, name: obj.name, sessionIds }
  // A stale pointer (member removed) is dropped rather than kept: readers
  // fall back to the first member. The pre-single-view `panelRatios` field
  // is discarded here (no reader remains).
  if (typeof obj.activeSessionId === 'string' && sessionIds.includes(obj.activeSessionId)) {
    group.activeSessionId = obj.activeSessionId
  }
  return group
}

/** Coerce an API snapshot (GET response, legacy import body, local cache).
 *  Unknown fields are dropped; duplicate ids keep their first occurrence. */
export function coerceUiState(raw: unknown): UiStateSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { groups: [], sidebarOrder: [], collapsedGroups: {} }
  }
  const obj = raw as Record<string, unknown>
  const groups: UiStateGroup[] = []
  const seenGroups = new Set<string>()
  if (Array.isArray(obj.groups)) {
    for (const item of obj.groups) {
      const group = coerceUiStateGroup(item)
      if (!group || seenGroups.has(group.id)) continue
      seenGroups.add(group.id)
      groups.push(group)
    }
  }
  const sidebarOrder = Array.isArray(obj.sidebarOrder)
    ? uniqueStrings(obj.sidebarOrder.filter((id): id is string => typeof id === 'string'))
    : []
  const collapsedGroups: Record<string, boolean> = {}
  if (obj.collapsedGroups && typeof obj.collapsedGroups === 'object' && !Array.isArray(obj.collapsedGroups)) {
    for (const [key, value] of Object.entries(obj.collapsedGroups as Record<string, unknown>)) {
      collapsedGroups[key] = !!value
    }
  }
  return { groups, sidebarOrder, collapsedGroups }
}

export function arrayEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function reorderKnownIds(current: string[], ids: string[]): string[] {
  const known = new Set(current)
  const placed = ids.filter((id) => known.has(id))
  const seen = new Set(placed)
  for (const id of current) {
    if (!seen.has(id)) placed.push(id)
  }
  return placed
}

function cloneGroup(group: UiStateGroup): UiStateGroup {
  return {
    id: group.id,
    name: group.name,
    sessionIds: [...group.sessionIds],
    ...(group.activeSessionId === undefined ? {} : { activeSessionId: group.activeSessionId }),
  }
}

/** Apply an op list to a snapshot. Used by the client to replay ops that were
 *  optimistically applied but not yet acknowledged (or queued during a
 *  request) on top of a fresh server snapshot. Tombstones are server-only;
 *  this operates on the API view. */
export function applyUiStateOps(
  state: UiStateSnapshot,
  ops: readonly UiStateOp[],
): UiStateSnapshot {
  let groups = state.groups.map(cloneGroup)
  let sidebarOrder = [...state.sidebarOrder]
  const collapsedGroups = { ...state.collapsedGroups }

  const findGroup = (id: string): UiStateGroup | undefined => groups.find((g) => g.id === id)
  const replaceGroup = (id: string, next: UiStateGroup): void => {
    groups = groups.map((g) => (g.id === id ? next : g))
  }

  for (const op of ops) {
    switch (op.type) {
      case 'group.add': {
        const group = cloneGroup(op.group)
        const existing = groups.findIndex((g) => g.id === group.id)
        if (existing >= 0) {
          groups = groups.map((g) => (g.id === group.id ? group : g))
        } else {
          const at = op.index === undefined ? groups.length : Math.max(0, Math.min(op.index, groups.length))
          groups = [...groups.slice(0, at), group, ...groups.slice(at)]
        }
        break
      }
      case 'group.delete': {
        groups = groups.filter((g) => g.id !== op.id)
        break
      }
      case 'group.rename': {
        const group = findGroup(op.id)
        if (group) replaceGroup(op.id, { ...group, name: op.name })
        break
      }
      case 'group.active': {
        const group = findGroup(op.id)
        if (!group) break
        if (op.sessionId !== undefined && group.sessionIds.includes(op.sessionId)) {
          replaceGroup(op.id, { ...group, activeSessionId: op.sessionId })
        } else {
          replaceGroup(op.id, { id: group.id, name: group.name, sessionIds: group.sessionIds })
        }
        break
      }
      case 'group.reorder': {
        const byId = new Map(groups.map((g) => [g.id, g]))
        const next = op.ids.map((id) => byId.get(id)).filter((g): g is UiStateGroup => g !== undefined)
        const seen = new Set(next.map((g) => g.id))
        groups = [...next, ...groups.filter((g) => !seen.has(g.id))]
        break
      }
      case 'member.add': {
        const group = findGroup(op.groupId)
        if (!group || group.sessionIds.includes(op.sessionId)) break
        const at = op.index === undefined
          ? group.sessionIds.length
          : Math.max(0, Math.min(op.index, group.sessionIds.length))
        const sessionIds = [...group.sessionIds.slice(0, at), op.sessionId, ...group.sessionIds.slice(at)]
        replaceGroup(op.groupId, { ...group, sessionIds })
        break
      }
      case 'member.remove': {
        const group = findGroup(op.groupId)
        if (!group || !group.sessionIds.includes(op.sessionId)) break
        const sessionIds = group.sessionIds.filter((id) => id !== op.sessionId)
        const next: UiStateGroup = { ...group, sessionIds }
        if (group.activeSessionId === op.sessionId) delete next.activeSessionId
        replaceGroup(op.groupId, next)
        break
      }
      case 'member.reorder': {
        const group = findGroup(op.groupId)
        if (!group) break
        replaceGroup(op.groupId, { ...group, sessionIds: reorderKnownIds(group.sessionIds, op.sessionIds) })
        break
      }
      case 'sidebar.order': {
        sidebarOrder = [...op.ids]
        break
      }
      case 'collapsed.set': {
        collapsedGroups[op.groupId] = op.collapsed
        break
      }
    }
  }

  return { groups, sidebarOrder, collapsedGroups }
}

/** Ops for a `setGroups(prev => next)` mutation. The order op is emitted
 *  whenever the group array changes, which keeps creation/undo placement
 *  exact without a second diff pass. */
export function diffGroupOps(prev: UiStateGroup[], next: UiStateGroup[]): UiStateOp[] {
  const ops: UiStateOp[] = []
  const prevById = new Map(prev.map((g) => [g.id, g]))
  const nextById = new Map(next.map((g) => [g.id, g]))

  for (const group of prev) {
    if (!nextById.has(group.id)) ops.push({ type: 'group.delete', id: group.id })
  }

  next.forEach((group, index) => {
    const before = prevById.get(group.id)
    if (!before) {
      ops.push({ type: 'group.add', group: cloneGroup(group), index })
      return
    }
    if (before.name !== group.name) {
      ops.push({ type: 'group.rename', id: group.id, name: group.name })
    }
    if (before.activeSessionId !== group.activeSessionId) {
      ops.push(
        group.activeSessionId === undefined
          ? { type: 'group.active', id: group.id }
          : { type: 'group.active', id: group.id, sessionId: group.activeSessionId },
      )
    }
    if (!arrayEqual(before.sessionIds, group.sessionIds)) {
      for (const sessionId of before.sessionIds) {
        if (!group.sessionIds.includes(sessionId)) {
          ops.push({ type: 'member.remove', groupId: group.id, sessionId })
        }
      }
      group.sessionIds.forEach((sessionId, memberIndex) => {
        if (!before.sessionIds.includes(sessionId)) {
          ops.push({ type: 'member.add', groupId: group.id, sessionId, index: memberIndex })
        }
      })
      ops.push({ type: 'member.reorder', groupId: group.id, sessionIds: [...group.sessionIds] })
    }
  })

  if (!arrayEqual(prev.map((g) => g.id), next.map((g) => g.id))) {
    ops.push({ type: 'group.reorder', ids: next.map((g) => g.id) })
  }
  return ops
}

/** Ops for a `setCollapsedGroups` mutation. A removed key becomes an explicit
 *  `false` so the other host cannot resurrect its stale `true`. */
export function diffCollapsedOps(
  prev: Record<string, boolean>,
  next: Record<string, boolean>,
): UiStateOp[] {
  const ops: UiStateOp[] = []
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
  for (const key of keys) {
    const before = !!prev[key]
    const after = !!next[key]
    if (before !== after) ops.push({ type: 'collapsed.set', groupId: key, collapsed: after })
  }
  return ops
}