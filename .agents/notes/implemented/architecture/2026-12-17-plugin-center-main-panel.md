# Agent Note: Plugin Center as a main-column page (DSH-style panel)

Status: implemented

## Problem

The Plugin Center was a full-screen `Overlay` modal: it covered the chat and sidebar with a backdrop, trapped focus, closed on Escape/backdrop/`X`, and unmounted on close. DSH instead treats its Plugins manager as a global main panel selected from the sidebar — the sidebar and top chrome stay visible, the current session is untouched, and selecting or creating a session returns to the conversation. The modal framing made the Plugin Center feel like a settings dialog and kept a second navigation model (open/close overlay) alive alongside the app's normal navigation.

## Decision

The Plugin Center is a main-column page (`<main>`), matching DSH's model:

- `App.tsx` holds `activePage: 'plugins' | null` (not persisted — no URL, no localStorage; a reload lands on the chat, same as DSH's non-persisted `activePanelId`).
- The sidebar's Extensions entry (`SessionList`, formerly Plugins) is the sole opener and shows the selected state (`aria-current="page"`, the V2 selected recipe). Clicking it on mobile closes the drawer.
- `.main-workspace` (chat + side panel) stays mounted and is hidden with `hidden` + `.main-workspace[hidden] { display: none }` while the page is active. This preserves CRW's keep-alive `ChatPanel`s (Virtuoso scroll offset, WS subscription, composer draft) instead of unmounting them; the terminal shortcut stays suppressed while the page is active because the terminal lives inside the hidden chat.
- Every path that opens, focuses, creates or swaps a session resets `activePage` to null: `handleSelect` (sidebar click, session nav strip, palette, notification click, deep-link restore), `openSession`, `openSessionInGrid`, `handleCreate`, `handleActivateGroup`, `swapSession`, `openAtSlot`, `focusPanel`, `openNewSessionInGroup`, the resume dialog's focus-only branch, and the group-session shortcut. Layout-only sidebar drags (move into group) rewrite the hidden grid without leaving the page. There is no back button and no Escape-to-close — the sidebar's session entries and New Session are the return path, like DSH.
- `PluginCenterPage` renders as a `<section>` filling the column: fixed page header (`h1` + description + host line + Refresh / Add plugin), the existing tabs with their sliding lens, and the scrollable body. The page is now labeled `Extensions` (pane order: Installed · Connectors · Discover · MCP servers · Skills · Agents · Tool servers); see [Extensions hub](2026-12-24-extensions-hub.md). The modal-only pieces are gone: `Overlay`, close button, focus trap, backdrop, `useAutoHeightTransition` height capture. `PluginInstallDialog` and `ConfirmDialog` remain modal overlays.
- The page takes the same wallpaper treatment as `.chat-panel` (`body.has-bg` token redeclaration + chrome alpha/blur) so it is not an opaque block over a background.

Explicitly not in scope: URL routing/deep links, cross-plugin navigation APIs (`openPlugin(id)`), plugin-contributed tabs, and DSH's scroll-compacting page header.

## Alternatives considered

**Keep the `Overlay` but make it full-viewport and add a URL route.** Rejected: CRW has no router and the hash already encodes open sessions (`#id1+id2~focused`); introducing a second routing model for one page is extra machinery without serving the requested DSH behavior (DSH does not persist its panel selection either).

**Unmount the chat workspace while the page is active (DSH's keyed `main` slot swap).** Rejected: CRW's `ChatPanel`s are explicitly keep-alive (`PanelSlot`'s cache) — unmounting would lose Virtuoso scroll offsets, follow gates and in-flight streaming render state that the keep-alive contract preserves. Hiding the mounted tree keeps the same UX with less risk; the plugin page is a sibling rendered only while active.

**Persist the active page in localStorage.** Rejected: DSH resets to the conversation on reload; keeping the page out of persistence matches the chosen behavior and avoids a reload landing on a management screen.

## Consequences

- Opening Extensions no longer blocks the sidebar: users can switch sessions or start a new one directly from the page, and that act returns to the chat.
- Reloading while on Extensions lands on the conversation (no URL marker exists to restore it).
- Mobile: opening Extensions closes the drawer; the page occupies the main area.
- The Plugin Center tests render `<PluginCenterPage />` without `open`/`onClose`; the close-button and height-capture tests were removed.
- Sidebar selected styling adds `sidebar-action-btn.active` to the design-language `SELECTED_SURFACES` roster (sheet + doc + registry kept in sync).

## Testing

- `src/components/PluginCenter/PluginCenterPage.test.tsx`, `PluginCenterPage.status.test.tsx` — render without modal props; existing tab/detail/mutation/status coverage stays.
- `src/components/session-list/SessionList.new-session-dialog.test.tsx` — the Extensions entry exposes `aria-current="page"` and the active class while the page is active.
- `src/styles/design-language.test.ts` — the new selected surface is in the registry, sheet and doc.
- Browser verification (dev server): open from the sidebar, selected state, no backdrop/Escape close, tab/detail/scroll, session click and New Session return to chat with scroll/draft preserved, reload lands on chat, mobile drawer closes, install/remove dialogs still modal, wallpaper/skins look correct.
