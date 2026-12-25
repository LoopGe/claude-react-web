// Client-platform detection: action WORDING ("Finder" on a Mac, generic
// "file manager" elsewhere — when an action executes on the server machine the
// local case is the only case where the action renders, and there the client's
// OS matches the server's) and client-local shortcut modifiers (Cmd vs Ctrl in
// the embedded terminal).
/** Read lazily (not at module load) so tests can stub navigator.platform. */
export function isMacClient(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform)
}
