import { describe, expect, it } from 'vitest'
import {
  GIT_PANEL_SURFACE_KEY,
  isPluginGitPanelEnabled,
  shouldUsePluginGitPanel,
} from './gitPanelPluginFlag'

describe('git panel surface flag', () => {
  it('only selects the plugin surface when the key is "plugin"', () => {
    expect(isPluginGitPanelEnabled({ getItem: () => 'plugin' })).toBe(true)
    expect(isPluginGitPanelEnabled({ getItem: () => 'core' })).toBe(false)
    expect(isPluginGitPanelEnabled({ getItem: () => null })).toBe(false)
    expect(GIT_PANEL_SURFACE_KEY).toBe('crw.gitPanelSurface')
  })

  it('falls back to the core surface when the plugin has not registered a panel', () => {
    expect(shouldUsePluginGitPanel(true, () => {})).toBe(true)
    expect(shouldUsePluginGitPanel(true, null)).toBe(false)
    expect(shouldUsePluginGitPanel(false, () => {})).toBe(false)
  })
})
