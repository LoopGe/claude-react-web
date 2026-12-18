// DesktopBrowserGuests: lease lifecycle, attachment validation and the fixed
// isolation policy. Electron is mocked — the class only touches a narrow API
// surface, so the mocks are structural fakes with recorded handlers.
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeSession {
  name: string
  setPermissionRequestHandler: (handler: (...args: unknown[]) => void) => void
  setPermissionCheckHandler: (handler: (...args: unknown[]) => unknown) => void
  setDevicePermissionHandler: (handler: (...args: unknown[]) => unknown) => void
  setDisplayMediaRequestHandler: (handler: (...args: unknown[]) => void) => void
  permissionRequestHandler?: (...args: unknown[]) => void
  permissionCheckHandler?: (...args: unknown[]) => unknown
  devicePermissionHandler?: (...args: unknown[]) => unknown
  displayMediaHandler?: (...args: unknown[]) => void
  on: (event: string, listener: (...args: unknown[]) => void) => void
  webRequest: { onBeforeRequest: (listener: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void) => void }
  downloadListener?: (event: { preventDefault: () => void }) => void
  beforeRequest?: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void
}

const sessions = new Map<string, FakeSession>()

function makeSession(name: string): FakeSession {
  const fake: FakeSession = {
    name,
    setPermissionRequestHandler: (handler) => {
      fake.permissionRequestHandler = handler
    },
    setPermissionCheckHandler: (handler) => {
      fake.permissionCheckHandler = handler
    },
    setDevicePermissionHandler: (handler) => {
      fake.devicePermissionHandler = handler
    },
    setDisplayMediaRequestHandler: (handler) => {
      fake.displayMediaHandler = handler
    },
    on: (event, listener) => {
      if (event === 'will-download') fake.downloadListener = listener as FakeSession['downloadListener']
    },
    webRequest: {
      onBeforeRequest: (listener) => {
        fake.beforeRequest = listener
      },
    },
  }
  return fake
}

vi.mock('electron', () => ({
  app: { isPackaged: false },
  session: {
    fromPartition: (name: string) => {
      let fake = sessions.get(name)
      if (fake === undefined) {
        fake = makeSession(name)
        sessions.set(name, fake)
      }
      return fake
    },
  },
}))

import { DesktopBrowserGuests, guestShortcutOf } from './browser-guests'

class FakeOwner extends EventEmitter {
  sent: Array<{ channel: string; payload: unknown }> = []
  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
  isDestroyed(): boolean {
    return false
  }
}

class FakeGuest extends EventEmitter {
  url = ''
  closed = false
  windowOpenHandler?: (details: { url: string; postBody?: unknown }) => { action: string }
  getURL(): string {
    return this.url
  }
  isDestroyed(): boolean {
    return this.closed
  }
  close(): void {
    this.closed = true
    this.emit('destroyed')
  }
  setWindowOpenHandler(handler: FakeGuest['windowOpenHandler']): void {
    this.windowOpenHandler = handler
  }
}

function bind(): { guests: DesktopBrowserGuests; owner: FakeOwner } {
  const guests = new DesktopBrowserGuests()
  const owner = new FakeOwner()
  guests.bind({ webContents: owner } as never)
  return { guests, owner }
}

function attach(owner: FakeOwner, lease: string, partition: string): {
  prevented: () => boolean
  preferences: Record<string, unknown>
  params: Record<string, unknown>
} {
  let prevented = false
  const preferences: Record<string, unknown> = { partition: 'caller-supplied' }
  const params: Record<string, unknown> = { src: `about:blank#${lease}`, partition }
  owner.emit(
    'will-attach-webview',
    { preventDefault: () => { prevented = true } },
    preferences,
    params,
  )
  return { prevented: () => prevented, preferences, params }
}

beforeEach(() => {
  sessions.clear()
})

