// Verifies the bell menu owns both notification switches: the bell opens an
// anchored popover with desktop-notifications and notification-sound rows,
// each switch reports the current state and forwards the right callback.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { NotificationMenu } from './NotificationMenu'
import type { UseNotifications } from '../hooks/useNotifications'

// happy-dom reports a 0×0 rect for every element, which makes the anchored
// popover treat the trigger as hidden (see useAnchorPosition). Give the bell
// a real box so the dialog is measurable and visible to role queries.
const BELL_RECT = {
  x: 600,
  y: 8,
  left: 600,
  top: 8,
  right: 630,
  bottom: 38,
  width: 30,
  height: 30,
  toJSON: () => ({}),
} as DOMRect

function makeNotifications(overrides: Partial<UseNotifications> = {}): UseNotifications {
  return {
    enabled: false,
    permission: 'granted',
    toggle: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockReturnValue(false),
    notifyWithActions: vi.fn().mockReturnValue(false),
    closeByTag: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

async function openMenu() {
  const bell = screen.getByRole('button', { name: 'Notification settings' })
  fireEvent.click(bell)
  return { bell, dialog: await screen.findByRole('dialog', { name: 'Notification settings' }) }
}

describe('NotificationMenu', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(BELL_RECT)
  })
  afterEach(() => {
    // RTL cleanup is registered globally in src/test-setup.ts.
    vi.restoreAllMocks()
  })

  it('opens the settings popover with both switches reflecting current state', async () => {
    render(
      <NotificationMenu
        notifications={makeNotifications({ enabled: true })}
        soundEnabled={true}
        onToggleSound={() => {}}
      />,
    )
    await openMenu()
    expect(screen.getByRole('switch', { name: 'Desktop notifications' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('switch', { name: 'Notification sound' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Notification settings' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('forwards the desktop-notification switch to notifications.toggle(next)', async () => {
    const notifications = makeNotifications({ enabled: false })
    render(<NotificationMenu notifications={notifications} soundEnabled={false} onToggleSound={() => {}} />)
    await openMenu()
    fireEvent.click(screen.getByRole('switch', { name: 'Desktop notifications' }))
    expect(notifications.toggle).toHaveBeenCalledWith(true)
  })

  it('forwards the sound switch to onToggleSound and keeps the menu open', async () => {
    const onToggleSound = vi.fn()
    const notifications = makeNotifications()
    render(<NotificationMenu notifications={notifications} soundEnabled={true} onToggleSound={onToggleSound} />)
    await openMenu()
    fireEvent.click(screen.getByRole('switch', { name: 'Notification sound' }))
    expect(onToggleSound).toHaveBeenCalledTimes(1)
    expect(notifications.toggle).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Notification settings' })).toBeTruthy()
  })

  it('disables only the desktop switch when Notification API is unsupported', async () => {
    render(
      <NotificationMenu
        notifications={makeNotifications({ permission: 'unsupported' })}
        soundEnabled={true}
        onToggleSound={() => {}}
      />,
    )
    await openMenu()
    expect(
      screen.getByRole('switch', { name: 'Desktop notifications' }).hasAttribute('disabled'),
    ).toBe(true)
    expect(
      screen.getByRole('switch', { name: 'Notification sound' }).hasAttribute('disabled'),
    ).toBe(false)
  })

  it('closes on a second bell click (full mousedown → mouseup → click)', async () => {
    render(<NotificationMenu notifications={makeNotifications()} soundEnabled={true} onToggleSound={() => {}} />)
    const { bell } = await openMenu()
    fireEvent.mouseDown(bell)
    fireEvent.mouseUp(bell)
    fireEvent.click(bell)
    expect(screen.queryByRole('dialog', { name: 'Notification settings' })).toBeNull()
    expect(bell.getAttribute('aria-expanded')).toBe('false')
  })

  it('closes on a press elsewhere', async () => {
    render(<NotificationMenu notifications={makeNotifications()} soundEnabled={true} onToggleSound={() => {}} />)
    await openMenu()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('dialog', { name: 'Notification settings' })).toBeNull()
  })
})
