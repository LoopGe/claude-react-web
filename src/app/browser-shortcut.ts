// Mod+Alt+N — open a new browser tab in the focused session's side panel.
//
// Same contract as terminal-shortcut.ts: a plain-values builder whose routing
// is unit-testable against the real dispatcher, listed in App's shortcuts
// useMemo deps so a keypress always lands on the latest committed render.
// `allowInInput` because opening a tab must work while the composer holds
// focus; IME composition is blocked by the dispatcher itself.
import type { Shortcut } from '../hooks/useKeyboardShortcuts'
import { NEW_BROWSER_TAB_COMBO } from '../side-panel/browser/browser-tab'

export interface NewBrowserTabInput {
  /** Currently focused panel's session id, or null. */
  focusedId: string | null
  /** Palette label; the caller binds it to the active locale. */
  description: string
  /** Open a fresh browser tab for the session (App wires the pane store). */
  onOpen: (sessionId: string) => void
}

export function newBrowserTabShortcut(input: NewBrowserTabInput): Shortcut {
  const open = () => {
    const fid = input.focusedId
    if (fid == null) return
    input.onOpen(fid)
  }
  return {
    combo: NEW_BROWSER_TAB_COMBO,
    allowInInput: true,
    description: input.description,
    paletteAction: open,
    handler: open,
  }
}
