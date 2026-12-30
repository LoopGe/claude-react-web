// Electron preload: the only bridge between the renderer and the desktop host.
//
// Exposes window.__CRW_DESKTOP__ with:
//   - the REALTIME half of the transport (MessagePort; REST still uses fetch
//     against the host-proxied /api/* under `crw://app`)
//   - UI concerns for the custom titlebar: platform, window/edit/view actions,
//     caption-overlay theme sync, maximize-state mirror
//   - native-menu command subscription (macOS/Linux menu bar → renderer)
//
// contextIsolation stays on: the renderer never sees ipcRenderer, Node, or the
// host process, only this narrow typed surface.

import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { WsClientFrame } from '../shared/ws-protocol.js'
import {
  DESKTOP_BROWSER_ACQUIRE_CHANNEL,
  DESKTOP_BROWSER_OPEN_REQUESTED_CHANNEL,
  DESKTOP_BROWSER_RELEASE_CHANNEL,
  DESKTOP_BROWSER_SHORTCUT_CHANNEL,
  DESKTOP_MAXIMIZE_CHANNEL,
  DESKTOP_MENU_CHANNEL,
  DESKTOP_EDIT_ACTION_CHANNEL,
  DESKTOP_GET_MAXIMIZE_CHANNEL,
  DESKTOP_OPEN_EXTERNAL_CHANNEL,
  DESKTOP_SHOW_WINDOW_CHANNEL,
  DESKTOP_MENU_LOCALE_CHANNEL,
  DESKTOP_TITLEBAR_THEME_CHANNEL,
  DESKTOP_UPDATE_ACTION_CHANNEL,
  DESKTOP_UPDATE_GET_STATE_CHANNEL,
  DESKTOP_UPDATE_STATE_CHANNEL,
  DESKTOP_VIEW_ACTION_CHANNEL,
  DESKTOP_WINDOW_ACTION_CHANNEL,
  type DesktopBrowserBridgeSurface,
  type DesktopBrowserLeaseId,
  type DesktopBrowserReservation,
  type DesktopEditAction,
  type DesktopMenuCommand,
  type DesktopPlatform,
  type DesktopUpdateState,
  type DesktopViewAction,
  type DesktopWindowAction,
  type TitlebarThemePayload,
} from '../shared/desktop-bridge.js'

interface FrameHandlers {
  onFrame(raw: unknown): void
  onBinary?(data: ArrayBuffer): void
  onOpen(): void
  onClose(): void
  onError?(): void
}

interface DesktopBridge {
  connect(handlers: FrameHandlers): {
    send(frame: WsClientFrame): void
    close(): void
  }
  /** Subscribe to native-menu commands. Returns an unsubscribe fn. */
  onMenu(handler: (command: DesktopMenuCommand) => void): () => void
  /** Host OS. Fixed for a given packaged build. */
  platform: DesktopPlatform
  /** Drive the chrome window (custom titlebar buttons / ☰ menu). */
  windowAction(action: DesktopWindowAction): void
  /** Bring the primary window back to the foreground (notification click). */
  showWindow(): void
  /** Forward an edit-menu action to the focused webContents. */
  editAction(action: DesktopEditAction): void
  /** View-menu actions (reload / devtools / zoom / fullscreen). */
  viewAction(action: DesktopViewAction): void
  /** Open an external URL in the system browser (never a raw BrowserWindow). */
  openExternal(url: string): void
  /** Keep the Windows caption overlay colours in sync with the app theme. */
  setTitlebarTheme(theme: TitlebarThemePayload): void
  /** Maximize-state changes (for ☰ Window menu labels). */
  onMaximizeChange(handler: (maximized: boolean) => void): () => void
  /** Request an initial maximize snapshot (fires onMaximizeChange once). */
  requestMaximizeState(): void
  /** Tell main which locale to build the native (mac/linux) menu with. */
  setMenuLocale(locale: string): void
  /** Current desktop auto-update state (seed for the update button). */
  updateState(): Promise<DesktopUpdateState>
  /** Subscribe to update-state changes. Returns an unsubscribe fn. */
  onUpdateState(handler: (state: DesktopUpdateState) => void): () => void
  /** The update button was clicked: available → download, ready → reopen
   *  the install confirmation. */
  updateAction(): void
  /** Side-panel browser guests: lease-scoped operations, no Electron objects. */
  browser: DesktopBrowserBridgeSurface
}

