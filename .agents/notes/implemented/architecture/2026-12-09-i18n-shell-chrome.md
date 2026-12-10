# Agent Note: i18n — create menus, titlebar tabs, toasts and scroll shortcuts

Status: implemented

## Problem

Four shell-chrome surfaces were next: `createMenuItems` 7,
`DesktopTitlebarTabs` 7, `ToastHost` 4 and `scroll-nav-shortcuts` 4 — 22
strings.

1. **Two pure builders emit copy outside React.** `buildCreateMenuItems`
   returns menu rows and the New-group prompt; `scrollNavShortcuts` returns
   shortcut entries with descriptions. A hook cannot live in either.
2. **The titlebar reuses session-navigation vocabulary** (create menu, open
   sessions, close panel) and adds a tab fallback label.
3. **ToastHost's map variable shadowed the translator.** The map item was
   named `t`, so the dismiss aria could not call `t('…')` until the variable
   was renamed.

## Decision

1. **Builders take a `TFunction`.** `buildCreateMenuItems` accepts
   `t: TFunction<'nav'>`; `CreateMenuButton` binds `useT('nav')` and passes it
   (t in the memo deps). `scrollNavShortcuts` takes the same `t`; App passes
   its existing `tNav`. Tests bind the English translator directly.
2. **Create-menu copy joins `nav.createMenu.*`.** New keys for the three rows
   and the group prompt; the confirm label reuses `common.action.create`.
3. **Titlebar reuses existing nav keys where they already exist**
   (`newButton.title`, `menu.closePanel`, `shell.openSessionsAria`) and adds
   only `titlebar.createAria`, `titlebar.closeTab` and `titlebar.fallback`.
   (All three were retired again on 2026-12-10 with `DesktopTitlebarTabs`
   itself — the header nav strip became the single nav surface on every
   host; see
   [unified header nav strip](../simplification/2026-12-10-unified-header-nav-strip.md).)
4. **Scroll shortcut descriptions join `nav.shortcut.*`.** The two user-message
   descriptions mirror the context-menu copy; the two turn descriptions are new.
5. **Toast kinds are common keys.** `KIND_LABEL` stores `CommonKey`s and the
   dismiss aria uses `toast.dismiss` (`Dismiss {kind}`). The toast map variable
   is now `toast`, so the translator binding is no longer shadowed.

## Alternatives considered

- **Ambient `tt('nav', …)` inside the pure builders.** Rejected: these builders
  run during render inside React; passing the bound translator keeps them
  reactive and testable without a global locale read.
- **Putting create-menu copy in `chat`.** Rejected: session creation and group
  naming are navigation vocabulary; `nav` already owns `newButton.*` and
  `newSession.*`.
- **Leaving the toast shadow and using a second translator name.** Rejected:
  renaming the map variable is a one-line clarity fix; two translator names in
  one component hide the collision.

## Consequences

- Baseline tightens **137 → 115 strings / 53 → 49 files**; all four files are
  at 0.
- Tests pin `Create`, `Close …`, `New Session (Default)`, `Dismiss Info`,
  `Open sessions` and the create-menu rows; English values are unchanged.
- `CreateMenuButton` now re-renders its memoized items when the locale changes
  (t is a dependency); the menu rows update live.
- `scrollNavShortcuts`' descriptions now follow the active locale wherever the
  shortcut help renders them.
- 2026-12-10: `nav.titlebar.*` (3 keys) is gone with `DesktopTitlebarTabs`;
  the strip's own `nav.strip.*` / `nav.createMenu.*` keys cover the unified
  header surface, so the baseline sits 3 strings below this note's numbers.