# Agent Note: Unified header nav strip (DesktopTitlebarTabs retired)

Status: implemented

## Problem

Two header nav surfaces coexisted, split by host chrome. Hosts without a
custom titlebar (browser, Linux desktop) mounted `SessionNavStrip` — every
session and group as chips + tabs, with unread dots, drag reorder, right-click
menus and the leading `+` create menu. Win/darwin Electron titlebars mounted
`DesktopTitlebarTabs` instead, which listed only the OPEN panels (the shown
session, or its group's members). Same row, same job, different contents: five
sessions in the sidebar meant one tab in the titlebar, and the desktop header
silently lacked everything the strip offers. Users read the split as defects —
both the "the + sits in the wrong place" report and the "five sessions on the
left, one tab on top" report trace to the titlebar surface being a different,
poorer component. The host distinction bought nothing: the sidebar already
lists every session on every host, so the strip duplicates nothing that the
titlebar hosts need to keep hidden.

## Decision

One surface everywhere. `navStripMounted` (`src/utils/nav-strip-mount.ts`)
returns `!isMobile` regardless of `customTitlebar`, so the strip renders in the
win/mac drag row too, and `DesktopTitlebarTabs` is deleted with its test, its
i18n keys (`nav.titlebar.*`) and its CSS (`.titlebar-tabs`, `.titlebar-tab*`,
the lens entries in glass-v2/brutalist/layout/utilities). Titlebar-scoped
rules keep the Electron drag model intact (`styles/titlebar.css`): the strip
shell is `flex: 0 1 auto` — on the web its `flex: 1 1 auto` absorbs the header's
free width, but in the titlebar the drag spacer is the grab surface — and the
strip joins the tag/role no-drag island list so tab clicks and horizontal
scrolls never become window moves. The drag spacer keeps a 64px minimum grab
seat (a full strip had squeezed the old 16px minimum to an unhittable sliver),
and the direct children of `.brand` / `.main-header` declare `drag` explicitly:
the drag mode did not reach the brand wordmark, dot or actions cluster on
win32, so dragging them selected text while only the rows' own padding moved
the window. Controls still opt out through the higher-specificity no-drag
list. The group-membership semantics
of the old open-panel tabs survive untouched: the single-session view still
shows one session at a time ([single-session group with side
panel](../architecture/2026-12-07-single-session-group-with-side-panel.md));
only the header's listing of sessions changed.

## Alternatives considered

- **Keep `DesktopTitlebarTabs` and feed it every session.** Lost: it would
  re-implement a poorer strip — flat tabs with no group chips, no drag
  reorder, no unread dots, no context menus — and would keep the very host
  split that users called meaningless, now with two components listing the
  same data differently.
- **Mount the strip on titlebar hosts only while the sidebar is collapsed.**
  Lost: that is the retired behaviour `nav-strip-mount` pins as a regression
  — expanding the sidebar made the header tabs disappear, and on desktop the
  sidebar is open by default, so the strip would almost never show.
- **Keep the open-panel tabs AND add the strip (double row).** Lost: two
  session lists stacked in one 48px-tile drag row do not fit, and the
  "no double strip" invariant existed precisely to avoid competing lists.

## Consequences

- Desktop headers gain full parity with the web: every session/group, group
  chips, unread dots, drag reorder, right-click menus and the leading `+`
  create menu — one component, one behaviour, every host.
- Desktop headers lose the inline `×` on header tabs: the strip closes a
  session through its right-click menu (Close panel) or the sidebar, exactly
  as the web always did. Accepted — one tab anatomy and one close affordance
  set beat a host-specific second one. Partially superseded 2026-12-29 by
  [hover delete on session chrome](../feature/2026-12-29-hover-delete-session-chrome.md):
  header tabs and sidebar cards now reveal a hover/focus `×` that deletes the
  session (no persistent inline × on every tab).
- The titlebar drag surface shrinks by the strip's content width; the flex
  spacer stays the only stretching island (with its 64px minimum grab seat),
  and the strip's empty scroller area is no-drag like the rest of it.
- `useSlidingLens` strips drop from seven to six; the V2 lens paint, the
  dormant dim and the reduced-motion resets each keep a single header
  selector list instead of a strip/titlebar pair.
- The i18n baseline loses the three `nav.titlebar.*` keys (see the update in
  [i18n shell chrome](../architecture/2026-12-09-i18n-shell-chrome.md)).
