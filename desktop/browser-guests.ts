// Main-process ownership and fixed isolation policy for the side panel's
// webview guests (ported from DSH's DesktopBrowserGuests).
//
// The renderer never configures a guest itself: it acquires an opaque lease
// over IPC, creates the tag with `src="about:blank#<lease>"`, and every
// security-relevant preference is (re)stamped here on `will-attach-webview`.
// The partition is shared per workspace for the life of the process and
// deliberately not persistent — cookies die with the app.

import { randomUUID } from 'node:crypto'
import { app, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import {
  DESKTOP_BROWSER_GUEST_SHORTCUTS,
  DESKTOP_BROWSER_OPEN_REQUESTED_CHANNEL,
  DESKTOP_BROWSER_SHORTCUT_CHANNEL,
  type DesktopBrowserLeaseId,
  type DesktopBrowserOpenRequest,
  type DesktopBrowserReservation,
} from '../shared/desktop-bridge.js'
import { createLogger } from '../server/log.js'

const log = createLogger('desktop')

interface GuestLease {
  readonly owner: WebContents
  readonly partition: string
  attached: boolean
  guest?: WebContents
}

/** Owns workspace storage partitions independently from individual guests. */
export class DesktopBrowserGuests {
  private readonly partitions = new Map<string, string>()
  private readonly leases = new Map<DesktopBrowserLeaseId, GuestLease>()

  /**
   * Reserve one guest in a workspace's process-lifetime partition.
   * @param owner - the application WebContents that asked (IPC sender).
   * @param workspace - storage identity received over IPC.
   */
  acquire(owner: WebContents, workspace: unknown): DesktopBrowserReservation {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    let partition = this.partitions.get(workspace)
    if (partition === undefined) {
      partition = `crw-sidebar-browser-${randomUUID()}`
      this.configureSession(session.fromPartition(partition))
      this.partitions.set(workspace, partition)
    }
    const lease = randomUUID()
    this.leases.set(lease, { owner, partition, attached: false })
    return { lease, partition }
  }

  /** Release a lease issued to this window; workspace storage survives. */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const lease = this.leases.get(id)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    this.leases.delete(id)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise<void>((resolve) => {
        guest.once('destroyed', () => resolve())
      })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /** Install the attachment and navigation policy for the application window. */
  bind(window: BrowserWindow): void {
    const owner = window.webContents
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id =
        typeof params.src === 'string' && params.src.startsWith('about:blank#')
          ? params.src.slice('about:blank#'.length)
          : ''
      const lease = this.leases.get(id)
      if (
        lease === undefined ||
        lease.owner !== owner ||
        lease.attached ||
        params.partition !== lease.partition
      ) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // Keep Electron's allowpopups dispatch flag; the guest handler still
      // denies native windows and converts approved ones into tab requests.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        plugins: false,
        navigateOnDragDrop: false,
        disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLease: DesktopBrowserLeaseId | undefined
      // The first document is the inert about:blank carrying the approved
      // lease. Bind on the main-process event before the renderer can
      // navigate the ready guest.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = (url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : '')
        const lease = this.leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        lease.guest = guest
        attachedLease = id
        guest.once('destroyed', () => this.leases.delete(id))
        // A focused guest swallows key events; the app's shortcuts stay
        // reachable by intercepting them here and replaying in the renderer.
        guest.on('before-input-event', (event, input) => {
          const combo = guestShortcutOf(input)
          if (combo === undefined || owner.isDestroyed()) return
          event.preventDefault()
          owner.send(DESKTOP_BROWSER_SHORTCUT_CHANNEL, combo)
        })
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        if (
          attachedLease !== undefined &&
          lease?.guest === guest &&
          lease.owner === owner &&
          !owner.isDestroyed() &&
          postBody === undefined &&
          this.allowedNavigation(url)
        ) {
          const request: DesktopBrowserOpenRequest = { lease: attachedLease, url: new URL(url).href }
          owner.send(DESKTOP_BROWSER_OPEN_REQUESTED_CHANNEL, request)
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault()
      })
      guest.on('will-redirect', (event, _url, _inPlace, mainFrame) => {
        if (mainFrame && !this.allowedNavigation(event.url)) event.preventDefault()
      })
      // A guest never embeds another guest, and never answers an auth challenge.
      guest.on('will-attach-webview', (event) => event.preventDefault())
      guest.on('login', (event, _details, _authInfo, callback) => {
        event.preventDefault()
        callback()
      })
    })
    const releaseAll = (): void => {
      for (const [id, lease] of this.leases) {
        if (lease.owner === owner) {
          void this.release(owner, id).catch((error: unknown) => {
            log.warn('browser guest release failed:', (error as Error).message)
          })
        }
      }
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  private configureSession(browserSession: Session): void {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false)
    })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => {
      callback({})
    })
    browserSession.on('will-download', (event) => {
      event.preventDefault()
    })
    // Network allowlist: credential-bearing http(s) is a phishing vector and
    // non-network schemes are useless inside a browsed page. `crw:` (the app
    // origin) is not navigable from a guest anyway — `allowedNavigation`
    // admits http(s) only — so no host check is needed on desktop.
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url)
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
      callback({
        cancel: network
          ? url.username !== '' || url.password !== ''
          : !['about:', 'data:', 'blob:'].includes(url.protocol),
      })
    })
  }

  private allowedNavigation(value: string): boolean {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
  }
}

/** Normalize one guest key event to the canonical combo spelling, or
 *  undefined when it is not an intercepted app shortcut. Matching mirrors
 *  the renderer dispatcher: the `mod` spellings accept either primary
 *  modifier (Ctrl, Meta, or both), and platform-fixed spellings (`ctrl+\``)
 *  match the concrete modifiers. */
export function guestShortcutOf(input: {
  type: string
  key: string
  control: boolean
  alt: boolean
  meta: boolean
  shift: boolean
}): string | undefined {
  if (input.type !== 'keyDown') return undefined
  const key = input.key.toLowerCase()
  if (key === '' || key === 'dead' || key === 'process') return undefined
  const mods: string[] = []
  if (input.control) mods.push('ctrl')
  if (input.meta) mods.push('meta')
  if (input.alt) mods.push('alt')
  if (input.shift) mods.push('shift')
  if (mods.length === 0) return undefined
  const list = DESKTOP_BROWSER_GUEST_SHORTCUTS as readonly string[]
  const concrete = [...mods, key].join('+')
  if (list.includes(concrete)) return concrete
  // Collapse every primary modifier into one `mod`, like eventCombo does.
  if (input.control || input.meta) {
    const rest = mods.filter((m) => m !== 'ctrl' && m !== 'meta')
    const collapsed = ['mod', ...rest, key].join('+')
    if (list.includes(collapsed)) return collapsed
  }
  return undefined
}
