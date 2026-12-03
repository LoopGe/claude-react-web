// Generic header-chip slot for runtime-v2 plugins. Each chip opens a panel
// contributed by the SAME plugin (`panelId` is the local id from the manifest,
// while the resolved panel's registry id is qualified).
//
// The host owns placement and styling; the plugin owns only title/icon/when.

import { memo, useMemo } from 'react'
import { useLocalizedText } from '../i18n/localizedText'
import { useAllContributions } from './usePluginRegistry'
import { buildWhenContext, filterContributions } from './when'
import type { PluginHeaderChipContribution } from '../../shared/app-plugins/contributions.js'
import type { SessionInfo } from '../types'
import { IconGitBranch } from '../components/icons/ToolIcons'

interface Props {
  session?: SessionInfo
  theme?: 'dark' | 'light'
  /** Only render chips whose panel id matches (e.g. `git`). Omit for all. */
  panelId?: string
  onOpen: (pluginId: string, panelId: string) => void
}

export const PluginHeaderChipSlot = memo(function PluginHeaderChipSlot({ session, theme, panelId, onOpen }: Props) {
  const all = useAllContributions()
  const chips = useMemo(() => {
    const items: Array<PluginHeaderChipContribution & { pluginId: string }> = []
    for (const c of all) {
      for (const chip of c.headerChips) {
        if (panelId && chip.panelId !== panelId) continue
        items.push({ ...chip, pluginId: c.pluginId })
      }
    }
    return filterContributions(
      items,
      buildWhenContext({
        theme,
        sessionActive: !!session,
        sessionProvider: session?.provider,
      }),
    )
  }, [all, panelId, session, theme])

  const text = useLocalizedText()
  if (chips.length === 0) return null
  return (
    <>
      {chips.map((chip) => (
        <button
          key={`${chip.pluginId}:${chip.id}`}
          type="button"
          className="chat-panel-git-badge plugin-header-chip"
          title={text(chip.title)}
          onClick={(e) => {
            e.stopPropagation()
            onOpen(chip.pluginId, chip.panelId)
          }}
        >
          {chip.panelId === 'git' ? (
            <IconGitBranch size={12} className="chat-panel-git-badge-icon" aria-hidden />
          ) : null}
          <span className="chat-panel-git-badge-value">{text(chip.title)}</span>
        </button>
      ))}
    </>
  )
})
