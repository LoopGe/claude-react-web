// Persists UI layout state (session groups, group/sidebar order, collapsed
// groups) to one JSON document shared by the web and desktop hosts.
//
// Unlike the keyed JsonFileStore collections, this is a single document with
// ordered lists where a deletion is just "absent from the list". A plain
// read-merge-write would resurrect deleted groups/members, so the durable
// format carries per-entity revisions and deletion tombstones. The HTTP layer
// receives explicit operations (add/delete/rename/reorder), never a full
// snapshot; see shared/ui-state.ts for the wire contract.

import { readFile } from 'node:fs/promises'
import { join as joinPath } from 'node:path'
import { homedir } from 'node:os'
import { writeAtomic, DEFAULT_DIR_NAME } from './json-file-store.js'
import { acquireFileWriteLease, type FileWriteLease } from './file-lease.js'
import { createLogger } from './log.js'
import { DEBOUNCE_MS } from './constants.js'
import {
  coerceUiState,
  coerceUiStateGroup,
  reorderKnownIds,
  type UiStateGroup,
  type UiStateOp,
  type UiStateSnapshot,
} from '../shared/ui-state.js'

const log = createLogger('ui-state')

const FILE_NAME = 'ui-state.json'
const DOC_VERSION = 2
/** Tombstones only protect against peers that still hold the deleted entity.
 *  Keeping a bounded window is enough for any realistic offline period and
 *  keeps the file from growing without limit. */
const GROUP_TOMBSTONE_LIMIT = 512
const MEMBER_TOMBSTONE_LIMIT = 512

export type UiState = UiStateSnapshot
export type StoredSessionGroup = UiStateGroup

interface StoredGroupV2 {
  id: string
  name: string
  sessionIds: string[]
  activeSessionId?: string
  createdAt: number
  /** Latest change to any field. */
  updatedAt: number
  nameUpdatedAt: number
  membersUpdatedAt: number
  activeUpdatedAt: number
}

interface UiStateDoc {
  version: 2
  revision: number
  /** Array order is the group order. */
  groups: StoredGroupV2[]
  orderUpdatedAt: number
  sidebarOrder: string[]
  sidebarOrderUpdatedAt: number
  /** Kept in the v1 shape so an older reader does not turn every value into
   *  `!!object` = true; timestamps live in `collapsedMeta`. */
  collapsedGroups: Record<string, boolean>
  collapsedMeta: Record<string, number>
  groupTombstones: Record<string, number>
  memberTombstones: Record<string, Record<string, number>>
  clearedAt?: number
}

interface PendingMembers {
  adds: Map<string, number | undefined>
  removes: Set<string>
  order?: string[]
}

interface PendingChanges {
  creates: Set<string>
  deletes: Set<string>
  names: Set<string>
  actives: Set<string>
  members: Map<string, PendingMembers>
  groupOrder: boolean
  sidebarOrder: boolean
  collapsed: Set<string>
  clear: boolean
}

export interface UiStateStoreOptions {
  stateDir?: string
  /** Called after a merge changes the API-visible state (e.g. a remote
   *  tombstone discarded a stale local update). Wired to the settings hub. */
  onChange?: () => void
}

function emptyPending(): PendingChanges {
  return {
    creates: new Set(),
    deletes: new Set(),
    names: new Set(),
    actives: new Set(),
    members: new Map(),
    groupOrder: false,
    sidebarOrder: false,
    collapsed: new Set(),
    clear: false,
  }
}

function emptyDoc(): UiStateDoc {
  return {
    version: DOC_VERSION,
    revision: 0,
    groups: [],
    orderUpdatedAt: 0,
    sidebarOrder: [],
    sidebarOrderUpdatedAt: 0,
    collapsedGroups: {},
    collapsedMeta: {},
    groupTombstones: {},
    memberTombstones: {},
  }
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function uniqueStrings(ids: string[]): string[] {
  return [...new Set(ids)]
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return uniqueStrings(value.filter((item): item is string => typeof item === 'string'))
}

function numberRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = raw
  }
  return out
}

function memberTombstoneRecord(value: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [groupId, raw] of Object.entries(value as Record<string, unknown>)) {
    const entries = numberRecord(raw)
    if (Object.keys(entries).length > 0) out[groupId] = entries
  }
  return out
}

