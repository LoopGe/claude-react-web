// Side-panel page metadata: the label and icon each page shows on its tab
// chip and in the `+` menu, and how the `+` menu groups them. One table so
// the strip and the menu cannot drift.

import type { ReactNode } from 'react'
import type { SidePanelPage } from '../../shared/resource-address'
import type { ChatKey } from '../../shared/i18n/dictionaries/en/chat'
import {
  IconFolder,
  IconGauge,
  IconGitBranch,
  IconLayers,
  IconListTodo,
  IconMessageCircle,
  IconSearch,
  IconSettings,
  IconTerminal,
  IconUsers,
} from '../components/icons/ToolIcons'

export const PAGE_LABELS: Record<SidePanelPage, ChatKey> = {
  overview: 'sidePanel.page.overview',
  context: 'sidePanel.page.context',
  git: 'sidePanel.page.git',
  files: 'sidePanel.page.files',
  'side-chat': 'sidePanel.page.sideChat',
  tasks: 'sidePanel.page.tasks',
  team: 'sidePanel.page.team',
  search: 'sidePanel.page.search',
  settings: 'sidePanel.page.settings',
  terminal: 'sidePanel.page.terminal',
}

export function pageIcon(page: SidePanelPage, size = 14): ReactNode {
  switch (page) {
    case 'overview':
      return <IconLayers size={size} />
    case 'context':
      return <IconGauge size={size} />
    case 'git':
      return <IconGitBranch size={size} />
    case 'files':
      return <IconFolder size={size} />
    case 'side-chat':
      return <IconMessageCircle size={size} />
    case 'tasks':
      return <IconListTodo size={size} />
    case 'team':
      return <IconUsers size={size} />
    case 'search':
      return <IconSearch size={size} />
    case 'settings':
      return <IconSettings size={size} />
    case 'terminal':
      return <IconTerminal size={size} />
  }
}

/** Reopen the most recently closed side-panel tab. Browsers keep
 *  Ctrl+Shift+T for themselves. */
export const REOPEN_TAB_COMBO = 'mod+alt+t'

/** Pages that are always present and always pinned (no close, no unpin). */
export const FIXED_PAGES: ReadonlySet<SidePanelPage> = new Set<SidePanelPage>(['overview'])

/** The `+` menu's page groups, in order (separators between groups). */
export const ADD_MENU_GROUPS: ReadonlyArray<readonly SidePanelPage[]> = [
  ['overview', 'context', 'git', 'files', 'tasks', 'team'],
  ['search', 'side-chat', 'terminal'],
  ['settings'],
]
