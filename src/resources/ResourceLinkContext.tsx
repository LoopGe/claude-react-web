// Link context for rendered Markdown: where a relative file link resolves from
// and who can open it. Provided by the transcript (session cwd) and by the
// resource modal's file body (the previewed file's directory); absent in
// standalone renders, where Markdown links keep their plain browser behavior.

import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react'
import { useOptionalOpenResource } from './context'
import type { OpenOptions } from './tab-store'

export interface ResourceLinkContextValue {
  sessionId: string
  /** Directory relative paths resolve against. */
  baseDir: string
  /** Absolute path of the file being previewed (for bare `#L10` anchors). */
  baseFile?: string
  openResource: (sessionId: string, address: string, options?: OpenOptions) => void
}

/** Side-panel browser-tab target for external http(s) links. Kept separate
 *  from ResourceLinkContext so the transcript can opt in and a missing cwd
 *  (no baseDir) never blocks external links. */
export interface BrowserTabLinkContextValue {
  sessionId: string
  openResource: (sessionId: string, address: string, options?: OpenOptions) => void
}

const ResourceLinkContext = createContext<ResourceLinkContextValue | null>(null)
const BrowserTabLinkContext = createContext<BrowserTabLinkContextValue | null>(null)

export function ResourceLinkProvider({
  sessionId,
  baseDir,
  baseFile,
  openExternalLinksInBrowser = false,
  children,
}: {
  sessionId?: string | null
  baseDir?: string | null
  baseFile?: string
  /** Opt in to plain-click http(s) links opening side-panel browser tabs
   *  (the transcript). Off by default: file previews keep new-tab behavior. */
  openExternalLinksInBrowser?: boolean
  children: ReactNode
}) {
  // Optional opener: hosts rendered outside the App resource provider (tests,
  // standalone markdown) fall back to plain links instead of throwing.
  const openResource = useOptionalOpenResource()
  const value = useMemo<ResourceLinkContextValue | null>(
    () =>
      openResource && sessionId && baseDir
        ? { sessionId, baseDir, baseFile, openResource }
        : null,
    [openResource, sessionId, baseDir, baseFile],
  )
  const browserValue = useMemo<BrowserTabLinkContextValue | null>(
    () =>
      openResource && sessionId && openExternalLinksInBrowser
        ? { sessionId, openResource }
        : null,
    [openResource, sessionId, openExternalLinksInBrowser],
  )
  return createElement(
    BrowserTabLinkContext.Provider,
    { value: browserValue },
    createElement(ResourceLinkContext.Provider, { value }, children),
  )
}

export function useResourceLinkContext(): ResourceLinkContextValue | null {
  return useContext(ResourceLinkContext)
}

export function useBrowserTabLinkContext(): BrowserTabLinkContextValue | null {
  return useContext(BrowserTabLinkContext)
}