function coerceStoredGroup(raw: unknown, index: number): StoredGroupV2 | null {
  const group = coerceUiStateGroup(raw)
  if (!group) return null
  const obj = raw as Record<string, unknown>
  const updatedAt = num(obj.updatedAt)
  return {
    ...group,
    createdAt: num(obj.createdAt, index),
    updatedAt,
    nameUpdatedAt: num(obj.nameUpdatedAt, updatedAt),
    membersUpdatedAt: num(obj.membersUpdatedAt, updatedAt),
    activeUpdatedAt: num(obj.activeUpdatedAt, updatedAt),
  }
}

function docFromV1(raw: unknown): UiStateDoc {
  const snapshot = coerceUiState(raw)
  const doc = emptyDoc()
  doc.groups = snapshot.groups.map((group, index) => ({
    ...group,
    sessionIds: [...group.sessionIds],
    createdAt: index,
    updatedAt: 0,
    nameUpdatedAt: 0,
    membersUpdatedAt: 0,
    activeUpdatedAt: 0,
  }))
  doc.sidebarOrder = snapshot.sidebarOrder
  doc.collapsedGroups = snapshot.collapsedGroups
  doc.collapsedMeta = Object.fromEntries(Object.keys(snapshot.collapsedGroups).map((key) => [key, 0]))
  return doc
}

function coerceDoc(raw: unknown): UiStateDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.version !== DOC_VERSION) return null
  const doc = emptyDoc()
  doc.revision = num(obj.revision)
  if (Array.isArray(obj.groups)) {
    obj.groups.forEach((rawGroup, index) => {
      const group = coerceStoredGroup(rawGroup, index)
      if (group) doc.groups.push(group)
    })
  }
  doc.orderUpdatedAt = num(obj.orderUpdatedAt)
  doc.sidebarOrder = stringArray(obj.sidebarOrder)
  doc.sidebarOrderUpdatedAt = num(obj.sidebarOrderUpdatedAt)
  if (obj.collapsedGroups && typeof obj.collapsedGroups === 'object' && !Array.isArray(obj.collapsedGroups)) {
    for (const [key, value] of Object.entries(obj.collapsedGroups as Record<string, unknown>)) {
      doc.collapsedGroups[key] = !!value
    }
  }
  doc.collapsedMeta = numberRecord(obj.collapsedMeta)
  doc.groupTombstones = numberRecord(obj.groupTombstones)
  doc.memberTombstones = memberTombstoneRecord(obj.memberTombstones)
  if (typeof obj.clearedAt === 'number' && Number.isFinite(obj.clearedAt)) {
    doc.clearedAt = obj.clearedAt
  }
  return doc
}

function parseDoc(raw: unknown): UiStateDoc {
  return coerceDoc(raw) ?? docFromV1(raw)
}

function cloneGroup(group: StoredGroupV2): StoredGroupV2 {
  return {
    ...group,
    sessionIds: [...group.sessionIds],
  }
}

function cloneMemberTombstones(
  tombstones: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const [groupId, entries] of Object.entries(tombstones)) {
    out[groupId] = { ...entries }
  }
  return out
}

function isGroupLive(group: StoredGroupV2, doc: UiStateDoc): boolean {
  if (doc.clearedAt !== undefined && doc.clearedAt >= group.updatedAt) return false
  const deletedAt = doc.groupTombstones[group.id]
  return deletedAt === undefined || deletedAt < group.updatedAt
}

/** Repairs the invariants a writer is expected to maintain, so a doc read
 *  from disk (or written by an older host) can never expose a dead group or
 *  a removed member. */
