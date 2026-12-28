// Test-side view of TeamService's private collaborators.

import type { TeamHost } from '../team-core.js'
import type { TeamService } from '../team-service.js'

export interface TeamServiceTestView {
  host: TeamHost
  waitStates: Map<string, { waiters: Set<unknown> }>
  pollTimer: ReturnType<typeof setInterval> | null
  staleTimer: ReturnType<typeof setInterval> | null
  staleRoots: Set<string>
  dropPendingForRoot(rootId: string, reason: string): void
}

interface TeamServicePrivateSurface {
  runtime: { host: TeamHost }
  snapshot: {
    waitStatesForTest: Map<string, { waiters: Set<unknown> }>
    pollTimerForTest: ReturnType<typeof setInterval> | null
    staleTimerForTest: ReturnType<typeof setInterval> | null
    staleRootsForTest: Set<string>
  }
  delivery: {
    dropPendingForRoot(rootId: string, reason: string): void
  }
}

/** Narrow access to TeamService's private collaborators for tests. */
export function teamServiceTestView(service: TeamService): TeamServiceTestView {
  const raw = service as unknown as TeamServicePrivateSurface
  return {
    get host() {
      return raw.runtime.host
    },
    get waitStates() {
      return raw.snapshot.waitStatesForTest
    },
    get pollTimer() {
      return raw.snapshot.pollTimerForTest
    },
    get staleTimer() {
      return raw.snapshot.staleTimerForTest
    },
    get staleRoots() {
      return raw.snapshot.staleRootsForTest
    },
    dropPendingForRoot(rootId, reason) {
      raw.delivery.dropPendingForRoot(rootId, reason)
    },
  }
}
