import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  contributions: [] as Array<Record<string, unknown>>,
}))

vi.mock('../app-plugins/usePluginCommands', () => ({
  usePluginCommands: () => ({ execute: mocks.execute }),
}))
vi.mock('../app-plugins/usePluginRegistry', () => ({
  useAllContributions: () => mocks.contributions,
}))

import { useChatPluginSelectionMenu } from './useChatPluginSelectionMenu'

describe('useChatPluginSelectionMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.contributions = [
      {
        pluginId: 'p1',
        contextMenus: [
          {
            id: 'p1.translate',
            location: 'message.selectionContextMenu',
            commandId: 'translate',
            title: { en: 'Translate', zh: '翻译' },
            when: 'message.hasSelection && !session.working',
            order: 2,
          },
          {
            id: 'p1.hidden',
            location: 'message.selectionContextMenu',
            commandId: 'hidden',
            title: 'Hidden',
            when: '!message.hasSelection',
          },
          {
            id: 'p1.other',
            location: 'message.contextMenu',
            commandId: 'other',
            title: 'Other',
          },
        ],
      },
    ]
  })

  it('filters selection contributions by location and when, then runs the plugin command', () => {
    const { result } = renderHook(() => useChatPluginSelectionMenu({
      sessionId: 's1',
      sessionWorking: false,
    }))

    expect(result.current('   ')).toEqual([])
    const items = result.current('hello')
    expect(items.map((item) => item.label)).toEqual(['Translate'])
    items[0]!.onClick!()

    expect(mocks.execute).toHaveBeenCalledTimes(1)
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'p1',
      commandId: 'translate',
      context: expect.objectContaining({
        source: 'message-selection',
        sessionId: 's1',
        commandId: 'translate',
        selection: { text: 'hello', length: 5, truncated: false },
      }),
    }))
  })

  it('hides contributions whose when clause fails in the current session state', () => {
    const { result } = renderHook(() => useChatPluginSelectionMenu({
      sessionId: 's1',
      sessionWorking: true,
    }))
    expect(result.current('hello')).toEqual([])
  })
})
