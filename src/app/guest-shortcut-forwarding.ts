// Desktop guest shortcut forwarding: the main process intercepts the app's
// registered combos inside focused browser guests (`before-input-event` →
// `crw:browser-shortcut`), and this module replays each one as a synthetic
// keydown on window so the normal `useKeyboardShortcuts` dispatcher handles
// it. A synthetic event targets window — never an input — so input-safety
// rules stay out of the way; IME composition cannot occur for a forwarded
// combo (the main process already filtered it).

/** Map one canonical combo (`mod+alt+n`, `ctrl+\``) to the KeyboardEvent
 *  init that the dispatcher's `eventCombo` normalizes back to it. `mod`
 *  resolves to Meta on macOS and Ctrl elsewhere, mirroring the dispatcher's
 *  mod-collapse. */
export function comboToEventInit(
  combo: string,
  isMac: boolean,
): KeyboardEventInit | undefined {
  const parts = combo.toLowerCase().split('+')
  const key = parts.pop()
  if (key === undefined || key === '') return undefined
  const init: KeyboardEventInit = { key, bubbles: true, cancelable: true }
  for (const part of parts) {
    if (part === 'mod') {
      if (isMac) init.metaKey = true
      else init.ctrlKey = true
    } else if (part === 'ctrl') init.ctrlKey = true
    else if (part === 'meta') init.metaKey = true
    else if (part === 'alt') init.altKey = true
    else if (part === 'shift') init.shiftKey = true
    else return undefined
  }
  return init
}

/**
 * Subscribe to forwarded guest shortcuts and replay them as keydowns.
 * @param bridge - the preload browser surface's shortcut subscription.
 * @param isMac - resolves `mod`; defaults to the client's platform.
 * @returns unsubscribe; a no-op on the web host (no surface).
 */
export function forwardGuestShortcuts(
  subscribe: ((listener: (combo: string) => void) => () => void) | undefined,
  isMac: boolean,
): () => void {
  if (subscribe === undefined) return () => {}
  return subscribe((combo) => {
    const init = comboToEventInit(combo, isMac)
    if (init !== undefined) window.dispatchEvent(new KeyboardEvent('keydown', init))
  })
}
