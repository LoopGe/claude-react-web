// Desktop auto-update state for the brand-row update button.
//
// The bridge exists only in the Electron shell — the web host never renders
// the button (it keeps its own npm nag chain). `action()` is the click; the
// main process decides what it means (available → silent download, ready →
// reopen the install confirmation).

import { useCallback, useEffect, useState } from 'react'
import type { DesktopUpdateState } from '../../shared/desktop-bridge'

export interface DesktopUpdateControls {
  state: DesktopUpdateState
  action: () => void
}

export function useDesktopUpdate(): DesktopUpdateControls {
  const bridge = window.__CRW_DESKTOP__
  const [state, setState] = useState<DesktopUpdateState>({ kind: 'idle' })
  useEffect(() => {
    if (!bridge?.updateState || !bridge.onUpdateState) return
    let live = true
    // Subscribe FIRST and let a pushed state beat the seed: a change that
    // lands while the GET is in flight must not be overwritten by the older
    // snapshot the seed resolves with.
    let pushed = false
    const off = bridge.onUpdateState((next) => {
      pushed = true
      setState(next)
    })
    void bridge.updateState().then(
      (seed) => {
        if (live && !pushed) setState(seed)
      },
      () => {},
    )
    return () => {
      live = false
      off()
    }
  }, [bridge])
  const action = useCallback(() => {
    bridge?.updateAction?.()
  }, [bridge])
  return { state, action }
}
