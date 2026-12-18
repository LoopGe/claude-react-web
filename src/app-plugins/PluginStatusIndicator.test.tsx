import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const { contributionsMock } = vi.hoisted(() => ({ contributionsMock: vi.fn() }))
vi.mock('./usePluginRegistry', () => ({ useAllContributions: contributionsMock }))

import { PluginStatusIndicator } from './PluginStatusIndicator'
import type { ResolvedPluginContributions } from '../../shared/app-plugins/contributions.js'

function withIndicator(order?: number, asset = 'working.gif'): ResolvedPluginContributions {
  return {
    commands: [],
    contextMenus: [],
    actions: [],
    configuration: { properties: [] },
    statusIndicators: [{ id: 'demo.working', asset, when: 'session.working == true', order }],
    widgets: [],
    mentionSources: [],
    panels: [],
    headerChips: [],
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

describe('PluginStatusIndicator', () => {
  beforeEach(() => contributionsMock.mockReset())

  it('keeps the default indicator when no plugin matches', () => {
    contributionsMock.mockReturnValue([{ ...withIndicator(), pluginId: 'demo' }])
    render(
      <PluginStatusIndicator sessionWorking={false}>
        <span>default working</span>
      </PluginStatusIndicator>,
    )
    expect(screen.getByText('default working')).toBeTruthy()
    expect(document.querySelector('.plugin-status-indicator')).toBeNull()
  })

  it('substitutes the plugin image while the session is working', () => {
    contributionsMock.mockReturnValue([{ ...withIndicator(), pluginId: 'demo' }])
    render(
      <PluginStatusIndicator sessionWorking>
        <span>default working</span>
      </PluginStatusIndicator>,
    )
    const img = document.querySelector('.plugin-status-indicator') as HTMLImageElement
    expect(img).not.toBeNull()
    expect(img.src).toContain('/api/app-plugins/demo/assets/working.gif')
    expect(screen.queryByText('default working')).toBeNull()
  })

  it('picks the lowest order, then plugin id, when several match', () => {
    contributionsMock.mockReturnValue([
      { ...withIndicator(2), pluginId: 'b' },
      { ...withIndicator(1, 'winner.gif'), pluginId: 'z' },
      { ...withIndicator(1, 'loser.gif'), pluginId: 'a' },
    ])
    render(<PluginStatusIndicator sessionWorking><span>default</span></PluginStatusIndicator>)
    expect((document.querySelector('.plugin-status-indicator') as HTMLImageElement).src).toContain('loser.gif')
  })
})
