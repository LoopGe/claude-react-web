import { act, render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopUpdateButton } from './DesktopUpdateButton'
import type { DesktopUpdateState } from '../../shared/desktop-bridge'

type StateHandler = (state: DesktopUpdateState) => void

/** Install a fake desktop bridge; returns its spies and a state pusher. */
function installBridge(initial: DesktopUpdateState, options?: { deferred?: boolean }) {
  const handlers: StateHandler[] = []
  let resolveSeed!: (state: DesktopUpdateState) => void
  const seed = options?.deferred
    ? new Promise<DesktopUpdateState>((resolve) => { resolveSeed = resolve })
    : Promise.resolve(initial)
  const bridge = {
    updateState: vi.fn(() => seed),
    onUpdateState: vi.fn((handler: StateHandler) => {
      handlers.push(handler)
      return () => handlers.splice(handlers.indexOf(handler), 1)
    }),
    updateAction: vi.fn(),
  }
  ;(window as { __CRW_DESKTOP__?: unknown }).__CRW_DESKTOP__ = bridge
  return {
    bridge,
    push: (s: DesktopUpdateState) => handlers.forEach((h) => h(s)),
    resolveSeed: (s: DesktopUpdateState) => resolveSeed(s),
  }
}

afterEach(() => {
  delete (window as { __CRW_DESKTOP__?: unknown }).__CRW_DESKTOP__
})

describe('DesktopUpdateButton', () => {
  it('renders nothing without the desktop bridge (web host)', () => {
    const { container } = render(<DesktopUpdateButton />)
    expect(container.childElementCount).toBe(0)
  })

  it('renders nothing while idle', async () => {
    installBridge({ kind: 'idle' })
    const { container } = render(<DesktopUpdateButton />)
    await act(async () => {})
    expect(container.childElementCount).toBe(0)
  })

  it('available: shows the update label; a click reports the action', async () => {
    const { bridge } = installBridge({ kind: 'available', version: '9.9.9' })
    render(<DesktopUpdateButton />)
    const button = await screen.findByRole('button', { name: /9\.9\.9/ })
    expect(button.textContent).toContain('Update')
    fireEvent.click(button)
    expect(bridge.updateAction).toHaveBeenCalledTimes(1)
  })

  it('downloading: shows the percent and is inert', async () => {
    const { bridge, push } = installBridge({ kind: 'available', version: '9.9.9' })
    render(<DesktopUpdateButton />)
    await screen.findByRole('button', { name: /9\.9\.9/ })
    act(() => push({ kind: 'downloading', version: '9.9.9', percent: 42 }))
    const button = screen.getByRole('button', { name: /9\.9\.9/ })
    expect(button.textContent).toContain('42%')
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(bridge.updateAction).not.toHaveBeenCalled()
  })

  it('ready: shows the install label; a click re-reports the action', async () => {
    const { bridge } = installBridge({ kind: 'ready', version: '9.9.9' })
    render(<DesktopUpdateButton />)
    const button = await screen.findByRole('button', { name: /9\.9\.9/ })
    expect(button.textContent).toContain('Install')
    fireEvent.click(button)
    expect(bridge.updateAction).toHaveBeenCalledTimes(1)
  })

  it('a pushed state beats a slower seed response', async () => {
    const { push, resolveSeed } = installBridge({ kind: 'idle' }, { deferred: true })
    render(<DesktopUpdateButton />)
    act(() => push({ kind: 'downloading', version: '9.9.9', percent: 30 }))
    expect(screen.getByRole('button', { name: /9\.9\.9/ }).textContent).toContain('30%')
    // The stale seed (idle) resolves late and must not overwrite the push.
    await act(async () => { resolveSeed({ kind: 'idle' }) })
    expect(screen.getByRole('button', { name: /9\.9\.9/ }).textContent).toContain('30%')
  })
})
