// Clipboard keyboard policy for the embedded terminal.
//
// xterm.js does NOT bind Ctrl/Cmd+C or Ctrl/Cmd+V to the clipboard: its keydown
// handler turns Ctrl+C into 0x03 (ETX) and Ctrl+V into 0x16 (SYN), calls
// preventDefault(), and writes to the PTY. Chromium only dispatches the native
// copy/paste events as the keydown default action, so neither ever fires — a
// selected region cannot be copied at all, and Ctrl+C can even interrupt a
// running command while the user thinks it copies.
//
// `resolveTerminalClipboardIntent` decides which keydowns belong to the
// clipboard instead of the PTY. TerminalBody installs it through
// `term.attachCustomKeyEventHandler` and returns false for those keys: that
// stops xterm before its preventDefault, so the browser's native paste event
// reaches xterm's own paste listener; 'copy' is written explicitly through
// `writeClipboard` (the app's single clipboard writer) because Ctrl+Shift+C is
// a browser-reserved shortcut that does not dispatch a copy event.
//
// Platform rules mirror the usual terminal conventions:
//   - macOS: Cmd+C copies, Cmd+V pastes; Ctrl+C stays SIGINT, Ctrl+V stays ^V.
//   - Windows/Linux: Ctrl+C copies ONLY when there is a selection — without one
//     it stays SIGINT. Ctrl+Shift+C always copies-or-noops. Ctrl+V and
//     Ctrl+Shift+V paste.
// AltGr (ctrl+alt on Windows) never qualifies: it types characters.

export type TerminalClipboardKeyEvent = Pick<
  KeyboardEvent,
  'type' | 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'
>

export type TerminalClipboardIntent = 'copy' | 'paste'

/** Resolve a keydown to its clipboard intent, or null when the key belongs to
 *  the PTY (or the event is not a keydown / is an AltGr character). */
export function resolveTerminalClipboardIntent(
  event: TerminalClipboardKeyEvent,
  hasSelection: boolean,
  isMac: boolean,
): TerminalClipboardIntent | null {
  if (event.type !== 'keydown' || event.altKey) return null
  // The primary modifier for this platform, without the other. The other one
  // keeps its PTY meaning (Ctrl+C on macOS is still SIGINT).
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!primary) return null
  const key = event.key.toLowerCase()
  if (key === 'c') {
    if (isMac || event.shiftKey) return 'copy'
    return hasSelection ? 'copy' : null
  }
  if (key === 'v') {
    if (isMac && event.shiftKey) return null
    return 'paste'
  }
  return null
}
