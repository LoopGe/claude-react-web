// Host-owned surface for a runtime-v2 client panel. The plugin mounts its own
// DOM into the container; this component owns the lifecycle (mount/unmount,
// session changes) and keeps a missing/failed panel from crashing the app.

import { useEffect, useRef } from 'react'
import {
  usePluginPanelMount,
  type PluginPanelContext,
  type PluginPanelServices,
} from './panel-registry'

interface Props {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  onClose: () => void
  /** Host services (toasts, pushed Git snapshots) the panel may use. */
  services?: PluginPanelServices
}

/** Render a plugin-contributed panel. Returns null (plus a visible hint) when
 *  the plugin is enabled but its client bundle never registered the surface —
 *  e.g. a failed download or a version that declares the panel but not the
 *  matching client module. */
export function PluginPanelHost({ pluginId, panelId, sessionId, cwd, onClose, services }: Props) {
  const mount = usePluginPanelMount(pluginId, panelId)
  const hostRef = useRef<HTMLDivElement>(null)
  // Parent render closures change on nearly every Chat update. Keep the latest
  // close callback in a ref so a new identity does not tear down and remount the
  // plugin's DOM (which would lose scroll, focus and in-flight panel state).
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const container = hostRef.current
    if (!container || !mount) return
    let disposed = false
    let cleanup: (() => void) | undefined
    const context: PluginPanelContext = {
      pluginId,
      panelId,
      sessionId,
      cwd,
      close: () => closeRef.current(),
      services,
    }
    container.replaceChildren()
    try {
      const result = mount(container, context)
      if (typeof result === 'function') cleanup = result
      else if (result && typeof (result as Promise<unknown>).then === 'function') {
        void (result as Promise<void | (() => void)>).then(
          (fn) => {
            if (disposed) fn?.()
            else if (typeof fn === 'function') cleanup = fn
          },
          (err) => {
            console.error(`[plugin:${pluginId}] panel ${panelId} failed to mount`, err)
          },
        )
      }
    } catch (err) {
      console.error(`[plugin:${pluginId}] panel ${panelId} failed to mount`, err)
    }
    return () => {
      disposed = true
      cleanup?.()
      container.replaceChildren()
    }
  }, [mount, pluginId, panelId, sessionId, cwd, services])

  if (!mount) {
    return (
      <div className="git-panel plugin-panel-missing" role="alert">
        <p>
          Plugin <strong>{pluginId}</strong> declares panel <code>{panelId}</code>, but its client bundle did not
          register a surface.
        </p>
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
      </div>
    )
  }

  return <div ref={hostRef} className="git-panel plugin-panel-host" data-plugin-id={pluginId} data-panel-id={panelId} />
}
