# Agent Note: Scrollbar coverage guard

Status: implemented

## Problem

The overlay scrollbar is opt-in per scroller: `useOverlayScrollbar` hides the
native bar and appends a thumb, while a box that only declares
`max-height` + `overflow: auto` keeps the browser's own scrollbar. That
created a recurring omission — the mention-context card, the queued-prompts
dock, the workflow phase tree and the quote tooltip all shipped the native bar
on otherwise overlay-styled surfaces. The existing
`scrollbar-native-hide.test.ts` only proves that a hide rule exists in both
engines; it cannot see a scroll container that never received a rule or a hook
at all. Nothing failed when a new one was added.

## Decision

The component that owns a newly classified scroller gets `useOverlayScrollbar`
unless the surface cannot host an interactive thumb:

- The mention-context body, the queued dock and the workflow phase tree attach
  the hook to their capped scroll element, like every other dialog/panel body.
- `.composer-main` is declared `position: relative` up front. QueuedMessages
  and the editor both attach controllers whose track is appended to this same
  parent; whichever detaches first must not restore the shared positioning
  context to `static` under the still-live controller.
- `.quote-chip-popover` gets the native-hide treatment, not an overlay thumb.
  It is a passive `HoverPopover` (`pointer-events: none`), so no pointer can
  ever hover or drag a thumb; the full quote is already rendered in the
  transcript. `.settings-raw-pre` is named in the hide list too, even though it
  always rides `.tool-input`, so the guard sees it without source-level class
  co-occurrence.

`src/styles/scrollbar-coverage.test.ts` guards the population. It scans every
stylesheet for `overflow`/`overflow-x`/`overflow-y` values that materialise a
scrollbar (`auto`, `scroll`, `overlay`) and requires each selector to be
classified as exactly one of:

1. **hidden** — derived from a `scrollbar-width: none` rule in the sheets;
2. **jsx-hidden** — named in the guard and verified to render with
   `os-hidden` in the listed component;
3. **overlay** — listed with the owning component, which must still import
   `useOverlayScrollbar`/`attachOverlayScrollbar`;
4. **native accepted** — listed with a written reason (plugin hosts, OS menus,
   the PDF viewport, minor raw-output scrollers, and the audited legacy
   bodies not yet migrated).

An unclassified selector fails, as does a registry entry whose selector no
longer exists. The native-accepted list is deliberately visible debt rather
than a silent exemption.

## Alternatives considered

**Auto-attach at runtime (a global MutationObserver over scroll containers).**
Rejected: computed-overflow polling on every mutation is expensive, dynamic
overflow changes would need re-attachment, and it would collide with the
existing manual controllers (double tracks) unless it could identify them —
the very bookkeeping problem this guard solves.

**Hide every native scrollbar globally.** Rejected: uninstrumented scrollers
would lose their scroll affordance entirely, and surfaces that genuinely
delegate to the OS bar (menus, the PDF viewport, plugin-hosted content) would
change behavior as a side effect.

**Derive overlay wiring automatically from JSX refs.** Rejected: refs flow
through props (`CodeBlock preRef`, Virtuoso `scrollerRef`) and merged-ref
helpers, and matching class strings anywhere in a hook-importing file
false-positives (`.ctx-menu` matched a comment in ModelPicker). The registry is
the deliberate review artifact; the import check catches owner moves and
renames, not ref placement.

**Migrate every legacy native scroller in this change.** Rejected as scope:
the list is an audited inventory. Each migration removes its entry, and the
stale-entry check keeps the ledger honest.

## Consequences

- Adding a scroll container now fails CI until it is wired, hidden, or
  justified; the fix instructions are in the failure message.
- The overlay check is file-level, not ref-level: it catches an owner
  disappearing or dropping the hook, but not a hook attached to a different
  element in the same file. Component tests pin the important ref targets
  (mention card, queued dock, phase tree).
- The scan reads stylesheets; an inline `style={{ overflow: 'auto' }}` scroller
  is outside it. The one known live case (McpInstaller's dialog body) already
  attaches the hook.
- The native-accepted entries are known remaining work. They are checked for
  existence but not for behavior, so a visual regression there is outside this
  guard until the entry is migrated.

## Related

- [Overlay scrollbar horizontal drag](../bug-fix/2026-11-18-overlay-scrollbar-horizontal-drag.md)
- [Composer editor unified overlay scrollbar](../bug-fix/2026-11-28-composer-overlay-scrollbar.md)
