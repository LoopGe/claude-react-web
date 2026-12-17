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
  ContributionSourceDescriptor,
  SessionContributionSnapshot,
  SourceDescriptor,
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
  /** While > 0, notifications coalesce into `pendingNotifications` and flush
   *  once when the outermost batch ends. A plugin activation registers one
   *  source per enabled bundle; without this it would pay one live-session
   *  reload per source. */
  private batchDepth = 0
  private readonly pendingNotifications = new Set<string>()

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

  /** The globally active selection tokens, in registration order. This is the
   *  "follow the global set" universe a session inherits when it has no pinned
   *  subset; a registered-but-globally-disabled source is excluded, matching the
   *  old marketplace rule (a per-session enable cannot resurrect a globally
   *  disabled plugin). Core treats them as opaque. */
  selectionTokens(): string[] {
    const tokens: string[] = []
    for (const entry of this.entries.values()) {
      if (entry.source.selectionKey === undefined) continue
      if (!(this.globalActive.get(entry.source.id) ?? true)) continue
      if (!tokens.includes(entry.source.selectionKey)) tokens.push(entry.source.selectionKey)
    }
    return tokens
  }

  /** Forget a destroyed session's overrides. */
  clearSession(sessionId: string): void {
    this.sessionActive.delete(sessionId)
  }

  /** Catalog descriptors for the generic contribution-source UI. Without a
   *  session id this lists the globally active sources (what the new-session
   *  picker shows); with one it lists that session's effective sources. */
  async descriptors(sessionId?: string): Promise<ContributionSourceDescriptor[]> {
    const entries = sessionId === undefined
      ? [...this.entries.values()].filter((entry) => this.globalActive.get(entry.source.id) ?? true)
      : this.activeEntries(sessionId)
    const out: ContributionSourceDescriptor[] = []
    for (const { source } of entries) {
      if (source.hidden) continue
      let described: SourceDescriptor | null = null
      if (source.describe) {
        try {
          described = await source.describe()
        } catch (err) {
          log.warn(`contribution source ${source.id} describe failed:`, err)
        }
      }
      out.push({
        sourceId: source.id,
        trust: source.trust,
        priority: source.priority,
        ...(source.selectionKey !== undefined ? { selectionKey: source.selectionKey } : {}),
        name: described?.name ?? source.id,
        ...(described?.description !== undefined ? { description: described.description } : {}),
        ...(described?.mcpServers !== undefined ? { mcpServers: described.mcpServers } : {}),
        ...(described?.tags !== undefined ? { tags: described.tags } : {}),
      })
    }
    return out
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
    if (this.batchDepth > 0) {
      for (const id of sourceIds) this.pendingNotifications.add(id)
      return
    }
    this.emit(sourceIds)
  }

  /** Coalesce every notification raised inside `fn` into one flush at the end.
   *  Nested calls join the outermost batch; a throw still flushes the changes
   *  that landed before it (the registry state is already mutated). */
  batch<T>(fn: () => T): T {
    this.batchDepth++
    try {
      return fn()
    } finally {
      this.batchDepth--
      if (this.batchDepth === 0 && this.pendingNotifications.size > 0) {
        const ids = [...this.pendingNotifications]
        this.pendingNotifications.clear()
        this.emit(ids)
      }
    }
  }

  /** Async form of `batch`; activation registers its sources across `await`
   *  points, and the live-session fan-out must still happen once. */
  async batchAsync<T>(fn: () => Promise<T>): Promise<T> {
    this.batchDepth++
    try {
      return await fn()
    } finally {
      this.batchDepth--
      if (this.batchDepth === 0 && this.pendingNotifications.size > 0) {
        const ids = [...this.pendingNotifications]
        this.pendingNotifications.clear()
        this.emit(ids)
      }
    }
  }

  private emit(sourceIds: readonly string[]): void {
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

/** Process-wide registry. Host adapters and App Plugin service halves register
 *  into the same instance; tests pass their own. */
export const sessionContributionRegistry = new ContributionRegistry()
