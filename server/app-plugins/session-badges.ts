// Host session-badge state registry (App Plugin `ctx.sessionBadges`).
//
// A plugin declares badges in its manifest (`contributes.sessionBadges`) and
// pushes runtime membership per session (`ctx.sessionBadges.set/clear`). The
// registry owns the current set, diffs it into snapshot/changed events, and
// clears a plugin's entries when its runtime deactivates. State is ephemeral
// UI view state — it is not persisted and not part of SessionInfo; a plugin
// re-declares its badges on activation.

import { createAsyncSubscription } from '../async-subscription.js'
import type { SessionBadgeRef } from '../../shared/app-plugins/session-badges.js'

export type SessionBadgeEvent =
  | { kind: 'snapshot'; badges: SessionBadgeRef[] }
  | { kind: 'changed'; badge: SessionBadgeRef; present: boolean }

export interface SessionBadgeBroadcaster {
  /** One subscription per WS connection. The initial snapshot rides the same
   *  queue as live changes so a fresh tab hydrates in order. */
  subscribeSessionBadges(): {
    iterable: AsyncIterable<SessionBadgeEvent>
    snapshot: SessionBadgeRef[]
    unsubscribe: () => void
  }
}

export class SessionBadgeRegistry implements SessionBadgeBroadcaster {
  /** pluginId → qualified badgeId → session ids. */
  private readonly badges = new Map<string, Map<string, Set<string>>>()
  private readonly subscribers = new Map<
    string,
    { push: (ev: SessionBadgeEvent) => void; end: () => void }
  >()

  set(pluginId: string, badgeId: string, sessionId: string): void {
    let byBadge = this.badges.get(pluginId)
    if (!byBadge) {
      byBadge = new Map()
      this.badges.set(pluginId, byBadge)
    }
    let sessions = byBadge.get(badgeId)
    if (!sessions) {
      sessions = new Set()
      byBadge.set(badgeId, sessions)
    }
    if (sessions.has(sessionId)) return
    sessions.add(sessionId)
    this.emit({ kind: 'changed', badge: { pluginId, badgeId, sessionId }, present: true })
  }

  clear(pluginId: string, badgeId: string, sessionId?: string): void {
    const byBadge = this.badges.get(pluginId)
    if (!byBadge) return
    const sessions = byBadge.get(badgeId)
    if (!sessions) return
    if (sessionId === undefined) {
      byBadge.delete(badgeId)
      if (byBadge.size === 0) this.badges.delete(pluginId)
      for (const sid of sessions) {
        this.emit({ kind: 'changed', badge: { pluginId, badgeId, sessionId: sid }, present: false })
      }
      return
    }
    if (!sessions.delete(sessionId)) return
    if (sessions.size === 0) byBadge.delete(badgeId)
    if (byBadge.size === 0) this.badges.delete(pluginId)
    this.emit({ kind: 'changed', badge: { pluginId, badgeId, sessionId }, present: false })
  }

  /** Drop every badge a plugin owns (activation teardown). Emits a removal
   *  delta per entry so live tabs clear immediately. */
  clearPlugin(pluginId: string): void {
    const byBadge = this.badges.get(pluginId)
    if (!byBadge) return
    this.badges.delete(pluginId)
    for (const [badgeId, sessions] of byBadge) {
      for (const sessionId of sessions) {
        this.emit({ kind: 'changed', badge: { pluginId, badgeId, sessionId }, present: false })
      }
    }
  }

  snapshot(): SessionBadgeRef[] {
    const out: SessionBadgeRef[] = []
    for (const [pluginId, byBadge] of this.badges) {
      for (const [badgeId, sessions] of byBadge) {
        for (const sessionId of sessions) out.push({ pluginId, badgeId, sessionId })
      }
    }
    return out
  }

  subscribeSessionBadges(): {
    iterable: AsyncIterable<SessionBadgeEvent>
    snapshot: SessionBadgeRef[]
    unsubscribe: () => void
  } {
    const id = Math.random().toString(36).slice(2)
    const sub = createAsyncSubscription<SessionBadgeEvent>(() => {
      this.subscribers.delete(id)
    })
    this.subscribers.set(id, { push: sub.push, end: sub.end })
    const snapshot = this.snapshot()
    sub.push({ kind: 'snapshot', badges: snapshot })
    return {
      iterable: sub.iterable,
      snapshot,
      unsubscribe: () => {
        sub.end()
        this.subscribers.delete(id)
      },
    }
  }

  /** End every WS subscriber and clear state (manager shutdown). */
  dispose(): void {
    for (const sub of this.subscribers.values()) sub.end()
    this.subscribers.clear()
    this.badges.clear()
  }

  private emit(ev: SessionBadgeEvent): void {
    for (const sub of this.subscribers.values()) sub.push(ev)
  }
}