/** One live connection at a time (the hub opens exactly one). */
let activePort: MessagePort | null = null

/** Browser open-requested pushes, demultiplexed by lease (one IPC
 *  subscription per window, listeners come and go with their guests). */
const browserOpenListeners = new Map<DesktopBrowserLeaseId, Set<(url: string) => void>>()
ipcRenderer.on(DESKTOP_BROWSER_OPEN_REQUESTED_CHANNEL, (_event, request: unknown) => {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('lease' in request) ||
    !('url' in request) ||
    typeof request.lease !== 'string' ||
    typeof request.url !== 'string'
  ) {
    return
  }
  const callbacks = browserOpenListeners.get(request.lease)
  if (callbacks === undefined) return
  for (const callback of [...callbacks]) {
    try {
      callback(request.url)
    } catch (error) {
      console.error('Desktop browser link handler failed', error)
    }
  }
})

/** Guest shortcut presses, fanned out to the app's dispatcher bridge. */
const browserShortcutListeners = new Set<(combo: string) => void>()
ipcRenderer.on(DESKTOP_BROWSER_SHORTCUT_CHANNEL, (_event, combo: unknown) => {
  if (typeof combo !== 'string') return
  for (const callback of [...browserShortcutListeners]) {
    try {
      callback(combo)
    } catch (error) {
      console.error('Desktop browser shortcut handler failed', error)
    }
  }
})

