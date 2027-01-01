// Builds the plugin-contributed items for Chat's message-selection context
// menu. Contributions are filtered by `message.selectionContextMenu` + `when`
// against the live selection, and clicks forward the captured selection/anchor
// to the plugin command runner.

import { useCallback } from 'react'
import type { LocalizedText } from '../../shared/app-plugins/localized-text'
import { useAllContributions } from '../app-plugins/usePluginRegistry'
import { usePluginCommands } from '../app-plugins/usePluginCommands'
import { buildWhenContext, filterContributions } from '../app-plugins/when'
import { useLocalizedText } from '../i18n/localizedText'
import type { ContextMenuItem } from './ContextMenu'
import { IconGlobe } from './icons/ToolIcons'

export interface UseChatPluginSelectionMenuOptions {
  sessionId: string
  sessionWorking: boolean
}

export function useChatPluginSelectionMenu({
  sessionId,
  sessionWorking,
}: UseChatPluginSelectionMenuOptions): (selection: string) => ContextMenuItem[] {
  const allContribs = useAllContributions()
  const text = useLocalizedText()
  const { execute: executePluginCommand } = usePluginCommands()

  /** Build plugin ContextMenuItems for the current selection. Returns []
   *  when there's no selection or no enabled plugin contributes a
   *  `message.selectionContextMenu` command whose `when` holds. */
  return useCallback((selection: string): ContextMenuItem[] => {
    if (!selection.trim()) return []
    const items: Array<{ id: string; title: LocalizedText; commandId: string; when?: string; order?: number; pluginId: string }> = []
    for (const c of allContribs) {
      for (const m of c.contextMenus) {
        if (m.location === 'message.selectionContextMenu') {
          items.push({ ...m, pluginId: c.pluginId })
        }
      }
    }
    const ctx = buildWhenContext({ sessionWorking, messageHasSelection: true, messageSelectionLength: selection.length })
    const filtered = filterContributions(items, ctx)
    return filtered.map((m) => ({
      label: text(m.title) ?? m.id,
      icon: <IconGlobe size={14} />,
      onClick: () => {
        // Capture the selection's screen rect at click time so the popover
        // anchors to where the user selected, not where they clicked the
        // menu item.
        const sel = window.getSelection()
        const rect = sel && sel.rangeCount > 0
          ? sel.getRangeAt(0).getBoundingClientRect()
          : new DOMRect(window.innerWidth / 2, window.innerHeight / 2, 0, 0)
        void executePluginCommand({
          pluginId: m.pluginId,
          commandId: m.commandId,
          context: {
            source: 'message-selection',
            invocationId: '',
            commandId: m.commandId,
            invokedAt: Date.now(),
            sessionId,
            messageId: '',
            message: { role: 'assistant', contentBlockType: 'text' },
            selection: { text: selection, length: selection.length, truncated: false },
          } as never,
          anchor: { messageId: '', element: null, rect },
        })
      },
    }))
  }, [allContribs, executePluginCommand, sessionId, sessionWorking, text])
}