function sanitizeDoc(doc: UiStateDoc): UiStateDoc {
  const groupTombstones = { ...doc.groupTombstones }
  const memberTombstones = cloneMemberTombstones(doc.memberTombstones)
  const groups: StoredGroupV2[] = []
  const seenGroups = new Set<string>()
  for (const group of doc.groups) {
    if (seenGroups.has(group.id) || !isGroupLive(group, doc)) continue
    seenGroups.add(group.id)
    const next = cloneGroup(group)
    const tombstones = memberTombstones[next.id]
    if (tombstones) {
      for (const [sessionId, removedAt] of Object.entries(tombstones)) {
        if (!next.sessionIds.includes(sessionId)) continue
        if (removedAt >= next.membersUpdatedAt) {
          next.sessionIds = next.sessionIds.filter((id) => id !== sessionId)
          if (next.activeSessionId === sessionId) delete next.activeSessionId
        } else {
          // The group's member list was rewritten after the removal.
          delete tombstones[sessionId]
        }
      }
      if (Object.keys(tombstones).length === 0) delete memberTombstones[next.id]
    }
    if (next.activeSessionId !== undefined && !next.sessionIds.includes(next.activeSessionId)) {
      delete next.activeSessionId
    }
    groups.push(next)
    if (groupTombstones[next.id] !== undefined) delete groupTombstones[next.id]
  }
  const liveIds = new Set(groups.map((group) => group.id))
  const collapsedGroups: Record<string, boolean> = {}
  const collapsedMeta: Record<string, number> = {}
  for (const [groupId, value] of Object.entries(doc.collapsedGroups)) {
    if (!liveIds.has(groupId)) continue
    collapsedGroups[groupId] = !!value
    collapsedMeta[groupId] = doc.collapsedMeta[groupId] ?? 0
  }
  return {
    ...doc,
    groups,
    sidebarOrder: uniqueStrings(doc.sidebarOrder),
    collapsedGroups,
    collapsedMeta,
    groupTombstones,
    memberTombstones,
  }
}

function viewOf(doc: UiStateDoc): UiState {
  return {
    groups: doc.groups.map((group) => ({
      id: group.id,
      name: group.name,
      sessionIds: [...group.sessionIds],
      ...(group.activeSessionId === undefined ? {} : { activeSessionId: group.activeSessionId }),
    })),
    sidebarOrder: [...doc.sidebarOrder],
    collapsedGroups: { ...doc.collapsedGroups },
  }
}

function viewKeyOf(view: UiState): string {
  return JSON.stringify({
    groups: view.groups,
    sidebarOrder: view.sidebarOrder,
    collapsedGroups: Object.keys(view.collapsedGroups)
      .sort()
      .map((key) => [key, view.collapsedGroups[key]]),
  })
}

function pruneTombstones(doc: UiStateDoc): void {
  const groupEntries = Object.entries(doc.groupTombstones)
  if (groupEntries.length > GROUP_TOMBSTONE_LIMIT) {
    groupEntries.sort((a, b) => b[1] - a[1])
    doc.groupTombstones = Object.fromEntries(groupEntries.slice(0, GROUP_TOMBSTONE_LIMIT))
  }
  for (const [groupId, entries] of Object.entries(doc.memberTombstones)) {
    const all = Object.entries(entries)
    if (all.length <= MEMBER_TOMBSTONE_LIMIT) continue
    all.sort((a, b) => b[1] - a[1])
    doc.memberTombstones[groupId] = Object.fromEntries(all.slice(0, MEMBER_TOMBSTONE_LIMIT))
  }
}

export class UiStateStore {
  private readonly file: string
  private readonly dir: string
  private readonly onChange?: () => void
  private doc: UiStateDoc = emptyDoc()
  private view: UiState = viewOf(this.doc)
  private viewKey = viewKeyOf(this.view)
  private pending: PendingChanges = emptyPending()
  private dirty = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing: Promise<void> = Promise.resolve()
  private flushing = false

  constructor(opts: UiStateStoreOptions = {}) {
    this.dir = opts.stateDir ?? joinPath(homedir(), DEFAULT_DIR_NAME)
    this.file = joinPath(this.dir, FILE_NAME)
    this.onChange = opts.onChange
  }

  /** Load state from disk. Missing or corrupt file → empty state. */
  async load(): Promise<UiState> {
    const doc = await this.readDoc()
    this.doc = doc ?? emptyDoc()
    this.pending = emptyPending()
    this.dirty = false
    this.refreshView()
    return this.view
  }

  /** Return the current API-visible snapshot. */
  getState(): UiState {
    return this.view
  }

