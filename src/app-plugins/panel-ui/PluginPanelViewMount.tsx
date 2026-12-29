// Host lifecycle for a plugin panel view: instance create/dispose, live
// re-render and focus/scroll restoration.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
} from 'react'
import { useT } from '../../i18n/useT'
import { ResourceLinkProvider } from '../../resources/ResourceLinkContext'
import type { PluginSessionSettingsContribution } from '../../../shared/app-plugins/contributions.js'
import type {
  PluginSessionSettingValue,
  PluginSessionSettingsMap,
} from '../../../shared/app-plugins/session-settings.js'
import { effectivePluginSessionSettings } from '../../../shared/app-plugins/session-settings.js'
import type { PluginPanelServices } from '../panel-registry'
import { usePluginRegistry } from '../usePluginRegistry'
import type {
  PluginPanelNode,
  PluginPanelView,
  PluginPanelViewContext,
  PluginPanelViewDefinition,
} from '../panel-ui-builders'
import { PanelRenderContext, isNode, str, type PanelRenderActions } from './shared'
import { HostNode } from './HostNode'

// ── View mount (lifecycle + focus/scroll restore) ────────────────────

export interface PluginPanelViewMountProps {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  services?: PluginPanelServices
  /** The session's explicit per-plugin settings map (`SessionInfo.pluginSettings`). */
  pluginSettings?: PluginSessionSettingsMap
  /** Whether the session accepts settings writes (running, not terminated). */
  settingsEditable?: boolean
  close: () => void
  definition: PluginPanelViewDefinition
}

const EMPTY_SESSION_SETTINGS_SECTIONS: readonly PluginSessionSettingsContribution[] = []

interface LiveSettings {
  readonly effective: Readonly<Record<string, PluginSessionSettingValue>>
  readonly explicit: Readonly<Record<string, PluginSessionSettingValue>>
}

interface ViewRuntime {
  view: PluginPanelView | null
  active: boolean
  render: () => void
}

function findFocusTarget(container: HTMLElement, remembered?: string): HTMLElement | null {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>('[data-focus-id]'))
  if (remembered !== undefined) {
    const match = candidates.find((el) => el.getAttribute('data-focus-id') === remembered)
    if (match) return match
    // The remembered control is gone: fall back to the page root rather than
    // stealing focus onto an unrelated button.
    return container.querySelector<HTMLElement>('.plugin-panel-page')
  }
  if (candidates.length > 0) return candidates[0]
  const fallback = container.querySelector<HTMLElement>(
    '.plugin-panel-back, button:not(:disabled), input, [href], [tabindex]:not([tabindex="-1"])',
  )
  if (fallback) return fallback
  return container.querySelector<HTMLElement>('.plugin-panel-page')
}

