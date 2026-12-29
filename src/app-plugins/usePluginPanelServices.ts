// Host services handed to a runtime-v2 client panel.
//
// A plugin bundle is self-contained DOM: it cannot import the app's toast hub
// or WebSocket hub. This hook is the small, explicit bridge — the host owns the
// real providers and passes stable callbacks through PluginPanelHost, which
// puts them on the panel context.

import { useCallback, useMemo } from 'react'
import { useToast } from '../hooks/useToast'
import { useOptionalWsHub } from '../hooks/useWsHub'
import { useLocale, useT } from '../i18n/useT'
import type { Params } from '../../shared/i18n/translate'
import type { PluginPanelKey } from '../../shared/i18n/dictionaries/en/pluginPanels'
import type { WsGitSnapshot } from '../../shared/ws-protocol.js'
import { decodePluginPanelMediaFrame } from '../../shared/app-plugins/media.js'
import type { PluginPanelMediaUpdate, PluginPanelServices } from './panel-registry'

/** Translation-only services shared by panels and settings-page mounts. */
export function usePluginTranslateServices(): PluginPanelServices {
  const tPlugins = useT('pluginPanels')
  const locale = useLocale()
  return useMemo(
    () => ({
      locale,
      translate: (key: string, params?: Params) => tPlugins(key as PluginPanelKey, params),
      translatePlural: (base: string, count: number, params?: Params) =>
        tPlugins.plural(base as Parameters<typeof tPlugins.plural>[0], count, params),
    }),
    [tPlugins, locale],
  )
}

export function usePluginPanelServices(sessionId: string): PluginPanelServices {
  // optional hub: a panel rendered by a test harness (or any shell without a
  // live connection) still gets toasts; it simply has no push channel and the
  // plugin falls back to its poll loop.
  const hub = useOptionalWsHub()
  const toast = useToast()
  const translateServices = usePluginTranslateServices()

  const notify = useCallback(
    (level: 'info' | 'success' | 'error', message: string) => {
      if (level === 'error') toast.error(message)
      else if (level === 'success') toast.success(message)
      else toast.info(message)
    },
    [toast],
  )

  const watchGitSnapshot = useCallback(
    (listener: (frame: WsGitSnapshot) => void) => {
      if (!hub) return () => {}
      const offSub = hub.subscribe(sessionId)
      const offListener = hub.addSessionListener(sessionId, (frame) => {
        if (frame.kind === 'git-snapshot') listener(frame)
      })
      return () => {
        offSub()
        offListener()
      }
    },
    [hub, sessionId],
  )

  const watchPanelState = useCallback(
    (
      pluginId: string,
      panelId: string,
      listener: (update: { revision: number; state: unknown }) => void,
    ) => {
      if (!hub) return () => {}
      return hub.addListener((frame) => {
        if (
          frame.kind === 'app-plugin-panel-state'
          && frame.pluginId === pluginId
          && frame.panelId === panelId
          && frame.sessionId === sessionId
        ) {
          listener({ revision: frame.revision, state: frame.state })
        }
      })
    },
    [hub, sessionId],
  )

  const watchRpcEvent = useCallback(
    (
      pluginId: string,
      rpcId: string,
      listener: (event: { rpcId: string; event: string; sessionId?: string; data: unknown }) => void,
    ) => {
      if (!hub) return () => {}
      return hub.addListener((frame) => {
        if (
          frame.kind === 'app-plugin-rpc-event'
          && frame.pluginId === pluginId
          && frame.rpcId === rpcId
        ) {
          listener({
            rpcId: frame.rpcId,
            event: frame.event,
            ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
            data: frame.data,
          })
        }
      })
    },
    [hub],
  )

  const watchPanelMedia = useCallback(
    (
      pluginId: string,
      panelId: string,
      listener: (update: PluginPanelMediaUpdate) => void,
    ) => {
      if (!hub) return () => {}
      // Hold the panel-media channel for this panel/session and decode binary
      // envelopes arriving on the same connection. Envelopes for another
      // plugin/panel/session are ignored.
      const offSub = hub.subscribePanelMedia(pluginId, panelId, sessionId)
      const offBinary = hub.addBinaryListener((data) => {
        const frame = decodePluginPanelMediaFrame(data)
        if (!frame) return
        const header = frame.header
        if (
          header.pluginId !== pluginId
          || header.panelId !== panelId
          || header.sessionId !== sessionId
        ) {
          return
        }
        listener({
          streamId: header.streamId,
          seq: header.seq,
          mimeType: header.mimeType,
          width: header.width,
          height: header.height,
          capturedAt: header.capturedAt,
          bytes: frame.bytes,
        })
      })
      return () => {
        offSub()
        offBinary()
      }
    },
    [hub, sessionId],
  )

  return useMemo(
    () => (hub
      ? { ...translateServices, notify, watchGitSnapshot, watchPanelState, watchRpcEvent, watchPanelMedia }
      : { ...translateServices, notify }),
    [hub, translateServices, notify, watchGitSnapshot, watchPanelState, watchRpcEvent, watchPanelMedia],
  )
}