  /** Apply an explicit op batch. No disk I/O here; the debounced flush merges
   *  with the other host and writes. */
  applyOps(ops: readonly UiStateOp[]): UiState {
    let changed = false
    for (const op of ops) {
      switch (op.type) {
        case 'group.add': changed = this.applyGroupAdd(op.group, op.index) || changed; break
        case 'group.delete': changed = this.applyGroupDelete(op.id) || changed; break
        case 'group.rename': changed = this.applyGroupRename(op.id, op.name) || changed; break
        case 'group.active': changed = this.applyGroupActive(op.id, op.sessionId) || changed; break
        case 'group.reorder': changed = this.applyGroupReorder(op.ids) || changed; break
        case 'member.add': changed = this.applyMemberAdd(op.groupId, op.sessionId, op.index) || changed; break
        case 'member.remove': changed = this.applyMemberRemove(op.groupId, op.sessionId) || changed; break
        case 'member.reorder': changed = this.applyMemberReorder(op.groupId, op.sessionIds) || changed; break
        case 'sidebar.order': changed = this.applySidebarOrder(op.ids) || changed; break
        case 'collapsed.set': changed = this.applyCollapsed(op.groupId, op.collapsed) || changed; break
      }
    }
    if (!changed) return this.view
    this.dirty = true
    this.schedule()
    this.refreshView()
    return this.view
  }

  /** Reset to the empty state (with a `clearedAt` horizon so a stale peer
   *  cannot restore the old groups) and write immediately. */
  async clearAll(): Promise<void> {
    this.doc = emptyDoc()
    this.pending = { ...emptyPending(), clear: true }
    this.dirty = true
    this.refreshView()
    await this.flush()
    this.onChange?.()
  }

  /** One-time import from legacy localStorage data. Only writes if the file
   *  does not already exist or is unreadable (idempotent guard), under the
   *  cross-process lock so both hosts cannot import different data. */
  async importFromLegacy(data: UiState): Promise<boolean> {
    let exists = true
    try {
      await readFile(this.file, 'utf8')
    } catch {
      exists = false
    }
    if (exists) return false

    const lease = await this.acquireLock()
    if (!lease) {
      log.warn('could not import legacy ui-state: lock is held')
      return false
    }
    try {
      try {
        await readFile(this.file, 'utf8')
        return false
      } catch {
        // Still missing — write the imported doc.
      }
      const snapshot = coerceUiState(data)
      const doc = emptyDoc()
      doc.revision = 1
      doc.orderUpdatedAt = 1
      doc.sidebarOrderUpdatedAt = 1
      doc.groups = snapshot.groups.map((group, index) => ({
        ...group,
        sessionIds: [...group.sessionIds],
        createdAt: index,
        updatedAt: 1,
        nameUpdatedAt: 1,
        membersUpdatedAt: 1,
        activeUpdatedAt: 1,
      }))
      doc.sidebarOrder = snapshot.sidebarOrder
      doc.collapsedGroups = snapshot.collapsedGroups
      doc.collapsedMeta = Object.fromEntries(Object.keys(snapshot.collapsedGroups).map((key) => [key, 1]))
      await writeAtomic(this.dir, this.file, doc)
      this.doc = doc
      this.pending = emptyPending()
      this.dirty = false
      this.refreshView()
      this.onChange?.()
      log.info('imported legacy localStorage state')
      return true
    } finally {
      lease.release()
    }
  }

  /** Adopt another host's on-disk changes. Read-only and skipped while local
   *  changes are pending; the flush merge will pick the file up instead. */
  async syncFromDisk(): Promise<boolean> {
    if (this.dirty || this.flushing) return false
    const doc = await this.readDoc()
    if (!doc) return false
    const before = this.viewKey
    this.doc = doc
    this.refreshView()
    return this.viewKey !== before
  }

