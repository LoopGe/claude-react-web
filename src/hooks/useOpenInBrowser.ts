// "Open in system browser" launch state for the HTML file preview: hands the
// file's server-side path to the OS default browser through /open-path.
// Local-only (the loopback capability probe gates the button), and the
// pending set is module-level keyed by path: switching tabs unmounts the
// preview body, and an in-flight launch for the same HTML file must stay
// disabled when the tab is revisited without blocking a different HTML tab.

import { useSyncExternalStore } from 'react'
import { api } from './useApi'
import { useOpenPathCapability } from './useOpenPathCapability'
import { apiErrorToastOpts, useToast } from './useToast'
import { useT } from '../i18n/useT'
import { formatError } from '../utils/format-error'

const pendingPaths = new Set<string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function setPending(path: string, pending: boolean): void {
  if (pending) pendingPaths.add(path)
  else pendingPaths.delete(path)
  for (const listener of listeners) listener()
}

/** Test-only: clear in-flight launches between tests. */
export function __resetOpenInBrowserPendingForTest(): void {
  pendingPaths.clear()
  for (const listener of listeners) listener()
}

export function useOpenInBrowser(path: string): {
  /** Show the action? False for a remote browser (the launch runs locally). */
  visible: boolean
  pending: boolean
  open: () => void
} {
  const t = useT('resources')
  const local = useOpenPathCapability()
  const toast = useToast()
  const pending = useSyncExternalStore(
    subscribe,
    () => pendingPaths.has(path),
    () => pendingPaths.has(path),
  )
  const open = () => {
    if (pendingPaths.has(path)) return
    setPending(path, true)
    api
      .post('/open-path', { path, target: 'browser' })
      .catch((error: unknown) => {
        toast.error(
          t('modal.openBrowserFailed', { error: formatError(error) }),
          apiErrorToastOpts(error),
        )
      })
      .finally(() => setPending(path, false))
  }
  return { visible: local === true, pending, open }
}