const bridge: DesktopBridge = {
  platform: process.platform as DesktopPlatform,

  onMenu(handler: (command: DesktopMenuCommand) => void) {
    const listener = (_ev: IpcRendererEvent, command: DesktopMenuCommand) => handler(command)
    ipcRenderer.on(DESKTOP_MENU_CHANNEL, listener)
    return () => ipcRenderer.off(DESKTOP_MENU_CHANNEL, listener)
  },

  windowAction(action: DesktopWindowAction) {
    ipcRenderer.send(DESKTOP_WINDOW_ACTION_CHANNEL, action)
  },

  showWindow() {
    ipcRenderer.send(DESKTOP_SHOW_WINDOW_CHANNEL)
  },

  editAction(action: DesktopEditAction) {
    ipcRenderer.send(DESKTOP_EDIT_ACTION_CHANNEL, action)
  },

  viewAction(action: DesktopViewAction) {
    ipcRenderer.send(DESKTOP_VIEW_ACTION_CHANNEL, action)
  },

  openExternal(url: string) {
    ipcRenderer.send(DESKTOP_OPEN_EXTERNAL_CHANNEL, url)
  },

  setTitlebarTheme(theme: TitlebarThemePayload) {
    ipcRenderer.send(DESKTOP_TITLEBAR_THEME_CHANNEL, theme)
  },

  onMaximizeChange(handler: (maximized: boolean) => void) {
    const listener = (_ev: IpcRendererEvent, maximized: boolean) => handler(maximized)
    ipcRenderer.on(DESKTOP_MAXIMIZE_CHANNEL, listener)
    return () => ipcRenderer.off(DESKTOP_MAXIMIZE_CHANNEL, listener)
  },

  requestMaximizeState() {
    ipcRenderer.send(DESKTOP_GET_MAXIMIZE_CHANNEL)
  },

  setMenuLocale(locale: string) {
    ipcRenderer.send(DESKTOP_MENU_LOCALE_CHANNEL, locale)
  },

  updateState() {
    return ipcRenderer.invoke(DESKTOP_UPDATE_GET_STATE_CHANNEL) as Promise<DesktopUpdateState>
  },

  onUpdateState(handler: (state: DesktopUpdateState) => void) {
    const listener = (_ev: IpcRendererEvent, state: DesktopUpdateState) => handler(state)
    ipcRenderer.on(DESKTOP_UPDATE_STATE_CHANNEL, listener)
    return () => ipcRenderer.off(DESKTOP_UPDATE_STATE_CHANNEL, listener)
  },

  updateAction() {
    ipcRenderer.send(DESKTOP_UPDATE_ACTION_CHANNEL)
  },

  browser: {
    acquire(workspace: string) {
      return ipcRenderer.invoke(DESKTOP_BROWSER_ACQUIRE_CHANNEL, workspace) as Promise<DesktopBrowserReservation>
    },
    release(lease: DesktopBrowserLeaseId) {
      return ipcRenderer.invoke(DESKTOP_BROWSER_RELEASE_CHANNEL, lease) as Promise<void>
    },
    onOpenRequested(lease: DesktopBrowserLeaseId, listener: (url: string) => void) {
      let callbacks = browserOpenListeners.get(lease)
      if (callbacks === undefined) {
        callbacks = new Set()
        browserOpenListeners.set(lease, callbacks)
      }
      callbacks.add(listener)
      return () => {
        callbacks.delete(listener)
        if (callbacks.size === 0 && browserOpenListeners.get(lease) === callbacks) {
          browserOpenListeners.delete(lease)
        }
      }
    },
    onShortcut(listener: (combo: string) => void) {
      browserShortcutListeners.add(listener)
      return () => {
        browserShortcutListeners.delete(listener)
      }
    },
  },

  connect(handlers: FrameHandlers) {
    // The host replies to `crw:connect` by transferring one end of a
    // dedicated MessageChannel to this renderer.
    const onPort = (ev: IpcRendererEvent) => {
      // Transferred ports arrive on the EVENT (`event.ports`), not as a
      // callback argument — the host sends them via
      // `webContents.postMessage('crw:port', null, [port])`.
      ipcRenderer.off('crw:port', onPort)
      const port = ev.ports[0]
      if (!port) {
        handlers.onError?.()
        return
      }
      activePort = port
      port.onmessage = (e: MessageEvent) => {
        const data = e.data
        // Binary panel-media envelopes are posted as ArrayBuffers (or a view
        // over one). Convert to a clean ArrayBuffer and hand them to the
        // binary listener, bypassing JSON decode.
        if (data instanceof ArrayBuffer) {
          handlers.onBinary?.(data)
          return
        }
        if (ArrayBuffer.isView(data)) {
          const view = data as ArrayBufferView
          const copy = new Uint8Array(view.byteLength)
          copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
          handlers.onBinary?.(copy.buffer)
          return
        }
        // The host posts already-serialized JSON strings (one stringify per
        // frame, shared across subscribers). Decode once here — mirrors the
        // web transport's JSON.parse of an incoming WebSocket message.
        try {
          const frame = typeof data === 'string' ? JSON.parse(data) : data
          if (frame?.kind === 'ipc-fatal') {
            if (activePort === port) activePort = null
            port.close()
            handlers.onClose()
          } else handlers.onFrame(frame)
        } catch {
          /* malformed — drop, same as the web transport */
        }
      }
      port.onmessageerror = () => handlers.onError?.()
      // A DOM MessagePort emits no `close` event when the remote end goes
      // away; the host drives teardown via the renderer, so there is nothing
      // to listen for here.
      port.start()
      handlers.onOpen()
    }
    ipcRenderer.on('crw:port', onPort)
    ipcRenderer.send('crw:connect')

    return {
      send(frame: WsClientFrame) {
        // Frames travel over the MessagePort (fast, no JSON round-trip on the
        // host). Dropped silently if the port hasn't arrived yet — the bridge
        // re-subscribes on open, so a dropped pre-open frame is harmless.
        try {
          activePort?.postMessage(frame)
        } catch {
          /* port gone */
        }
      },
      close() {
        activePort = null
        ipcRenderer.send('crw:disconnect')
      },
    }
  },
}

contextBridge.exposeInMainWorld('__CRW_DESKTOP__', bridge)