  /** Immediate write, awaitable for shutdown and the reset route. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return
    const run = this.writing.then(() => this.flushOnce())
    this.writing = run.catch(() => undefined)
    try {
      await run
    } catch (err) {
      // flushOnce re-arms the debounce; the write is retried.
      log.warn(`ui-state flush failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ─── op application ──────────────────────────────────────────────

  private findGroup(id: string): StoredGroupV2 | undefined {
    return this.doc.groups.find((group) => group.id === id)
  }

  private pendingMembers(groupId: string): PendingMembers {
    let change = this.pending.members.get(groupId)
    if (!change) {
      change = { adds: new Map(), removes: new Set() }
      this.pending.members.set(groupId, change)
    }
    return change
  }

  private applyGroupAdd(raw: UiStateGroup, index?: number): boolean {
    const group = coerceUiStateGroup(raw)
    if (!group) return false
    const existing = this.doc.groups.find((item) => item.id === group.id)
    for (const sessionId of group.sessionIds) {
      this.detachFromOtherGroups(sessionId, group.id)
    }
    const stored: StoredGroupV2 = {
      ...group,
      sessionIds: [...group.sessionIds],
      createdAt: existing?.createdAt ?? this.doc.revision + 1,
      updatedAt: this.doc.revision + 1,
      nameUpdatedAt: this.doc.revision + 1,
      membersUpdatedAt: this.doc.revision + 1,
      activeUpdatedAt: this.doc.revision + 1,
    }
    if (existing) {
      this.doc.groups = this.doc.groups.map((item) => (item.id === stored.id ? stored : item))
    } else {
      const at = index === undefined
        ? this.doc.groups.length
        : Math.max(0, Math.min(index, this.doc.groups.length))
      this.doc.groups = [
        ...this.doc.groups.slice(0, at),
        stored,
        ...this.doc.groups.slice(at),
      ]
    }
    this.pending.creates.add(stored.id)
    this.pending.deletes.delete(stored.id)
    this.pending.names.delete(stored.id)
    this.pending.actives.delete(stored.id)
    this.pending.members.delete(stored.id)
    // A full add carries the authoritative order for this entity; the client
    // emits a group.reorder when the array position matters.
    if (!existing || index !== undefined) this.pending.groupOrder = true
    return true
  }

  private applyGroupDelete(id: string): boolean {
    this.doc.groups = this.doc.groups.filter((group) => group.id !== id)
    this.pending.creates.delete(id)
    this.pending.deletes.add(id)
    this.pending.names.delete(id)
    this.pending.actives.delete(id)
    this.pending.members.delete(id)
    delete this.doc.collapsedGroups[id]
    delete this.doc.collapsedMeta[id]
    return true
  }

  private applyGroupRename(id: string, name: string): boolean {
    const group = this.findGroup(id)
    if (!group || group.name === name) return false
    group.name = name
    this.pending.names.add(id)
    return true
  }

  private applyGroupActive(id: string, sessionId?: string): boolean {
    const group = this.findGroup(id)
    if (!group) return false
    const next = sessionId !== undefined && group.sessionIds.includes(sessionId) ? sessionId : undefined
    if (group.activeSessionId === next) return false
    if (next === undefined) delete group.activeSessionId
    else group.activeSessionId = next
    this.pending.actives.add(id)
    return true
  }

  private applyGroupReorder(ids: string[]): boolean {
    const current = this.doc.groups.map((group) => group.id)
    const next = reorderKnownIds(current, ids)
    if (next.every((id, index) => id === current[index])) return false
    const byId = new Map(this.doc.groups.map((group) => [group.id, group]))
    this.doc.groups = next
      .map((id) => byId.get(id))
      .filter((group): group is StoredGroupV2 => group !== undefined)
    this.pending.groupOrder = true
    return true
  }

  private applyMemberAdd(groupId: string, sessionId: string, index?: number): boolean {
    const group = this.findGroup(groupId)
    if (!group) return false
    this.detachFromOtherGroups(sessionId, groupId)
    if (group.sessionIds.includes(sessionId)) return false
    const at = index === undefined
      ? group.sessionIds.length
      : Math.max(0, Math.min(index, group.sessionIds.length))
    group.sessionIds = [
      ...group.sessionIds.slice(0, at),
      sessionId,
      ...group.sessionIds.slice(at),
    ]
    const change = this.pendingMembers(groupId)
    change.adds.set(sessionId, index)
    change.removes.delete(sessionId)
    change.order = [...group.sessionIds]
    return true
  }

  private applyMemberRemove(groupId: string, sessionId: string): boolean {
    const group = this.findGroup(groupId)
    if (!group) return false
    if (group.sessionIds.includes(sessionId)) {
      group.sessionIds = group.sessionIds.filter((id) => id !== sessionId)
      if (group.activeSessionId === sessionId) {
        delete group.activeSessionId
        this.pending.actives.add(groupId)
      }
    }
    const change = this.pendingMembers(groupId)
    change.adds.delete(sessionId)
    change.removes.add(sessionId)
    change.order = [...group.sessionIds]
    return true
  }

  private applyMemberReorder(groupId: string, sessionIds: string[]): boolean {
    const group = this.findGroup(groupId)
    if (!group) return false
    const next = reorderKnownIds(group.sessionIds, sessionIds)
    if (next.every((id, index) => id === group.sessionIds[index])) return false
    group.sessionIds = next
    this.pendingMembers(groupId).order = [...next]
    return true
  }

  private applySidebarOrder(ids: string[]): boolean {
    const next = uniqueStrings(ids)
    if (next.length === this.doc.sidebarOrder.length
      && next.every((id, index) => id === this.doc.sidebarOrder[index])) {
      return false
    }
    this.doc.sidebarOrder = next
    this.pending.sidebarOrder = true
    return true
  }

  private applyCollapsed(groupId: string, collapsed: boolean): boolean {
    if (!!this.doc.collapsedGroups[groupId] === collapsed) return false
    this.doc.collapsedGroups[groupId] = collapsed
    this.doc.collapsedMeta[groupId] = this.doc.revision + 1
    this.pending.collapsed.add(groupId)
    return true
  }

  /** Exclusive membership: adding a session to one group removes it from any
   *  other. The client applies the same rule; enforcing it here keeps two
   *  hosts adding the same session to different groups from duplicating it. */
  private detachFromOtherGroups(sessionId: string, exceptGroupId: string): void {
    for (const group of this.doc.groups) {
      if (group.id === exceptGroupId || !group.sessionIds.includes(sessionId)) continue
      group.sessionIds = group.sessionIds.filter((id) => id !== sessionId)
      if (group.activeSessionId === sessionId) {
        delete group.activeSessionId
        this.pending.actives.add(group.id)
      }
      const change = this.pendingMembers(group.id)
      change.adds.delete(sessionId)
      change.removes.add(sessionId)
      change.order = [...group.sessionIds]
    }
  }

