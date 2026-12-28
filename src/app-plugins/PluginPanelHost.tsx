// Host-owned surface for a runtime-v2 client panel. The plugin mounts its own
// DOM into the container; this component owns the lifecycle (mount/unmount,
// session changes) and keeps a missing/failed panel from crashing the app.

import { useCallback, useEffect, useRef } from 'react'
import type { PluginSessionSettingsMap } from '../../shared/app-plugins/session-settings.js'
import {
  usePluginPanelSurface,
  type PluginPanelContext,
  type PluginPanelServices,
} from './panel-registry'
import { PluginPanelViewMount } from './panel-ui'
import { useT } from '../i18n/useT'

interface Props {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  /** Session per-plugin settings (`SessionInfo.pluginSettings`), for panel views. */
  pluginSettings?: PluginSessionSettingsMap
  /** Whether the session accepts settings writes (view panels only). */
  settingsEditable?: boolean
  onClose: () => void
  /** Host services (toasts, pushed Git snapshots) the panel may use. */
  services?: PluginPanelServices
}

/** Render a plugin-contributed panel. Returns a visible hint when the plugin
 *  is enabled but its client bundle never registered the surface — e.g. a
 *  failed download or a version that declares the panel but not the matching
 *  client module. */
export function PluginPanelHost({
  pluginId,
  panelId,
  sessionId,
  cwd,
  pluginSettings,
  settingsEditable,
  onClose,
  services,
}: Props) {
  const t = useT('pluginCenter')
  const entry = usePluginPanelSurface(pluginId, panelId)
  const mount = entry?.kind === 'mount' ? entry.mount : null
  const viewDefinition = entry?.kind === 'view' ? entry.definition : null
  const hostRef = useRef<HTMLDivElement>(null)
  // Parent render closures change on nearly every Chat update. Keep the latest
  // close callback in a ref so a new identity does not tear down and remount the
  // plugin's DOM (which would lose scroll, focus and in-flight panel state).
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])
  const closeView = useCallback(() => closeRef.current(), [])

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

  if (!entry) {
    return (
      <div className="git-panel plugin-panel-missing" role="alert">
        <p>{t('runtime.missingPanel', { pluginId, panelId })}</p>
        <button type="button" className="btn" onClick={onClose}>
          {t('action.close')}
        </button>
      </div>
    )
  }

  if (viewDefinition) {
    return (
      <div
        className="git-panel plugin-panel-host plugin-panel-host--view"
        data-plugin-id={pluginId}
        data-panel-id={panelId}
      >
        <PluginPanelViewMount
          pluginId={pluginId}
          panelId={panelId}
          sessionId={sessionId}
          cwd={cwd}
          services={services}
          pluginSettings={pluginSettings}
          settingsEditable={settingsEditable}
          close={closeView}
          definition={viewDefinition}
        />
      </div>
    )
  }

  return <div ref={hostRef} className="git-panel plugin-panel-host" data-plugin-id={pluginId} data-panel-id={panelId} />
}
