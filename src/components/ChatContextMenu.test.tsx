import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '../types'
import { ToastProvider } from './ToastProvider'
import { ChatContextMenu, type ChatContextMenuProps } from './ChatContextMenu'

afterEach(cleanup)

function setup(overrides: Partial<ChatContextMenuProps> = {}) {
  const scrollNav = {
    prev: vi.fn(),
    next: vi.fn(),
    prevTurn: vi.fn(),
    nextTurn: vi.fn(),
    to: vi.fn(),
    toBottom: vi.fn(),
  }
  const props: ChatContextMenuProps = {
    position: { x: 10, y: 20, selection: 'hello' },
    session: { id: 's1', title: 'Session' } as SessionInfo,
    fullMessages: [],
    rewindAnchors: { available: false, anchorIds: new Set() },
    isRewindableUserMessage: () => false,
    isRewindableWithSnapshot: () => false,
    openRewindConfirm: vi.fn(),
    buildPluginMenuItems: () => [],
    openSearch: vi.fn(),
    scrollNavRef: { current: scrollNav },
    onClose: vi.fn(),
    ...overrides,
  }
  const view = render(
    <ToastProvider>
      <ChatContextMenu {...props} />
    </ToastProvider>,
  )
  return { ...view, props, scrollNav }
}

describe('ChatContextMenu', () => {
  it('renders selection actions and routes search/scroll/plugin clicks', () => {
    const pluginClick = vi.fn()
    const { props, scrollNav } = setup({
      buildPluginMenuItems: () => [{ label: 'Translate', onClick: pluginClick }],
    })

    const labels = Array.from(document.querySelectorAll('.ctx-menu-label')).map((e) => e.textContent)
    expect(labels).toEqual(expect.arrayContaining([
      'Copy',
      'Translate',
      'Search messages',
      'Scroll to previous user message',
      'Export as Markdown',
    ]))

    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.ctx-menu-item')]
        .find((b) => b.textContent?.includes(label))!
    fireEvent.click(button('Search messages'))
    expect(props.openSearch).toHaveBeenCalledWith('hello')
    expect(props.onClose).toHaveBeenCalled()

    fireEvent.click(button('Scroll to previous user message'))
    expect(scrollNav.prev).toHaveBeenCalled()
    fireEvent.click(button('Translate'))
    expect(pluginClick).toHaveBeenCalled()
  })

  it('disables file rewind without a snapshot and confirms panel delete', () => {
    const onDelete = vi.fn()
    const onAskConfirm = vi.fn()
    const { props } = setup({
      onDelete,
      onAskConfirm,
      groupLabel: 'Group',
      onClosePanel: vi.fn(),
      onOpenSettingsPanel: vi.fn(),
      onCloseGroupPanels: vi.fn(),
    })

    const rewind = [...document.querySelectorAll<HTMLButtonElement>('.ctx-menu-item')]
      .find((b) => b.textContent?.includes('Rewind files'))!
    expect(rewind.disabled).toBe(true)

    const labels = Array.from(document.querySelectorAll('.ctx-menu-label')).map((e) => e.textContent)
    expect(labels).toEqual(expect.arrayContaining([
      'Settings',
      'Close all panels in "Group"',
      'Remove from "Group"',
      'Delete session',
      'Delete permanently',
    ]))

    const deleteButton = [...document.querySelectorAll<HTMLButtonElement>('.ctx-menu-item')]
      .find((b) => b.textContent?.includes('Delete session'))!
    fireEvent.click(deleteButton)
    expect(onAskConfirm).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
    const config = onAskConfirm.mock.calls[0]![0] as { onConfirm: () => void }
    config.onConfirm()
    expect(onDelete).toHaveBeenCalledWith('s1')
    expect(props.onClose).toHaveBeenCalled()
  })
})
