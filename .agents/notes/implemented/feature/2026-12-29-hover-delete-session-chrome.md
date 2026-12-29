# Agent Note: Hover delete on session chrome

Status: implemented

## Problem

Deleting a session was reachable only through the right-click context menu
(where it opens a confirm dialog) or an open panel's menu. The two surfaces
that list sessions — the header tab strip and the sidebar cards — had no
direct affordance. Opencode reveals a trailing × on hover/focus over a
session's status marker; CRW wanted the same quick delete on both session
surfaces, while protecting sessions that are mid-turn or still resuming.

## Decision

Every session tab in `SessionNavStrip` and every `SessionCard` in the sidebar
wires a trailing × through `onDelete` (`App.handleDelete`), revealed on
`hover` or `:has(:focus-visible)`. The × and the existing status marker share
one 20px trailing cell so the marker swaps for the × without reflowing the
row. On the header tab the cell is reserved only while a marker is on screen
(the tab's `has-marker` class rides the same `useExitRetention` result as the
marker, so the exit fade keeps its space) or while the tab is hovered /
keyboard-focused; a marker-less resting tab keeps its pre-delete width
instead of carrying an empty cell, and grows the cell in on hover with a
240ms `padding-right` transition that matches the active lens's own width
transition (the lens re-measures the active tab through its ResizeObserver);
the header strip's marker fade-out and × fade-in use the same 240ms so width
and icon stay in phase.
The sidebar card always renders its own `.session-item-trail` cell
(fixed-width row — it never widens the card); on the header strip an empty
`.session-nav-trail` contributes no grid track (`:empty { display: none }`).
The card keeps the row as a `role="button"`:}
pointerdown and keydown on the × stop propagation so it never selects the
card, keyboard Enter on the × doesn't trigger card selection, and pointerdown
never starts a drag.

Clicking an enabled × deletes directly (no confirm dialog, the existing
delete exit animation plays; the session stays recoverable via `/resume`).
The × is disabled while `session.working` or the session is resuming
(`aria-disabled`, half opacity, `cursor: not-allowed`, explanatory
`title`). The right-click menu's confirmed Delete session / Close panel are
unchanged. Unwired callers (drag ghosts, tests without `onDelete`) render no
×. The strip wrapper is a plain grid stack, deliberately unpositioned: a
positioned ancestor would become the active tab's `offsetParent` and collapse
`useSlidingLens`'s offset reads. The delete collapse selector now targets
`.session-nav-tab-wrap`, and both `[data-motion="off"]` and
`prefers-reduced-motion` cover the new transitions.

## Alternatives considered

- **Close the panel instead of deleting.** A single-open CRW session means
  only the focused entry has a panel to close, so a close panel × on every
  card would be a dead control on closed sessions; the user chose delete for
  all cards and tabs, matching opencode's list-row removal more than its tab
  close.
- **Show the × only on the open/focused session.** Rejected: the user wanted
  every session card and header tab to expose the affordance.
- **Always-visible inline ×.** Rejected: the status marker already owns the
  trailing cell; a hover/focus swap keeps the resting rows scannable and
  preserves the opencode rhythm.
- **Reserve the trailing cell on every tab at rest.** Shipped first and
  rejected: a plain idle tab (no marker to swap) gained a permanent 24px
  empty cell on its right, visibly widening the whole header strip. Reserving
  it only for markers / hover / focus restores the resting width; the hover
  growth is animated (240ms) so it reads as the cell unfolding rather than a
  jump, and the timing matches the lens so the active pill doesn't trail.
- **Animate the hover growth at 120ms (the × fade's cadence).** Rejected
  after the HTML mock comparison: the active tab's glass lens re-measures
  through its own 240ms transition, so 120ms growth left the pill visibly
  chasing the tab. 240ms for both won.
- **Route the × through the existing confirm dialog.** Rejected: the
  right-click menu already owns the confirmed delete; the hover × is the
  quick path (soft delete, recoverable via `/resume`).

## Consequences

- Deleting a session is one click from either session surface; the × cannot
  fire on a running or resuming session, and does not select or drag the
  card/tab.
- The × is a second delete entry point with no confirmation; a mis-click
  relies on the `/resume` recovery path and the `working`/`resuming` guards
  to keep active turns safe.
- The header tab and sidebar card each keep a small parallel hover-delete
  implementation (markup and CSS) because their surrounding markup and lens
  constraints differ; the shared trailing-cell geometry is expressed per
  surface rather than through one extracted primitive. The header strip's
  marker-less tabs reflow their neighbours by 20px while hovered (animated,
  and the same reflow an appearing status marker already causes); the sidebar
  card's fixed width absorbs the cell without moving anything.
- The header tab's resting width is unchanged from before hover delete; the
  `padding-right` transition rides `.session-nav-tab`'s existing transition
  list, so `prefers-reduced-motion` and `[data-motion="off"]`'s
  `transition: none` cover it automatically.
- [The 2026-12-10 unified nav-strip decision](../simplification/2026-12-10-unified-header-nav-strip.md)
  stays: no persistent inline × on every tab; this note supersedes that
  note's close-affordance consequence.
