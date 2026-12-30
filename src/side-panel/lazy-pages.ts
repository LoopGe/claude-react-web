// Lazy side-panel page bodies. The dock imports pages eagerly before this
// split, which put TeamPage / ContextPage / FilesPage / OverviewPage / the
// browser carriers in the startup chunk even for users who never open the
// side panel. Each factory shares one module promise with its `prefetch*`
// helper so hover / `+`-menu prefetch warms the exact chunk React.lazy will
// request later; a rejected load clears the cache so the next open retries.

import { lazy } from 'react'
import type { SidePanelPage } from '../../shared/resource-address'

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | null = null
  return () => {
    if (!promise) {
      promise = load().catch((error: unknown) => {
        promise = null
        throw error
      })
    }
    return promise
  }
}

const loadOverviewPage = once(() => import('./OverviewPage').then((m) => ({ default: m.OverviewPage })))
const loadContextPage = once(() => import('./ContextPage').then((m) => ({ default: m.ContextPage })))
const loadFilesPage = once(() => import('./FilesPage').then((m) => ({ default: m.FilesPage })))
const loadTeamPage = once(() => import('./TeamPage').then((m) => ({ default: m.TeamPage })))
const loadBrowserBody = once(() => import('./browser/BrowserBody').then((m) => ({ default: m.BrowserBody })))

export const OverviewPage = lazy(loadOverviewPage)
export const ContextPage = lazy(loadContextPage)
export const FilesPage = lazy(loadFilesPage)
export const TeamPage = lazy(loadTeamPage)
export const BrowserBody = lazy(loadBrowserBody)

function prefetch(load: () => Promise<unknown>): void {
  void load().catch(() => {
    // Prefetch is best-effort; the real lazy open retries and surfaces errors.
  })
}

export function prefetchOverviewPage(): void {
  prefetch(loadOverviewPage)
}

export function prefetchContextPage(): void {
  prefetch(loadContextPage)
}

export function prefetchFilesPage(): void {
  prefetch(loadFilesPage)
}

export function prefetchTeamPage(): void {
  prefetch(loadTeamPage)
}

export function prefetchBrowserBody(): void {
  prefetch(loadBrowserBody)
}

/** Warm the chunk for one dock page tab (no-op for pages owned by Chat or
 *  unknown addresses). */
export function prefetchSidePage(page: SidePanelPage | null): void {
  switch (page) {
    case 'overview':
      prefetchOverviewPage()
      break
    case 'context':
      prefetchContextPage()
      break
    case 'files':
      prefetchFilesPage()
      break
    case 'team':
      prefetchTeamPage()
      break
  }
}

/** The `+` menu opens right before a page choice: warm every dock page so the
 *  first open is instant. Chat-owned pages already carry their own chunks. */
export function prefetchDockPages(): void {
  prefetchOverviewPage()
  prefetchContextPage()
  prefetchFilesPage()
  prefetchTeamPage()
  prefetchBrowserBody()
}
