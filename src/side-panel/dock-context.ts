import { createContext } from 'react'

/** True while the side-panel dock is mounted and hosts the per-session
 *  resource tabs (wide viewports). Resource hosts that would compete with it
 *  — the narrow-viewport `ResourceModal` — render nothing while it is true.
 *  Default false: a tree without the dock (tests, narrow viewports) keeps the
 *  modal host. */
export const SidePanelDockContext = createContext(false)
