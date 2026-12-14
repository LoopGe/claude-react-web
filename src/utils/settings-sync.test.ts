// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { notifySettingsChanged, subscribeSettingsChanged } from './settings-sync'

describe('settings-sync client bus', () => {
  it('delivers only the matching store and stops after unsubscribe', () => {
    const mcp = vi.fn()
    const snippets = vi.fn()
    const offMcp = subscribeSettingsChanged('mcp', mcp)
    const offSnippets = subscribeSettingsChanged('snippets', snippets)

    notifySettingsChanged('mcp')
    expect(mcp).toHaveBeenCalledTimes(1)
    expect(snippets).not.toHaveBeenCalled()

    offMcp()
    notifySettingsChanged('mcp')
    expect(mcp).toHaveBeenCalledTimes(1)

    notifySettingsChanged('snippets')
    expect(snippets).toHaveBeenCalledTimes(1)
    offSnippets()
  })
})