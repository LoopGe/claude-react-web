// App-root provider for the resource pane. Owns one registry (providers are
// registered once) and one per-session tab store. Providers are a deployment
// concern, not state: they are read once on mount, which lets tests inject
// fakes without touching the network.

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { ResourceRegistry, type InvalidationSource, type ResourceProvider } from './registry'
import { ResourcePaneStore, type OpenOptions } from './tab-store'
import { ResourcePaneContext, type ResourcePaneContextValue } from './context'
import { createFileProvider } from './providers/file'
import { createDiffProvider } from './providers/diff'
import { createSnapshotDiffProvider } from './providers/snapshot-diff'
import { createUploadProvider } from './providers/upload'
import { parseUploadResource } from '../../shared/resource-address'
import { forgetPdfViewState, uploadViewStateKeyOf } from '../components/file-preview/pdf-view-state'
import { forgetBrowserTabState } from '../side-panel/browser/state-store'
import { forgetBrowserTabTitle } from '../side-panel/browser/tab-titles'

/** Kinds with no provider stream — their bodies read the client session mirror
 *  (`task`, `subagent`, `page`, `plugin`, `turn-diff`) or own purely local
 *  state (`browser`) — that must still pass the store's `canOpen` gate. */
const LOCAL_RESOURCE_KINDS = new Set(['task', 'subagent', 'page', 'plugin', 'turn-diff', 'browser'])
import { hubInvalidations } from './hub-invalidations'
import { useWsHub } from '../hooks/useWsHub'

interface Props {
  children: ReactNode
  /** Registered viewers; defaults to the built-in file provider. */
  providers?: ResourceProvider[]
  /** WS-backed invalidation source. Omitted in Phase 1: resources fetch once
   *  (a file refetch loop is wired when the hub adapter lands). */
  invalidate?: InvalidationSource
}

export function ResourcePaneProvider({ children, providers, invalidate }: Props) {
  const [registry] = useState(() => {
    const instance = new ResourceRegistry({ invalidate })
    for (const provider of providers ?? [
      createFileProvider(),
      createDiffProvider(),
      createSnapshotDiffProvider(),
      createUploadProvider(),
    ]) {
      instance.register(provider)
    }
    return instance
  })
  // The store needs to know which kinds have a viewer so an address nothing can
  // open never becomes a tab. `registry` is stable, so the predicate is too.
  const [store] = useState(
    () =>
      new ResourcePaneStore({
        canOpen: (kind) => registry.hasProvider(kind) || LOCAL_RESOURCE_KINDS.has(kind),
        // Per-address view state leaves with the tab. An upload tab's PDF viewer
        // keys retention on the upload id (the ref-keyed byte path), so its
        // address maps back to that key; a browser tab drops its saved
        // navigation record and live title; other kinds have no view state.
        onTabClosed: (tab) => {
          if (tab.kind === 'browser') {
            forgetBrowserTabState(tab.id)
            forgetBrowserTabTitle(tab.address)
            return
          }
          const upload = parseUploadResource(tab.address)
          forgetPdfViewState(upload ? uploadViewStateKeyOf(upload.id) : tab.address)
        },
      }),
  )

  const openResource = useCallback(
    (sessionId: string, address: string, options?: OpenOptions) =>
      store.open(sessionId, address, options),
    [store],
  )

  const value = useMemo<ResourcePaneContextValue>(
    () => ({ store, registry, openResource }),
    [store, registry, openResource],
  )

  return <ResourcePaneContext.Provider value={value}>{children}</ResourcePaneContext.Provider>
}

/** Production host: wires the app's WS hub into the registry so providers can
 *  refetch on `git-snapshot` frames. Tests render `ResourcePaneProvider`
 *  directly (no hub); `main.tsx` renders this host. */
export function ResourcePaneHost({ children }: { children: ReactNode }) {
  const hub = useWsHub()
  const invalidate = useMemo(() => hubInvalidations(hub), [hub])
  return <ResourcePaneProvider invalidate={invalidate}>{children}</ResourcePaneProvider>
}