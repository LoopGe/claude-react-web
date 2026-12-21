// Team attention: global (lead-session) attention summaries for every team in
// the session list. Subscribes the shared WS `team-subscribe` channel for each
// team root, merges complete `team-snapshot` frames (rev-guarded), and keeps a
// browser-local unread watermark per root (`lastReadSeq` in localStorage, same
// model as session unread `lastSeenTurn`).
//
// Surfaces consume it through `useTeamAttention(rootId)`:
//   - the Team side-panel tab badge (`unread + pendingApprovals`)
//   - sidebar lead-row status chips (running / dormant members, approvals, unread)
//   - the Team page read marker (`markRead` on mount / focus / new snapshot)
//
// Consumers outside a <TeamAttentionProvider> (unit tests, isolated renders)
// get the frozen empty summary and a no-op store.

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { SessionInfo } from '../types'
import type { TeamSnapshot } from '../../shared/team'
import { useWsHub } from '../hooks/useWsHub'
import { TEAM_LAST_READ_SEQ_KEY } from '../constants/storageKeys'

export interface TeamAttentionSummary {
  unread: number
  pendingApprovals: number
  total: number
  /** Names of live (running, non-terminated) teammates, sorted. */
  liveMembers: string[]
  /** Live teammates with a turn in flight (`SessionInfo.working`), sorted. */
  workingMembers: string[]
  memberCount: number
  /** Browser-local read watermark (highest read message seq for this root). */
  lastReadSeq: number
}

const FROZEN_EMPTY_LIVE: string[] = Object.freeze([]) as unknown as string[]
const FROZEN_EMPTY_ROSTER: SessionInfo[] = Object.freeze([]) as unknown as SessionInfo[]

export const EMPTY_TEAM_ATTENTION: TeamAttentionSummary = Object.freeze({
  unread: 0,
  pendingApprovals: 0,
  total: 0,
  liveMembers: FROZEN_EMPTY_LIVE,
  workingMembers: FROZEN_EMPTY_LIVE,
  memberCount: 0,
  lastReadSeq: 0,
})

/** Keep the newer complete team snapshot. A failure snapshot has no stored rev
 *  (0 on a corrupt file), so failure/repair transitions always win over the
 *  numeric guard; otherwise a regressing snapshot is dropped. An empty rev-0
 *  snapshot is a cleared/absent store (e.g. the root was deleted by another
 *  host) — accept it as the new baseline. Shared by TeamPage and the attention
 *  store so both merge frames identically. */
export function preferTeamSnapshot(prev: TeamSnapshot | null | undefined, next: TeamSnapshot): TeamSnapshot {
  if (!prev) return next
  if (Boolean(next.failure) !== Boolean(prev.failure)) return next
  if (isEmptyTeamBaseline(next)) return next
  return prev.rev > next.rev ? prev : next
}

export function teamMessageMaxSeq(snapshot: TeamSnapshot | null | undefined): number {
  if (!snapshot) return 0
  let max = 0
  for (const message of snapshot.messages) {
    if (message.seq > max) max = message.seq
  }
  return max
}

/** Display name for a team member session (team binding, then title, then id prefix). */
export function teamMemberDisplayName(session: SessionInfo): string {
  return session.team?.name ?? session.title ?? session.id.slice(0, 8)
}

/** The team root id a session leads, or null for non-leads/members. */
export function leadTeamRootId(session: SessionInfo): string | null {
  return session.team?.role === 'lead' ? session.id : null
}

/** An empty rev-0 snapshot is a cleared/absent store baseline. */
export function isEmptyTeamBaseline(snapshot: TeamSnapshot): boolean {
  return !snapshot.failure && snapshot.rev === 0 && snapshot.tasks.length === 0 && snapshot.messages.length === 0
}

/** Distinct team roots led by sessions in the list. Only lead sessions
 *  subscribe a team channel; members share their lead's root. */
export function teamRootIds(sessions: readonly SessionInfo[]): string[] {
  const roots = new Set<string>()
  for (const session of sessions) {
    if (session.team?.role === 'lead') roots.add(session.id)
  }
  return [...roots].sort()
}

function loadReadSeqs(): Record<string, number> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = Math.floor(value)
    }
    return out
  } catch {
    return {}
  }
}

function saveReadSeqs(seqs: Record<string, number>): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (Object.keys(seqs).length === 0) localStorage.removeItem(TEAM_LAST_READ_SEQ_KEY)
    else localStorage.setItem(TEAM_LAST_READ_SEQ_KEY, JSON.stringify(seqs))
  } catch {
    // quota / disabled storage: keep the in-memory watermark
  }
}