  // ─── disk merge ──────────────────────────────────────────────────

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, DEBOUNCE_MS)
    this.timer.unref?.()
  }

  private refreshView(): void {
    this.view = viewOf(this.doc)
    this.viewKey = viewKeyOf(this.view)
  }

  private async readDoc(): Promise<UiStateDoc | undefined> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') log.warn(`failed to read ${this.file}: ${(err as Error).message}`)
      return undefined
    }
    try {
      return sanitizeDoc(parseDoc(JSON.parse(raw)))
    } catch (err) {
      log.warn(`could not parse ${this.file}; treating it as empty: ${(err as Error).message}`)
      return undefined
    }
  }

  private async acquireLock(): Promise<FileWriteLease | null> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        return acquireFileWriteLease(
          `${this.file}.lock`,
          () => new Error('ui-state is locked by another process'),
        )
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    return null
  }

  private async flushOnce(): Promise<void> {
    if (!this.dirty) return
    this.flushing = true
    const beforeView = this.viewKey
    let lease: FileWriteLease | null = null
    try {
      lease = await this.acquireLock()
      if (!lease) {
        log.warn('ui-state flush skipped: lock is still held')
        this.schedule()
        return
      }
      const remote = await this.readDoc()
      const merged = this.mergeWithRemote(remote)
      await writeAtomic(this.dir, this.file, merged)
      this.doc = merged
      this.pending = emptyPending()
      this.dirty = false
      this.refreshView()
      if (this.viewKey !== beforeView) this.onChange?.()
    } catch (err) {
      this.dirty = true
      this.schedule()
      throw err
    } finally {
      this.flushing = false
      lease?.release()
    }
  }

  private mergeWithRemote(remote: UiStateDoc | undefined): UiStateDoc {
    const baseRevision = Math.max(this.doc.revision, remote?.revision ?? 0)
    const revision = baseRevision + 1
    const pending = this.pending

    if (pending.clear) {
      return {
        version: DOC_VERSION,
        revision,
        groups: [],
        orderUpdatedAt: revision,
        sidebarOrder: [],
        sidebarOrderUpdatedAt: revision,
        collapsedGroups: {},
        collapsedMeta: {},
        groupTombstones: {},
        memberTombstones: {},
        clearedAt: revision,
      }
    }

    const remoteDoc = remote ?? emptyDoc()
    const clearedAt = remoteDoc.clearedAt
    const groupTombstones = { ...remoteDoc.groupTombstones }
    const memberTombstones = cloneMemberTombstones(remoteDoc.memberTombstones)
    const groups = new Map<string, StoredGroupV2>()
    for (const group of remoteDoc.groups) {
      if (isGroupLive(group, remoteDoc)) groups.set(group.id, cloneGroup(group))
    }

    // A local group the remote writer does not know about (missing file entry
    // without a tombstone, e.g. an old host that dropped it) is preserved
    // unless a tombstone/clear explicitly covers it.
    for (const local of this.doc.groups) {
      if (groups.has(local.id) || pending.deletes.has(local.id)) continue
      const deletedAt = groupTombstones[local.id]
      if (deletedAt !== undefined && deletedAt >= local.updatedAt) continue
      if (clearedAt !== undefined && clearedAt >= local.updatedAt) continue
      groups.set(local.id, cloneGroup(local))
    }

    for (const id of pending.deletes) {
      groups.delete(id)
      groupTombstones[id] = revision
      delete memberTombstones[id]
    }

    for (const id of pending.creates) {
      const local = this.doc.groups.find((group) => group.id === id)
      if (!local) continue
      const group = cloneGroup(local)
      // A retry after a lost response already has the group on disk; keep its
      // creation slot. A genuine re-add (Undo) has no remote copy and appends.
      group.createdAt = groups.get(id)?.createdAt ?? revision
      group.updatedAt = revision
      group.nameUpdatedAt = revision
      group.membersUpdatedAt = revision
      group.activeUpdatedAt = revision
      if (group.activeSessionId !== undefined && !group.sessionIds.includes(group.activeSessionId)) {
        delete group.activeSessionId
      }
      groups.set(id, group)
      delete groupTombstones[id]
      delete memberTombstones[id]
    }

    for (const id of pending.names) {
      if (pending.creates.has(id)) continue
      const local = this.doc.groups.find((group) => group.id === id)
      const target = groups.get(id)
      if (!local || !target) continue
      target.name = local.name
      target.nameUpdatedAt = revision
      target.updatedAt = revision
    }

    for (const id of pending.actives) {
      if (pending.creates.has(id)) continue
      const local = this.doc.groups.find((group) => group.id === id)
      const target = groups.get(id)
      if (!local || !target) continue
      if (local.activeSessionId !== undefined && target.sessionIds.includes(local.activeSessionId)) {
        target.activeSessionId = local.activeSessionId
      } else {
        delete target.activeSessionId
      }
      target.activeUpdatedAt = revision
      target.updatedAt = revision
    }

    for (const [id, change] of pending.members) {
      if (pending.creates.has(id)) continue
      const target = groups.get(id)
      if (!target) continue // a remote delete wins over a stale member edit
      let members = [...target.sessionIds]
      for (const sessionId of change.removes) {
        members = members.filter((item) => item !== sessionId)
        const tombstones = memberTombstones[id] ?? {}
        tombstones[sessionId] = revision
        memberTombstones[id] = tombstones
        if (target.activeSessionId === sessionId) delete target.activeSessionId
      }
      for (const [sessionId, index] of change.adds) {
        if (members.includes(sessionId)) continue
        const at = index === undefined
          ? members.length
          : Math.max(0, Math.min(index, members.length))
        members.splice(at, 0, sessionId)
        const tombstones = memberTombstones[id]
        if (tombstones) delete tombstones[sessionId]
      }
      if (change.order) members = reorderKnownIds(members, change.order)
      target.sessionIds = members
      target.membersUpdatedAt = revision
      target.updatedAt = revision
    }

    // Apply tombstones/clear to the merged groups. A tombstone equal to or
    // newer than the group kills it; a newer group is a later explicit
    // re-add and clears the tombstone.
    for (const [id, group] of [...groups]) {
      const deletedAt = groupTombstones[id]
      if ((deletedAt !== undefined && deletedAt >= group.updatedAt)
        || (clearedAt !== undefined && clearedAt >= group.updatedAt)) {
        groups.delete(id)
        continue
      }
      if (deletedAt !== undefined) delete groupTombstones[id]
      const tombstones = memberTombstones[id]
      if (!tombstones) continue
      const localAdds = pending.members.get(id)?.adds
      for (const [sessionId, removedAt] of Object.entries(tombstones)) {
        if (!group.sessionIds.includes(sessionId)) continue
        if (localAdds?.has(sessionId)) {
          delete tombstones[sessionId]
          continue
        }
        if (removedAt >= group.membersUpdatedAt) {
          group.sessionIds = group.sessionIds.filter((item) => item !== sessionId)
          if (group.activeSessionId === sessionId) delete group.activeSessionId
        } else {
          delete tombstones[sessionId]
        }
      }
      if (Object.keys(tombstones).length === 0) delete memberTombstones[id]
    }

    // Group order: a local reorder wins; otherwise the remote order is the
    // base and any local-only/new groups append in local order.
    const localOrder = new Map(this.doc.groups.map((group, index) => [group.id, index]))
    const baseOrder = (!remote || pending.groupOrder)
      ? this.doc.groups.map((group) => group.id)
      : remoteDoc.groups.map((group) => group.id)
    const ordered: StoredGroupV2[] = []
    const seen = new Set<string>()
    for (const id of baseOrder) {
      const group = groups.get(id)
      if (!group || seen.has(id)) continue
      ordered.push(group)
      seen.add(id)
    }
    const leftovers = [...groups.values()].filter((group) => !seen.has(group.id))
    leftovers.sort((a, b) => {
      const ai = localOrder.get(a.id)
      const bi = localOrder.get(b.id)
      if (ai !== undefined && bi !== undefined) return ai - bi
      if (ai !== undefined) return -1
      if (bi !== undefined) return 1
      return a.createdAt - b.createdAt || a.id.localeCompare(b.id)
    })
    ordered.push(...leftovers)

    // Exclusive membership is an invariant of the group model. A group that was
    // explicitly created or received a local member wins over a stale remote
    // group that still lists the same session.
    const priority = new Set<string>(pending.creates)
    for (const [id, change] of pending.members) {
      if (change.adds.size > 0) priority.add(id)
    }
    const claimed = new Set<string>()
    const claim = (group: StoredGroupV2): void => {
      group.sessionIds = group.sessionIds.filter((id) => !claimed.has(id))
      for (const id of group.sessionIds) claimed.add(id)
      if (group.activeSessionId !== undefined && !group.sessionIds.includes(group.activeSessionId)) {
        delete group.activeSessionId
      }
    }
    for (const group of ordered) if (priority.has(group.id)) claim(group)
    for (const group of ordered) if (!priority.has(group.id)) claim(group)

    const sidebarBase = remote ? remoteDoc.sidebarOrder : this.doc.sidebarOrder
    const sidebarOrder = uniqueStrings(
      pending.sidebarOrder ? this.doc.sidebarOrder : sidebarBase,
    )
    const liveIds = new Set(ordered.map((group) => group.id))
    const collapsedGroups: Record<string, boolean> = {}
    const collapsedMeta: Record<string, number> = {}
    const collapsedBase = remote ? remoteDoc.collapsedGroups : this.doc.collapsedGroups
    const collapsedMetaBase = remote ? remoteDoc.collapsedMeta : this.doc.collapsedMeta
    for (const [groupId, value] of Object.entries(collapsedBase)) {
      if (!liveIds.has(groupId)) continue
      collapsedGroups[groupId] = !!value
      collapsedMeta[groupId] = collapsedMetaBase[groupId] ?? 0
    }
    for (const groupId of pending.collapsed) {
      if (!liveIds.has(groupId)) continue
      collapsedGroups[groupId] = !!this.doc.collapsedGroups[groupId]
      collapsedMeta[groupId] = revision
    }

    const doc: UiStateDoc = {
      version: DOC_VERSION,
      revision,
      groups: ordered,
      orderUpdatedAt: pending.groupOrder ? revision : remoteDoc.orderUpdatedAt,
      sidebarOrder,
      sidebarOrderUpdatedAt: pending.sidebarOrder ? revision : remoteDoc.sidebarOrderUpdatedAt,
      collapsedGroups,
      collapsedMeta,
      groupTombstones,
      memberTombstones,
      ...(clearedAt === undefined ? {} : { clearedAt }),
    }
    pruneTombstones(doc)
    return doc
  }
}