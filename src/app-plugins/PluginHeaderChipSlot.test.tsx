import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const { contributionsMock } = vi.hoisted(() => ({ contributionsMock: vi.fn() }))
vi.mock('./usePluginRegistry', () => ({ useAllContributions: contributionsMock }))

import { PluginHeaderChipSlot } from './PluginHeaderChipSlot'
import type { ResolvedPluginContributions } from '../../shared/app-plugins/contributions.js'

function withChip(panelId = 'git'): ResolvedPluginContributions {
  return {
    commands: [],
    mentionSources: [],
    contextMenus: [],
    actions: [],
    configuration: { properties: [] },
    statusIndicators: [],
    widgets: [],
    panels: [],
    headerChips: [{ id: 'demo.git', title: 'Git', panelId }],
    sessionBadges: [],
    transcriptImporters: [],
    memorySources: [],
    settingsPages: [],
    contributionSources: [],
    memoryStores: [],
    sessionSettings: [],
    toolServers: [],
    diagnostics: [],
  }
}

describe('PluginHeaderChipSlot', () => {
  beforeEach(() => contributionsMock.mockReset())

  it('opens the plugin panel with the local panel id', () => {
    contributionsMock.mockReturnValue([{ ...withChip(), pluginId: 'demo' }])
    const onOpen = vi.fn()
    render(<PluginHeaderChipSlot session={{ id: 's', provider: 'native', cwd: '/repo' } as never} onOpen={onOpen} />)
    screen.getByText('Git').click()
    expect(onOpen).toHaveBeenCalledWith('demo', 'git')
  })

  it('filters by panel id', () => {
    contributionsMock.mockReturnValue([{ ...withChip('other'), pluginId: 'demo' }])
    render(<PluginHeaderChipSlot panelId="git" onOpen={() => {}} />)
    expect(screen.queryByText('Git')).toBeNull()
  })
})
