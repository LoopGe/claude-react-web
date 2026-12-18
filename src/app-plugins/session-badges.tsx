// Client store for plugin-pushed sidebar session badges.
//
// The host's SessionBadgeRegistry broadcasts (pluginId, badgeId, sessionId)
// membership over the WS frames below. Badge presentation (title/icon/order)
// comes from the owning plugin's resolved `contributions.sessionBadges` in
// the plugin registry. `useSessionBadges(sessionId)` merges the two and is
// backed by a per-session external store, so one membership change only
// re-renders the affected session card.

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import { resolveLocalizedText } from '../../shared/app-plugins/localized-text.js'
import type { SessionBadgeRef } from '../../shared/app-plugins/session-badges.js'
import { useWsHub } from '../hooks/useWsHub'
import { useLocale } from '../i18n/useT'
import type { WsServerFrame } from '../ws-types'
import { usePluginRegistry } from './usePluginRegistry'

export interface SessionBadgeView {
  pluginId: string
  badgeId: string
  /** Resolved localized label (aria-label + hover tooltip). */
  title: string
  icon?: string
  order: number
}

const EMPTY_IDS: readonly string[] = Object.freeze([])

interface SessionBadgeStore {
  subscribe(listener: () => void): () => void
  getIds(sessionId: string): readonly string[]
}

interface SessionBadgeController {
  store: SessionBadgeStore
  replaceAll(badges: ReadonlyArray<SessionBadgeRef>): void
  applyChanged(badgeId: string, sessionId: string, present: boolean): void
}

function createSessionBadgeController(): SessionBadgeController {
  let bySession = new Map<string, readonly string[]>()
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const store: SessionBadgeStore = {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getIds(sessionId) {
      return bySession.get(sessionId) ?? EMPTY_IDS
    },
  }
  return {
    store,
    replaceAll(badges) {
      const grouped = new Map<string, Set<string>>()
      for (const badge of badges) {
        let ids = grouped.get(badge.sessionId)
        if (!ids) {
          ids = new Set()
          grouped.set(badge.sessionId, ids)
        }
        ids.add(badge.badgeId)
      }
      const next = new Map<string, readonly string[]>()
      for (const [sessionId, ids] of grouped) next.set(sessionId, [...ids])
      bySession = next
      notify()
    },
    applyChanged(badgeId, sessionId, present) {
      const current = bySession.get(sessionId) ?? EMPTY_IDS
      const has = current.includes(badgeId)
      if (present === has) return
      const next = present ? [...current, badgeId] : current.filter((id) => id !== badgeId)
      const updated = new Map(bySession)
      if (next.length === 0) updated.delete(sessionId)
      else updated.set(sessionId, next)
      bySession = updated
      notify()
    },
  }
}

const EMPTY_STORE: SessionBadgeStore = {
  subscribe: () => () => {},
  getIds: () => EMPTY_IDS,
}

export const SessionBadgesContext = createContext<SessionBadgeStore | null>(null)

export function SessionBadgesProvider({ children }: { children: ReactNode }) {
  const hub = useWsHub()
  const [controller] = useState(createSessionBadgeController)
  useEffect(() => {
    return hub.addListener((frame: WsServerFrame) => {
      if (frame.kind === 'session-badges-snapshot') {
        controller.replaceAll(frame.badges)
      } else if (frame.kind === 'session-badge-changed') {
        controller.applyChanged(frame.badge.badgeId, frame.badge.sessionId, frame.present)
      }
    })
  }, [hub, controller])
  return (
    <SessionBadgesContext.Provider value={controller.store}>
      {children}
    </SessionBadgesContext.Provider>
  )
}

interface ResolvedBadgeDef {
  pluginId: string
  badgeId: string
  title: LocalizedText
  icon?: string
  order: number
}

/** The plugin badges currently marked for one session, resolved against the
 *  plugin registry's contribution metadata (unknown ids are hidden). */
export function useSessionBadges(sessionId: string): readonly SessionBadgeView[] {
  const store = useContext(SessionBadgesContext) ?? EMPTY_STORE
  const ids = useSyncExternalStore(
    store.subscribe,
    () => store.getIds(sessionId),
    () => EMPTY_IDS,
  )
  const { plugins } = usePluginRegistry()
  const locale = useLocale()

  const definitions = useMemo(() => {
    const map = new Map<string, ResolvedBadgeDef>()
    for (const plugin of plugins) {
      if (!plugin.enabled || !plugin.compatible) continue
      for (const badge of plugin.contributions.sessionBadges) {
        map.set(badge.id, {
          pluginId: plugin.id,
          badgeId: badge.id,
          title: badge.title,
          ...(badge.icon !== undefined ? { icon: badge.icon } : {}),
          order: badge.order ?? 1000,
        })
      }
    }
    return map
  }, [plugins])

  return useMemo(() => {
    const out: SessionBadgeView[] = []
    for (const id of ids) {
      const def = definitions.get(id)
      if (!def) continue
      out.push({
        pluginId: def.pluginId,
        badgeId: def.badgeId,
        title: resolveLocalizedText(def.title, locale) ?? def.badgeId,
        ...(def.icon !== undefined ? { icon: def.icon } : {}),
        order: def.order,
      })
    }
    out.sort((a, b) => a.order - b.order || a.badgeId.localeCompare(b.badgeId))
    return out
  }, [ids, definitions, locale])
}