function sameSummary(a: TeamAttentionSummary, b: TeamAttentionSummary): boolean {
  return (
    a.unread === b.unread &&
    a.pendingApprovals === b.pendingApprovals &&
    a.total === b.total &&
    a.memberCount === b.memberCount &&
    a.liveMembers.length === b.liveMembers.length &&
    a.liveMembers.every((name, index) => name === b.liveMembers[index]) &&
    a.workingMembers.length === b.workingMembers.length &&
    a.workingMembers.every((name, index) => name === b.workingMembers[index]) &&
    a.lastReadSeq === b.lastReadSeq
  )
}

/** The roster snapshot is stable while its `SessionInfo` references are
 *  unchanged, so a header/team subscriber only re-renders when a member row
 *  actually changed. */
function sameRoster(a: SessionInfo[], b: SessionInfo[]): boolean {
  return a.length === b.length && a.every((session, index) => session === b[index])
}

class TeamAttentionStore {
  private sessions: SessionInfo[] = []
  private snapshots = new Map<string, TeamSnapshot>()
  private readSeqs: Record<string, number> = loadReadSeqs()
  private listeners = new Set<() => void>()
  private cache = new Map<string, TeamAttentionSummary>()
  private rosters = new Map<string, SessionInfo[]>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private computeSummary(rootId: string): TeamAttentionSummary {
    const members = this.sessions.filter((session) => session.team?.role === 'member' && session.team.rootId === rootId)
    let pendingApprovals = 0
    const liveMembers: string[] = []
    const workingMembers: string[] = []
    for (const member of members) {
      pendingApprovals += member.pendingPermissionCount ?? 0
      if (member.running && !member.terminated) {
        const name = teamMemberDisplayName(member)
        liveMembers.push(name)
        if (member.working) workingMembers.push(name)
      }
    }
    liveMembers.sort()
    workingMembers.sort()
    const snapshot = this.snapshots.get(rootId)
    const readSeq = this.readSeqs[rootId] ?? 0
    let unread = 0
    if (snapshot) {
      for (const message of snapshot.messages) {
        if (message.to === 'lead' && message.seq > readSeq) unread += 1
      }
    }
    return {
      unread,
      pendingApprovals,
      total: unread + pendingApprovals,
      liveMembers,
      workingMembers,
      memberCount: members.length,
      lastReadSeq: readSeq,
    }
  }

  /** Lead first, then members sorted by their team display name. */
  private computeRoster(rootId: string): SessionInfo[] {
    let lead: SessionInfo | undefined
    const members: SessionInfo[] = []
    for (const session of this.sessions) {
      const team = session.team
      if (!team || team.rootId !== rootId) continue
      if (team.role === 'lead') lead = session
      else if (team.role === 'member') members.push(session)
    }
    members.sort((a, b) => teamMemberDisplayName(a).localeCompare(teamMemberDisplayName(b)))
    const roster = lead ? [lead, ...members] : members
    return roster.length === 0 ? FROZEN_EMPTY_ROSTER : roster
  }

  private recompute(): void {
    const roots = new Set(teamRootIds(this.sessions))
    const nextCache = new Map<string, TeamAttentionSummary>()
    const nextRosters = new Map<string, SessionInfo[]>()
    for (const rootId of roots) {
      const summary = this.computeSummary(rootId)
      const prev = this.cache.get(rootId)
      nextCache.set(rootId, prev && sameSummary(prev, summary) ? prev : summary)
      const roster = this.computeRoster(rootId)
      const prevRoster = this.rosters.get(rootId)
      nextRosters.set(rootId, prevRoster && sameRoster(prevRoster, roster) ? prevRoster : roster)
    }
    this.cache = nextCache
    this.rosters = nextRosters
    this.notify()
  }

  setSessions(sessions: SessionInfo[], hydrated: boolean): void {
    this.sessions = sessions
    if (hydrated) {
      const roots = new Set(teamRootIds(sessions))
      let pruned = false
      for (const key of Object.keys(this.readSeqs)) {
        if (!roots.has(key)) {
          delete this.readSeqs[key]
          pruned = true
        }
      }
      for (const rootId of [...this.snapshots.keys()]) {
        if (!roots.has(rootId)) this.snapshots.delete(rootId)
      }
      if (pruned) saveReadSeqs(this.readSeqs)
    }
    this.recompute()
  }

