// The single seam through which session content enters a native session.
//
// A source registers once with its host adapter (the Claude marketplace adapter,
// a bundled first-party source, later an app plugin). Activation is per source:
// `sessionId = null` is the global default, a concrete session id overrides it.
// The registry owns ORDER (registration sequence) and the live-update fan-out;
// composition itself lives in compose.ts.
//
// Nothing here knows what a marketplace, a plugin, or a `.claude-plugin` bundle
// is. That knowledge stays in the adapter.

import { composeSessionContributions, type ContributionEntry } from './compose.js'
import { createLogger } from '../log.js'
import type {
  ContributionSource,
  SessionContributionSnapshot,
  SourceQuery,
} from '../../shared/session-contributions/types.js'

const log = createLogger('session-contributions')

export type ContributionChangeListener = (sourceIds: readonly string[]) => void

export class ContributionRegistry {
  private readonly entries = new Map<string, ContributionEntry>()
  private readonly globalActive = new Map<string, boolean>()
  private readonly sessionActive = new Map<string, Map<string, boolean>>()
  private readonly listeners = new Set<ContributionChangeListener>()
  private nextOrder = 0

  /** Register a source. Throws on a duplicate id, an empty id, or an empty kind
   *  declaration — a source that contributes nothing is a caller bug, not a
   *  silent no-op. Registration itself notifies: a source appearing mid-run must
   *  refresh live sessions, not wait for the caller to remember. Returns a
   *  disposer that is idempotent and also notifies. */
  register(source: ContributionSource): () => void {
    if (!source.id) throw new Error('contribution source id must be non-empty')
    if (source.kinds.length === 0) throw new Error(`contribution source ${source.id}: kinds must be non-empty`)
    if (this.entries.has(source.id)) throw new Error(`contribution source already registered: ${source.id}`)
    this.entries.set(source.id, { source, order: this.nextOrder++ })
    this.notify([source.id])
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.entries.delete(source.id)
      this.globalActive.delete(source.id)
      for (const map of this.sessionActive.values()) map.delete(source.id)
      this.notify([source.id])
    }
  }

  has(sourceId: string): boolean {
    return this.entries.has(sourceId)
  }

  ids(): string[] {
    return [...this.entries.keys()]
  }

  /** Flip a source's activation. Notifies as part of the same call: leaving the
   *  push to the caller is exactly the kind of "forgot to fan out" bug this seam
   *  exists to prevent. A batch that flips many sources pays one notification
   *  per flip; the listener coalesces its own reloads. */
  setActive(sessionId: string | null, sourceId: string, active: boolean): void {
    if (!this.entries.has(sourceId)) throw new Error(`unknown contribution source: ${sourceId}`)
    if (sessionId === null) {
      this.globalActive.set(sourceId, active)
    } else {
      let map = this.sessionActive.get(sessionId)
      if (!map) {
        map = new Map()
        this.sessionActive.set(sessionId, map)
      }
      map.set(sourceId, active)
    }
    this.notify([sourceId])
  }

  /** Global default is ACTIVE: adapters register only the sources that are
   *  currently enabled, then disable the ones the user turned off. */
  isActive(sessionId: string, sourceId: string): boolean {
    const perSession = this.sessionActive.get(sessionId)?.get(sourceId)
    if (perSession !== undefined) return perSession
    return this.globalActive.get(sourceId) ?? true
  }

  activeEntries(sessionId: string): ContributionEntry[] {
    return [...this.entries.values()].filter((entry) => this.isActive(sessionId, entry.source.id))
  }

  activeIds(sessionId: string): string[] {
    return this.activeEntries(sessionId).map((entry) => entry.source.id)
  }

  /** Every registered selection token, in registration order. Core treats them
   *  as opaque; only the adapter that set `selectionKey` knows their shape. */
  selectionTokens(): string[] {
    const tokens: string[] = []
    for (const entry of this.entries.values()) {
      if (entry.source.selectionKey !== undefined) tokens.push(entry.source.selectionKey)
    }
    return tokens
  }

  /** Forget a destroyed session's overrides. */
  clearSession(sessionId: string): void {
    this.sessionActive.delete(sessionId)
  }

  async snapshot(query: SourceQuery): Promise<SessionContributionSnapshot> {
    return composeSessionContributions(this.activeEntries(query.sessionId), query)
  }

  /** The single invalidation fan-out: the caller (adapter or plugin host) says
   *  which sources changed; the listener re-pulls and pushes a new snapshot. */
  onChange(listener: ContributionChangeListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  notify(sourceIds: readonly string[]): void {
    for (const listener of this.listeners) {
      try {
        listener(sourceIds)
      } catch (err) {
        // A throwing listener must not break the toggle/refresh caller, but it
        // must not vanish either: the listener owns its own error reporting, and
        // this is the seam's last chance to say it happened.
        log.warn(`contribution change listener failed for ${sourceIds.join(', ')}:`, err)
      }
    }
  }
}
