// PluginContributionSlot — renders the action contributions a plugin declared
// for a given UI slot (chat.header / chat.composer / sidebar.footer), filtered
// by the current `when` context. Clicking an action fires its command.
//
// Reusable: drop <PluginContributionSlot location="chat.header" session={...} />
// wherever a slot lives. Contributions with a malformed `when` are hidden
// (whenHolds returns false), and the slot renders nothing when no plugin
// contributes — so unused slots are zero-cost.

import { memo, useEffect, useMemo, useState } from 'react'
import { useLocalizedText } from '../i18n/localizedText'
import { useAllContributions } from './usePluginRegistry'
import { usePluginCommands } from './usePluginCommands'
import { buildWhenContext, filterContributions } from './when'
import type { PluginActionContribution } from '../../shared/app-plugins/contributions.js'
import type { SessionInfo } from '../types'

interface SlotProps {
  location: 'chat.header' | 'chat.composer' | 'sidebar.footer'
  /** The active session (for session-scoped when keys + command context).
   *  Omit for global slots. */
  session?: SessionInfo
  /** Current theme, for the `theme` when key. */
  theme?: 'dark' | 'light'
  /** Optional wrapper around the buttons. Omit when the slot sits in an
   *  existing flex/inline toolbar (header chips); pass one where the host
   *  needs a block row with its own padding (sidebar footer). No wrapper is
   *  rendered when no action contributes. */
  className?: string
}

export const PluginContributionSlot = memo(function PluginContributionSlot({ location, session, theme, className }: SlotProps) {
  const all = useAllContributions()
  const { execute } = usePluginCommands()
  // One command at a time per slot. The server call can take seconds (LLM
  // commands); a second click on the same (or another) footer button would
  // otherwise double-invoke with no visible feedback.
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const actions = useMemo(() => {
    const items: Array<PluginActionContribution & { pluginId: string }> = []
    for (const c of all) {
      for (const a of c.actions) {
        if (a.location === location) items.push({ ...a, pluginId: c.pluginId })
      }
    }
    const ctx = buildWhenContext({
      theme,
      sessionActive: !!session,
      sessionProvider: session?.provider,
    })
    return filterContributions(items, ctx)
  }, [all, location, session, theme])

  // A plugin can disappear on a registry refresh mid-command; don't leave the
  // slot disabled forever because its button no longer exists.
  useEffect(() => {
    if (busyKey && !actions.some((a) => `${a.pluginId}:${a.id}` === busyKey)) setBusyKey(null)
  }, [actions, busyKey])

  const text = useLocalizedText()
  if (actions.length === 0) return null

  const onAction = async (a: PluginActionContribution & { pluginId: string }) => {
    const key = `${a.pluginId}:${a.id}`
    if (busyKey) return
    setBusyKey(key)
    const now = Date.now()
    try {
      await execute({
        pluginId: a.pluginId,
        commandId: a.commandId,
        context: session
          ? {
              source: 'session',
              commandId: a.commandId,
              invokedAt: now,
              sessionId: session.id,
              session: { provider: session.provider ?? 'native', cwd: session.cwd ?? '', model: session.model },
            }
          : {
              source: 'global',
              commandId: a.commandId,
              invokedAt: now,
            },
      })
    } finally {
      setBusyKey(null)
    }
  }

  const buttons = actions.map((a) => {
    const key = `${a.pluginId}:${a.id}`
    return (
      <button
        key={key}
        type="button"
        className="btn plugin-slot-action"
        title={text(a.title)}
        aria-busy={busyKey === key}
        disabled={busyKey !== null}
        onClick={() => void onAction(a)}
      >
        {text(a.title)}
      </button>
    )
  })

  return className ? <div className={className}>{buttons}</div> : <>{buttons}</>
})
