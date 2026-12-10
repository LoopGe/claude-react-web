// Mount decision for the header's full-session nav strip (SessionNavStrip).
//
// The strip is a permanent header surface on every desktop host — browser,
// Linux desktop AND the win/darwin Electron titlebars: every session/group
// stays reachable from the header whether the sidebar is collapsed or
// expanded, and the same list renders regardless of host chrome. The
// sidebar's collapsed state is deliberately NOT an input — it used to gate
// the strip, which meant expanding the sidebar made the header tabs
// disappear. Custom titlebars used to swap the strip for open-panel tabs
// (DesktopTitlebarTabs); that host split is gone — see the note
// .agents/notes/implemented/simplification/2026-12-10-unified-header-nav-strip.md.
// Mobile never mounts the strip: the drawer sidebar owns session navigation
// there.

export interface NavStripMountInput {
  isMobile: boolean
  /** The sidebar's collapsed state. Accepted so the "never gates the strip"
   *  contract is explicit at every call site — the decision ignores it. */
  sidebarCollapsed: boolean
}

export function navStripMounted(input: NavStripMountInput): boolean {
  return !input.isMobile
}
