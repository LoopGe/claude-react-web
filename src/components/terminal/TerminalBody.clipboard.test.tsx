// TerminalBody clipboard wiring: the custom key handler handed to xterm must
// stop xterm from sending ^C/^V for clipboard shortcuts, copy the selection
// through writeClipboard, and leave plain Ctrl+C (no selection) as SIGINT.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import type { TerminalChannel } from '../../hooks/useTerminalChannel'
import { clearResizeObserverStub, stubResizeObserver } from '../../test/resize-observer-stub'
import type { TerminalClipboardKeyEvent } from './terminal-clipboard'

const xterm = vi.hoisted(() => {
  const instances: MockTerminal[] = []
  class MockTerminal {
    static instances = instances
    options: Record<string, unknown>
    keyHandler: ((e: TerminalClipboardKeyEvent) => boolean) | null = null
    hasSel = true
    selection = 'selected text'
    focusCount = 0
    pasted: string[] = []
    selectAllCount = 0
    constructor(opts: Record<string, unknown> = {}) {
      this.options = opts
      instances.push(this)
    }
    loadAddon(_addon: unknown) {}
    open(_el: HTMLElement) {}
    write(_data: string) {}
    reset() {}
    focus() {
      this.focusCount += 1
    }
    resize(_cols: number, _rows: number) {}
    dispose() {}
    paste(text: string) {
      this.pasted.push(text)
    }
    selectAll() {
      this.selectAllCount += 1
    }
    onData(_cb: (d: string) => void) {
      return { dispose() {} }
    }
    onResize(_cb: (s: { cols: number; rows: number }) => void) {
      return { dispose() {} }
    }
    attachCustomKeyEventHandler(cb: (e: TerminalClipboardKeyEvent) => boolean) {
      this.keyHandler = cb
    }
    hasSelection() {
      return this.hasSel
    }
    getSelection() {
      return this.selection
    }
  }
  class MockFitAddon {
    activate(_term: MockTerminal) {}
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 }
    }
    dispose() {}
  }
  return { instances, MockTerminal, MockFitAddon }
})

const writeClipboard = vi.hoisted(() => vi.fn(async (_text: string) => true))
const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  show: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock('@xterm/xterm', () => ({ Terminal: xterm.MockTerminal }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: xterm.MockFitAddon }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../../hooks/useCopy', () => ({ writeClipboard }))
vi.mock('../../hooks/useToast', () => ({ useToast: () => toast }))

import { TerminalBody } from './TerminalBody'

const channel = {
  state: { status: 'running', shell: 'cmd.exe', cwd: 'C:\\repo', cols: 80, rows: 24 },
  subscribeAnchor: () => () => {},
  subscribeOutput: () => () => {},
  input: vi.fn(),
  resize: vi.fn(),
} as unknown as TerminalChannel

const key = (over: Partial<TerminalClipboardKeyEvent> & { key: string }): TerminalClipboardKeyEvent => ({
  type: 'keydown',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
})

beforeEach(() => {
  xterm.instances.length = 0
  writeClipboard.mockClear()
  toast.error.mockClear()
  stubResizeObserver()
})
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
afterEach(() => {
  clearResizeObserverStub()
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

/** Right-click inside the xterm child element and return the event + a spy on
 *  the child's own (bubble) listener — the app's capture handler must stop the
 *  event before xterm's element-level contextmenu handler can run. */
function openContextMenu(view: ReturnType<typeof render>, x = 40, y = 50) {
  const body = view.container.querySelector('.terminal-body') as HTMLElement
  const xtermEl = document.createElement('div')
  xtermEl.className = 'xterm'
  body.appendChild(xtermEl)
  const xtermListener = vi.fn()
  xtermEl.addEventListener('contextmenu', xtermListener)
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  })
  act(() => {
    xtermEl.dispatchEvent(event)
  })
  return { event, xtermListener }
}

function menuButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.ctx-menu-item')).find(
    (button) => button.querySelector('.ctx-menu-label')?.textContent === label,
  )
}