describe('DesktopBrowserGuests', () => {
  it('shares one partition per workspace and issues a fresh lease each time', () => {
    const { guests } = bind()
    const owner = new FakeOwner()
    const a = guests.acquire(owner as never, 'cwd:/repo')
    const b = guests.acquire(owner as never, 'cwd:/repo')
    const c = guests.acquire(owner as never, 'session:s2')
    expect(a.lease).not.toBe(b.lease)
    expect(a.partition).toBe(b.partition)
    expect(c.partition).not.toBe(a.partition)
    expect(a.partition.startsWith('crw-sidebar-browser-')).toBe(true)
  })

  it('rejects a missing, empty, oversized or non-string workspace', () => {
    const { guests } = bind()
    const owner = new FakeOwner()
    for (const bad of [undefined, null, 42, '', 'x'.repeat(4097)]) {
      expect(() => guests.acquire(owner as never, bad)).toThrow()
    }
  })

  it('release destroys the guest and keeps the workspace partition alive', async () => {
    const { guests, owner } = bind()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    attach(owner, reservation.lease, reservation.partition)
    const guest = new FakeGuest()
    owner.emit('did-attach-webview', {}, guest)
    guest.url = `about:blank#${reservation.lease}`
    guest.emit('dom-ready')
    await guests.release(owner as never, reservation.lease)
    expect(guest.closed).toBe(true)
    // The partition survives: re-acquiring reuses it.
    const again = guests.acquire(owner as never, 'cwd:/repo')
    expect(again.partition).toBe(reservation.partition)
  })

  it('release of an unknown lease is a no-op; a foreign owner throws', async () => {
    const { guests } = bind()
    const owner = new FakeOwner()
    const foreign = new FakeOwner()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    await guests.release(owner as never, 'no-such-lease')
    await expect(guests.release(foreign as never, reservation.lease)).rejects.toThrow()
  })

  it('will-attach-webview validates the lease and stamps secure preferences', () => {
    const { guests, owner } = bind()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    // Unknown lease.
    expect(attach(owner, 'bogus', reservation.partition).prevented()).toBe(true)
    // Wrong partition.
    expect(attach(owner, reservation.lease, 'other-partition').prevented()).toBe(true)
    // Valid attach passes and overrides every security-relevant preference.
    const ok = attach(owner, reservation.lease, reservation.partition)
    expect(ok.prevented()).toBe(false)
    expect(ok.preferences).toMatchObject({
      partition: reservation.partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
      disableDialogs: true,
      devTools: true, // !app.isPackaged in the mock
    })
    expect(ok.params.httpreferrer).toBe('')
    // The lease is single-use.
    expect(attach(owner, reservation.lease, reservation.partition).prevented()).toBe(true)
  })

  it('converts an allowed popup into an open-requested push and denies it natively', () => {
    const { guests, owner } = bind()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    attach(owner, reservation.lease, reservation.partition)
    const guest = new FakeGuest()
    owner.emit('did-attach-webview', {}, guest)
    guest.url = `about:blank#${reservation.lease}`
    guest.emit('dom-ready')
    expect(guest.closed).toBe(false)
    // Allowed: forwarded + denied.
    expect(guest.windowOpenHandler?.({ url: 'https://example.com/x' })).toEqual({ action: 'deny' })
    expect(owner.sent).toHaveLength(1)
    expect(owner.sent[0]).toEqual({
      channel: 'crw:browser-open-requested',
      payload: { lease: reservation.lease, url: 'https://example.com/x' },
    })
    // Credential-bearing and non-http(s) popups are denied without a push.
    expect(guest.windowOpenHandler?.({ url: 'https://u:p@example.com/' })).toEqual({ action: 'deny' })
    expect(guest.windowOpenHandler?.({ url: 'file:///etc/passwd' })).toEqual({ action: 'deny' })
    // POST popups cannot be represented as a tab request.
    expect(guest.windowOpenHandler?.({ url: 'https://example.com/', postBody: {} })).toEqual({ action: 'deny' })
    expect(owner.sent).toHaveLength(1)
  })

  it('closes a guest whose bootstrap document does not carry its lease', () => {
    const { guests, owner } = bind()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    attach(owner, reservation.lease, reservation.partition)
    const guest = new FakeGuest()
    owner.emit('did-attach-webview', {}, guest)
    guest.url = 'https://evil.example/'
    guest.emit('dom-ready')
    expect(guest.closed).toBe(true)
  })

  it('blocks non-http(s) main-frame navigation', () => {
    const { guests, owner } = bind()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    attach(owner, reservation.lease, reservation.partition)
    const guest = new FakeGuest()
    owner.emit('did-attach-webview', {}, guest)
    guest.url = `about:blank#${reservation.lease}`
    guest.emit('dom-ready')
    let prevented = false
    guest.emit(
      'will-frame-navigate',
      { isMainFrame: true, url: 'file:///etc/passwd', preventDefault: () => { prevented = true } },
    )
    expect(prevented).toBe(true)
    prevented = false
    guest.emit(
      'will-frame-navigate',
      { isMainFrame: true, url: 'https://example.com/', preventDefault: () => { prevented = true } },
    )
    expect(prevented).toBe(false)
  })

  it('denies session permissions, downloads and unsafe requests in the partition', () => {
    const { guests } = bind()
    const owner = new FakeOwner()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    const fake = sessions.get(reservation.partition)!
    let granted: unknown = 'unset'
    fake.permissionRequestHandler?.(undefined, 'media', (value: unknown) => { granted = value })
    expect(granted).toBe(false)
    expect(fake.permissionCheckHandler?.()).toBe(false)
    expect(fake.devicePermissionHandler?.()).toBe(false)
    let prevented = false
    fake.downloadListener?.({ preventDefault: () => { prevented = true } })
    expect(prevented).toBe(true)
    const cancel = (url: string): boolean => {
      let result = false
      fake.beforeRequest?.({ url }, (response) => { result = response.cancel })
      return result
    }
    expect(cancel('https://example.com/')).toBe(false)
    expect(cancel('https://user:pass@example.com/')).toBe(true)
    expect(cancel('crw://app/index.html')).toBe(true)
    expect(cancel('file:///x')).toBe(true)
    expect(cancel('about:blank')).toBe(false)
  })

  it('intercepts the app shortcuts inside a focused guest', () => {
    const { guests, owner } = bind()
    const reservation = guests.acquire(owner as never, 'cwd:/repo')
    attach(owner, reservation.lease, reservation.partition)
    const guest = new FakeGuest()
    owner.emit('did-attach-webview', {}, guest)
    guest.url = `about:blank#${reservation.lease}`
    guest.emit('dom-ready')
    // Mod+Alt+N on win32: ctrl+alt+n.
    let prevented = false
    guest.emit(
      'before-input-event',
      { preventDefault: () => { prevented = true } },
      { type: 'keyDown', key: 'n', control: true, alt: true, meta: false, shift: false },
    )
    expect(prevented).toBe(true)
    expect(owner.sent).toEqual([
      { channel: 'crw:browser-shortcut', payload: 'mod+alt+n' },
    ])
    // An ordinary page shortcut (ctrl+c) passes through untouched.
    prevented = false
    guest.emit(
      'before-input-event',
      { preventDefault: () => { prevented = true } },
      { type: 'keyDown', key: 'c', control: true, alt: false, meta: false, shift: false },
    )
    expect(prevented).toBe(false)
    expect(owner.sent).toHaveLength(1)
  })
})

