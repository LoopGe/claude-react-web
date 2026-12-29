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
one reserved 20px trailing cell so the marker swaps for the × without
reflowing the row. The card keeps the row as a `role="button"`: pointerdown
and keydown on the × stop propagation so it never selects the card, keyboard
Enter on the × doesn't trigger card selection, and pointerdown never starts a
drag.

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
  surface rather than through one extracted primitive.
- The 2026-12-10 unified nav-strip decision stays: no persistent inline × on
  every tab; this note supersedes that note's close-affordance consequence.