describe('TerminalBody clipboard shortcuts', () => {
  it('Ctrl+C with a selection copies through writeClipboard and does not reach the PTY', async () => {
    render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    expect(term.keyHandler).toBeTruthy()

    expect(term.keyHandler!(key({ key: 'c', ctrlKey: true }))).toBe(false)
    expect(writeClipboard).toHaveBeenCalledWith('selected text')
  })

  it('Ctrl+C without a selection stays SIGINT', async () => {
    render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    term.hasSel = false

    expect(term.keyHandler!(key({ key: 'c', ctrlKey: true }))).toBe(true)
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('toasts when the keyboard copy write is blocked', async () => {
    writeClipboard.mockResolvedValueOnce(false)
    render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]

    expect(term.keyHandler!(key({ key: 'c', ctrlKey: true }))).toBe(false)
    await act(async () => {})
    expect(toast.error).toHaveBeenCalledWith('Copy failed — the browser blocked clipboard access.')
  })

  it('Ctrl+Shift+C with no selection is swallowed without overwriting the clipboard', async () => {
    render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    term.hasSel = false

    expect(term.keyHandler!(key({ key: 'c', ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('Ctrl+V hands the key to the browser paste path', async () => {
    render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]

    expect(term.keyHandler!(key({ key: 'v', ctrlKey: true }))).toBe(false)
    expect(term.keyHandler!(key({ key: 'v', ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(writeClipboard).not.toHaveBeenCalled()
  })
})

describe('TerminalBody right-click menu', () => {
  it('opens the app menu and preempts xterm/native contextmenu handling', async () => {
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})

    const { event, xtermListener } = openContextMenu(view)
    expect(event.defaultPrevented).toBe(true)
    expect(xtermListener).not.toHaveBeenCalled()
    expect(menuButton('Copy')).toBeTruthy()
    expect(menuButton('Paste')).toBeTruthy()
    expect(menuButton('Select all')).toBeTruthy()
    view.unmount()
  })

  it('disables Copy without a selection; with one it copies the snapshot and refocuses the terminal', async () => {
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]

    term.hasSel = false
    openContextMenu(view)
    expect(menuButton('Copy')!.disabled).toBe(true)
    fireEvent.click(menuButton('Copy')!)
    expect(writeClipboard).not.toHaveBeenCalled()
    view.unmount()

    xterm.instances.length = 0
    const view2 = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term2 = xterm.instances[0]
    term2.hasSel = true
    term2.selection = 'copied text'
    const focusBefore = term2.focusCount
    openContextMenu(view2)
    fireEvent.click(menuButton('Copy')!)
    await act(async () => {})
    expect(writeClipboard).toHaveBeenCalledWith('copied text')
    expect(term2.focusCount).toBeGreaterThan(focusBefore)
    view2.unmount()
  })

  it('toasts when the clipboard write is blocked', async () => {
    writeClipboard.mockResolvedValueOnce(false)
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    openContextMenu(view)
    fireEvent.click(menuButton('Copy')!)
    await act(async () => {})
    expect(toast.error).toHaveBeenCalledWith('Copy failed — the browser blocked clipboard access.')
    view.unmount()
  })

  it('pastes the clipboard through xterm.paste (bracketed-paste path) and refocuses', async () => {
    const readText = vi.fn(async () => 'ls -la')
    Object.defineProperty(navigator, 'clipboard', { value: { readText }, configurable: true })
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    const focusBefore = term.focusCount

    openContextMenu(view)
    fireEvent.click(menuButton('Paste')!)
    await act(async () => {})
    expect(readText).toHaveBeenCalled()
    expect(term.pasted).toEqual(['ls -la'])
    expect(term.focusCount).toBeGreaterThan(focusBefore)
    view.unmount()
  })

  it('toasts a blocked clipboard read, pastes nothing, and still refocuses', async () => {
    const readText = vi.fn(async () => {
      throw new Error('blocked')
    })
    Object.defineProperty(navigator, 'clipboard', { value: { readText }, configurable: true })
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    const focusBefore = term.focusCount

    openContextMenu(view)
    fireEvent.click(menuButton('Paste')!)
    await act(async () => {})
    expect(term.pasted).toEqual([])
    expect(toast.error).toHaveBeenCalledWith('Paste failed — use Ctrl+V instead.')
    expect(term.focusCount).toBeGreaterThan(focusBefore)
    view.unmount()
  })

  it('refocuses the terminal when the clipboard is empty', async () => {
    const readText = vi.fn(async () => '')
    Object.defineProperty(navigator, 'clipboard', { value: { readText }, configurable: true })
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    const focusBefore = term.focusCount

    openContextMenu(view)
    fireEvent.click(menuButton('Paste')!)
    await act(async () => {})
    expect(term.pasted).toEqual([])
    expect(toast.error).not.toHaveBeenCalled()
    expect(term.focusCount).toBeGreaterThan(focusBefore)
    view.unmount()
  })

  it('disables Paste when no shell is running', async () => {
    const exited = {
      ...channel,
      state: { status: 'exited', shell: 'cmd.exe', cwd: 'C:\\repo', cols: 80, rows: 24, exitCode: 0 },
    } as unknown as TerminalChannel
    const view = render(<TerminalBody channel={exited} visible />)
    await act(async () => {})

    openContextMenu(view)
    expect(menuButton('Paste')!.disabled).toBe(true)
    expect(menuButton('Copy')).toBeTruthy()
    view.unmount()
  })

  it('selects the whole buffer and refocuses the terminal', async () => {
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const term = xterm.instances[0]
    const focusBefore = term.focusCount

    openContextMenu(view)
    fireEvent.click(menuButton('Select all')!)
    expect(term.selectAllCount).toBe(1)
    expect(term.focusCount).toBeGreaterThan(focusBefore)
    view.unmount()
  })

  it('closes an open menu when the terminal is hidden', async () => {
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    openContextMenu(view)
    expect(document.querySelector('.ctx-menu')).toBeTruthy()

    view.rerender(<TerminalBody channel={channel} visible={false} />)
    expect(document.querySelector('.ctx-menu')).toBeNull()
    view.unmount()
  })

  it('preempts xterm right-button mousedown (Firefox right-click path) but leaves left-button selection alone', async () => {
    const view = render(<TerminalBody channel={channel} visible />)
    await act(async () => {})
    const body = view.container.querySelector('.terminal-body') as HTMLElement
    const xtermEl = document.createElement('div')
    body.appendChild(xtermEl)
    const right = vi.fn()
    const left = vi.fn()
    xtermEl.addEventListener('mousedown', (event) => {
      if (event.button === 2) right()
      else left()
    })

    act(() => {
      xtermEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 }))
      xtermEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    })
    expect(right).not.toHaveBeenCalled()
    expect(left).toHaveBeenCalledTimes(1)
    view.unmount()
  })
})