export function PluginPanelViewMount({
  pluginId,
  panelId,
  sessionId,
  cwd,
  services,
  pluginSettings,
  settingsEditable,
  close,
  definition,
}: PluginPanelViewMountProps) {
  const t = useT('pluginUi')
  const registry = usePluginRegistry()
  // Read the reactive list (not the ref-backed `get`, which lags one effect
  // behind a snapshot/contributions change) so a plugin toggle or a shadowed
  // memory-provider suppression updates the view's settings immediately.
  const pluginInfo = useMemo(
    () => registry.plugins.find((p) => p.id === pluginId),
    [registry.plugins, pluginId],
  )
  const sections = useMemo(
    () =>
      pluginInfo?.enabled && pluginInfo.compatible
        ? pluginInfo.contributions.sessionSettings
        : EMPTY_SESSION_SETTINGS_SECTIONS,
    [pluginInfo],
  )
  const liveSettings = useMemo<LiveSettings | undefined>(() => {
    if (sections.length === 0) return undefined
    const explicit = pluginSettings?.[pluginId] ?? {}
    return {
      effective: effectivePluginSessionSettings(sections, explicit),
      explicit: { ...explicit },
    }
  }, [sections, pluginSettings, pluginId])
  const editable = settingsEditable === true
  const liveRef = useRef({
    cwd,
    services,
    close,
    sessionSettings: liveSettings,
    settingsEditable: editable,
  })

  const [tree, setTree] = useState<PluginPanelNode | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [version, setVersion] = useState(0)
  const runtimeRef = useRef<ViewRuntime | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const scrollByKeyRef = useRef(new Map<string, number>())
  const focusByKeyRef = useRef(new Map<string, string>())
  const activeViewKeyRef = useRef<string | undefined>(undefined)
  const seenViewKeyRef = useRef(false)

  const invalidate = useCallback(() => {
    if (runtimeRef.current?.active) setVersion((v) => v + 1)
  }, [])

  // Create/dispose the plugin view per (plugin, panel, session, registration).
  // `services`/`cwd` are deliberately NOT dependencies: they are live getters.
  useLayoutEffect(() => {
    let active = true
    scrollByKeyRef.current.clear()
    focusByKeyRef.current.clear()
    activeViewKeyRef.current = undefined
    seenViewKeyRef.current = false
    const runtime: ViewRuntime = {
      view: null,
      active: true,
      render: () => {},
    }
    runtimeRef.current = runtime
    const context: PluginPanelViewContext = {
      pluginId,
      panelId,
      sessionId,
      get cwd() {
        return liveRef.current.cwd
      },
      get services() {
        return liveRef.current.services
      },
      get sessionSettings() {
        return liveRef.current.sessionSettings?.effective
      },
      get explicitSessionSettings() {
        return liveRef.current.sessionSettings?.explicit
      },
      get sessionSettingsEditable() {
        return liveRef.current.settingsEditable
      },
      invalidate,
      close() {
        liveRef.current.close()
      },
    }
    runtime.render = () => {
      if (!active) return
      const view = runtime.view
      if (!view) return
      try {
        const next = view.render()
        if (!isNode(next)) throw new Error('panel view render() must return a tree node')
        if (active) {
          setTree(next)
          setError(null)
        }
      } catch (err) {
        console.error(`[plugin:${pluginId}] panel view '${panelId}' render failed`, err)
        if (active) setError(err)
      }
    }
    try {
      runtime.view = definition.create(context)
      runtime.render()
    } catch (err) {
      console.error(`[plugin:${pluginId}] panel view '${panelId}' create failed`, err)
      // Report create failures asynchronously so the effect body itself stays
      // side-effect-only (and a mount/unmount race cannot set state on a gone
      // component).
      if (active) {
        queueMicrotask(() => {
          if (active) setError(err)
        })
      }
    }
    return () => {
      active = false
      runtime.active = false
      if (runtimeRef.current === runtime) runtimeRef.current = null
      try {
        runtime.view?.dispose?.()
      } catch (err) {
        console.error(`[plugin:${pluginId}] panel view '${panelId}' dispose failed`, err)
      }
    }
  }, [pluginId, panelId, sessionId, definition, invalidate])

  // Invalidate requests re-run render() without recreating the view.
  useEffect(() => {
    if (version === 0) return
    runtimeRef.current?.render()
  }, [version])

  // Live services/cwd/settings changes (locale, toast, cwd relocation, a
  // session-settings write broadcast) re-render the tree through the same
  // view; state/focus/IME are retained.
  useEffect(() => {
    const prev = liveRef.current
    const changed =
      prev.cwd !== cwd ||
      prev.services !== services ||
      prev.sessionSettings !== liveSettings ||
      prev.settingsEditable !== editable
    liveRef.current = {
      cwd,
      services,
      close,
      sessionSettings: liveSettings,
      settingsEditable: editable,
    }
    if (changed) runtimeRef.current?.render()
  }, [cwd, services, close, liveSettings, editable])

  const pageViewKey = useMemo(() => {
    if (!tree || tree.type !== 'page') return undefined
    return str(tree.props.viewKey)
  }, [tree])

  // Save/restore scroll and move focus when the page viewKey changes. The
  // first observed view is the initial view and does not steal focus.
  useLayoutEffect(() => {
    const next = pageViewKey
    if (!seenViewKeyRef.current) {
      if (next !== undefined) {
        seenViewKeyRef.current = true
        activeViewKeyRef.current = next
      }
      return
    }
    if (next === activeViewKeyRef.current) return
    const root = rootRef.current
    const pageEl = root?.querySelector<HTMLElement>('.plugin-panel-page') ?? null
    // The page element is reused across viewKey swaps, so its scrollTop after
    // React commits belongs to the NEW view (and may be clamped). The outgoing
    // view's scroll is recorded by PageNode's onScroll handler; never re-read
    // the post-commit element to save it.
    activeViewKeyRef.current = next
    if (!pageEl) return
    if (next !== undefined) {
      pageEl.scrollTop = scrollByKeyRef.current.get(next) ?? 0
      const remembered = focusByKeyRef.current.get(next)
      const target = findFocusTarget(pageEl, remembered) ?? pageEl
      try {
        target.focus({ preventScroll: true })
      } catch {
        // focus can refuse while the panel is hidden; scroll restore still ran
      }
    }
  }, [pageViewKey])

  const recordFocus = useCallback((focusId?: string) => {
    if (focusId === undefined) return
    const key = activeViewKeyRef.current
    if (key === undefined) return
    focusByKeyRef.current.set(key, focusId)
  }, [])

  const recordScroll = useCallback((top: number) => {
    const key = activeViewKeyRef.current
    if (key === undefined) return
    scrollByKeyRef.current.set(key, top)
  }, [])

  const actions = useMemo<PanelRenderActions>(
    () => ({ recordFocus, recordScroll }),
    [recordFocus, recordScroll],
  )

  const handleFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const target = event.target as Element | null
    const focusEl = target?.closest?.('[data-focus-id]')
    const focusId = focusEl?.getAttribute('data-focus-id') ?? undefined
    recordFocus(focusId)
  }, [recordFocus])

  return (
    <ResourceLinkProvider
      sessionId={sessionId}
      baseDir={cwd ?? undefined}
      openExternalLinksInBrowser
    >
      <PanelRenderContext.Provider value={actions}>
        <div
          ref={rootRef}
          className="plugin-panel-view"
          onFocusCapture={handleFocusCapture}
        >
          {error
            ? (
              <div className="plugin-panel-error" role="alert">
                {t('state.error')}
              </div>
            )
            : tree
              ? <HostNode node={tree} />
              : null}
        </div>
      </PanelRenderContext.Provider>
    </ResourceLinkProvider>
  )
}
