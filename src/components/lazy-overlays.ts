// Lazy on-demand Chat overlays / drawers. These mount only after the user
// opens the Git panel, a worktree diff, search, a subagent/workflow drawer or
// a recap card, so keeping them out of the startup chunk costs nothing on the
// hot path. Latency-sensitive permission / question dialogs stay EAGER on
// purpose: an approval prompt must never wait on a chunk download.
//
// Each factory shares one module promise with its `prefetch*` helper so
// trigger-time prefetch warms the exact chunk React.lazy will request later;
// a rejected load clears the cache so the next open retries.

import { lazy } from 'react'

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

const loadGitPanel = once(() => import('./GitPanel').then((m) => ({ default: m.GitPanel })))
const loadWorktreeChanges = once(() =>
  import('./WorktreeChanges').then((m) => ({ default: m.WorktreeChanges })),
)
const loadSessionSearchPanel = once(() =>
  import('./SessionSearchPanel').then((m) => ({ default: m.SessionSearchPanel })),
)
const loadSubagentOverlay = once(() =>
  import('./SubagentOverlay').then((m) => ({ default: m.SubagentOverlay })),
)
const loadWorkflowOverlay = once(() =>
  import('./WorkflowOverlay').then((m) => ({ default: m.WorkflowOverlay })),
)
const loadRecapWindow = once(() => import('./RecapWindow').then((m) => ({ default: m.RecapWindow })))
const loadContextOrb = once(() => import('./ContextOrb').then((m) => ({ default: m.ContextOrb })))

export const GitPanel = lazy(loadGitPanel)
export const WorktreeChanges = lazy(loadWorktreeChanges)
export const SessionSearchPanel = lazy(loadSessionSearchPanel)
export const SubagentOverlay = lazy(loadSubagentOverlay)
export const WorkflowOverlay = lazy(loadWorkflowOverlay)
export const RecapWindow = lazy(loadRecapWindow)
export const ContextOrb = lazy(loadContextOrb)

function prefetch(load: () => Promise<unknown>): void {
  void load().catch(() => {
    // Prefetch is best-effort; the real lazy open retries and surfaces errors.
  })
}

export function prefetchGitPanel(): void {
  prefetch(loadGitPanel)
}

export function prefetchWorktreeChanges(): void {
  prefetch(loadWorktreeChanges)
}

export function prefetchSessionSearchPanel(): void {
  prefetch(loadSessionSearchPanel)
}

export function prefetchSubagentOverlay(): void {
  prefetch(loadSubagentOverlay)
}

export function prefetchWorkflowOverlay(): void {
  prefetch(loadWorkflowOverlay)
}

export function prefetchRecapWindow(): void {
  prefetch(loadRecapWindow)
}

export function prefetchContextOrb(): void {
  prefetch(loadContextOrb)
}