describe('guestShortcutOf', () => {
  const key = (overrides: Partial<Parameters<typeof guestShortcutOf>[0]>) => ({
    type: 'keyDown',
    key: 'n',
    control: false,
    alt: false,
    meta: false,
    shift: false,
    ...overrides,
  })

  it('matches mod with either primary modifier and keeps ctrl literal', () => {
    expect(guestShortcutOf(key({ control: true, alt: true }))).toBe('mod+alt+n')
    expect(guestShortcutOf(key({ meta: true, alt: true }))).toBe('mod+alt+n')
    expect(guestShortcutOf(key({ control: true, meta: true, alt: true }))).toBe('mod+alt+n')
    expect(guestShortcutOf(key({ key: '`', control: true }))).toBe('ctrl+`')
    expect(guestShortcutOf(key({ key: 'k', control: true }))).toBe('mod+k')
    expect(guestShortcutOf(key({ key: 'k', meta: true }))).toBe('mod+k')
  })

  it('ignores key-ups, bare keys and non-listed combos', () => {
    expect(guestShortcutOf(key({ type: 'keyUp', control: true, alt: true }))).toBeUndefined()
    expect(guestShortcutOf(key({}))).toBeUndefined()
    expect(guestShortcutOf(key({ control: true, key: 'c' }))).toBeUndefined()
    expect(guestShortcutOf(key({ control: true, alt: true, shift: true }))).toBeUndefined()
  })
})