  applySnapshot(snapshot: TeamSnapshot): void {
    const rootId = snapshot.rootId
    const prev = this.snapshots.get(rootId)
    const merged = preferTeamSnapshot(prev, snapshot)
    if (prev === merged) return
    this.snapshots.set(rootId, merged)
    let readChanged = false
    if (!merged.failure) {
      const maxSeq = teamMessageMaxSeq(merged)
      if (isEmptyTeamBaseline(merged)) {
        if (this.readSeqs[rootId] !== undefined) {
          delete this.readSeqs[rootId]
          readChanged = true
        }
      } else if (maxSeq < (this.readSeqs[rootId] ?? 0)) {
        // Store recreated / seq restarted: reset the watermark so new messages
        // starting from seq 1 are not swallowed by the old watermark.
        this.readSeqs[rootId] = 0
        readChanged = true
      }
    }
    if (readChanged) saveReadSeqs(this.readSeqs)
    this.recompute()
  }

  getSummary = (rootId: string): TeamAttentionSummary => {
    const hit = this.cache.get(rootId)
    if (hit) return hit
    const computed = this.computeSummary(rootId)
    this.cache.set(rootId, computed)
    return computed
  }

  getRoster = (rootId: string): SessionInfo[] => {
    const hit = this.rosters.get(rootId)
    if (hit) return hit
    const computed = this.computeRoster(rootId)
    this.rosters.set(rootId, computed)
    return computed
  }

  /** Advance the read watermark for one team root to `seq` (monotonic). */
  markRead(rootId: string, seq: number): void {
    const next = Math.max(0, Math.floor(seq))
    if (next <= (this.readSeqs[rootId] ?? 0)) return
    this.readSeqs = { ...this.readSeqs, [rootId]: next }
    saveReadSeqs(this.readSeqs)
    this.recompute()
  }

  syncReadSeqsFromStorage(): void {
    this.readSeqs = loadReadSeqs()
    this.recompute()
  }
}

const TeamAttentionContext = createContext<TeamAttentionStore | null>(null)

function noopSubscribe(): () => void {
  return () => {}
}

/** Mount once at the app root (inside WsHubProvider). Subscribes every team
 *  root present in the session list and keeps the attention store current. */
export function TeamAttentionProvider({ sessions, hydrated = true, children }: { sessions: SessionInfo[]; hydrated?: boolean; children: ReactNode }) {
  const hub = useWsHub()
  const [store] = useState(() => new TeamAttentionStore())

  useEffect(() => {
    store.setSessions(sessions, hydrated)
  }, [store, sessions, hydrated])

  const rootsKey = useMemo(() => teamRootIds(sessions).join('\n'), [sessions])
  useEffect(() => {
    const ids = rootsKey ? rootsKey.split('\n') : []
    if (ids.length === 0) return
    const releases = ids.map((id) => hub.subscribeTeam(id))
    return () => {
      for (const release of releases) release()
    }
  }, [hub, rootsKey])

  useEffect(() => {
    return hub.addListener((frame) => {
      if (frame.kind !== 'team-snapshot') return
      const { kind: _kind, ...snapshot } = frame
      store.applySnapshot(snapshot as TeamSnapshot)
    })
  }, [hub, store])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (event: StorageEvent) => {
      if (event.key === TEAM_LAST_READ_SEQ_KEY || event.key === null) store.syncReadSeqsFromStorage()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [store])

  return <TeamAttentionContext.Provider value={store}>{children}</TeamAttentionContext.Provider>
}

/** Per-root attention summary. Stable object identity while unchanged, so
 *  unrelated cards do not re-render on unrelated team updates. Returns the
 *  frozen empty summary outside a provider. */
export function useTeamAttention(rootId: string | null | undefined): TeamAttentionSummary {
  const store = useContext(TeamAttentionContext)
  const subscribe = useMemo(() => (store ? store.subscribe : noopSubscribe), [store])
  const getSnapshot = () => (store && rootId ? store.getSummary(rootId) : EMPTY_TEAM_ATTENTION)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Per-root team roster: the lead first, then members sorted by team name.
 *  Stable array identity while the roster's `SessionInfo` references are
 *  unchanged. Returns a frozen empty array outside a provider. */
export function useTeamRoster(rootId: string | null | undefined): SessionInfo[] {
  const store = useContext(TeamAttentionContext)
  const subscribe = useMemo(() => (store ? store.subscribe : noopSubscribe), [store])
  const getSnapshot = () => (store && rootId ? store.getRoster(rootId) : FROZEN_EMPTY_ROSTER)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Optional store handle for imperative actions (TeamPage read markers). */
export function useOptionalTeamAttentionStore(): TeamAttentionStore | null {
  return useContext(TeamAttentionContext)
}
