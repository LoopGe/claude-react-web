# Agent Note: Command palette redesign — navigation-first Ctrl+K

Status: implemented

## Problem

Ctrl+K was a flat utility list: ~20 command rows (shortcut reference) came
first, then every session, then async full-text message hits — no categories,
no icons, no recency ordering, and every session unreachable without scrolling
past the command block. The reference product's search dialog is
navigation-first instead: a search field with a magnifier and close X, a row of
filter chips, a short "Quick actions" block with shortcut hints and an Enter
affordance on the selected row, and a "recent conversations" block with
conversation icons and right-aligned clock timestamps.

## Decision

### Entry points

Ctrl+K (and, in the desktop app, the same registered shortcut) plus a
right-aligned magnifier button on the sidebar's brand row. The brand row no
longer carries a session-filter input: the palette is the single search
surface, and its Conversations section keeps that filter's matching
(title, cwd) with the full session id in each row's extra `search` text.

### Search field + filter chips

The palette opens with a composed search field (magnifier in the field, close X
beside it) and a chip row: `All / Commands / Conversations / Messages`. The
reference's library/artifact chips have no counterpart here; Commands and
Messages are the two searchable categories this product has. Chips are
`aria-pressed` toggle buttons in a `role="group"` — they filter, they are not
tab-panel tabs.

### Idle All = curated quick actions + recent conversations

`Shortcut.palettePrimary` marks the curated idle set — New session, Resume
session, Keyboard shortcuts. Plugin-contributed commands are always visible on
the root surface (installing a plugin is an explicit opt-in). The full command
set stays one chip (Commands) or one query away, and the shortcuts help modal
remains the exhaustive reference.

Conversations are recency-sorted (`lastActivityAt ?? createdAt`), show the cwd
as a second muted line, and render an absolute compact timestamp built by
`formatCompactTimestamp` — time-only for today, month/day + time earlier this
year, full date + time beyond. Every session is listed, side chats included:
the pre-refactor palette listed them, and filtering them out would drop a jump
path.

Message hits are unchanged in behavior (server search, ≥2 characters) but are
gated to the All/Messages filters so a Commands-only view never pays for a
search request. Rows show session title, snippet, match count, and time.

### Row anatomy

Commands render a bare ⌘ glyph, conversations an accent-tinted circular bubble,
message hits a neutral circular bubble (`--radius-circle`, not the pill token —
the pill collapses to 0 in the high-contrast skin, which must stay circular).
The right edge reserves a slot for the Enter affordance; only the active row
reveals it, so metadata columns never shift while the selection moves. Section
labels flip from the idle names ("Quick actions", "Recent conversations") to
result names ("Commands", "Conversations") once a query or a non-All filter is
active.

### Keyboard and focus

Arrow/Enter navigation stays on `useListSelection`. Option rows are
`tabIndex={-1}` and the roving selection rides the input's
`aria-activedescendant`, so Tab reaches the close button and the filter chips
and wraps through the Overlay focus trap. That exposed a trap bug: `button`
elements match the trap's selector but a `tabindex="-1"` button can never be a
Tab target, so it must not define the wrap boundary — `useFocusTrap` now skips
`tabIndex < 0` elements (pinned in `useFocusTrap.test.tsx`). The composed
search field paints the focus affordance (accent border + 1px halo) and the
inner input suppresses the global ring; the focus-indicator pin allows the
border companion for `.palette-input`.

Sizing: 640px wide / 620px capped (the reference is a wide dialog), and the
backdrop is `align-items: flex-start` so a content-sized palette does not
stretch to the cap on empty states (e.g. Messages before a query).

### Shared palette classes

`.palette-input` / `.palette-list` / `.palette-item` / `.palette-section-label`
remain the family contract shared with InputHistoryPanel and
ResumeSessionDialog. The section labels lose their uppercase casing and rows
tighten from 9px to 7px vertical padding for all three consumers — deliberate
family consistency, not a palette-only restyle.

## Alternatives considered

- **Keep every command in the idle list (status quo).** It turns the palette
  into a shortcut reference and pushes recent conversations below the fold,
  which is exactly the problem the reference layout solves. The full list stays
  one chip/query away and the shortcuts modal still lists everything.
- **Cap "recent conversations" at N entries.** A hidden limit strands older
  sessions behind typing; recency sorting plus fuzzy search already covers
  them. All sessions render, scrollable.
- **Exclude side chats from conversations.** Cleaner list, but the
  pre-refactor palette listed every session; removing a jump path was not part
  of the redesign.
- **Per-command icons.** `Shortcut` carries no icon metadata; mapping
  label keywords to glyphs would be a guessing heuristic. One honest generic
  glyph beats invented differentiation.
- **Reuse a transcript pill tier for the filter chips.** `.pill` / `.pill--bar`
  / `.chip-inline` are message-card metadata anatomy (mono, 2xs, hairline
  border); the filter chips are a different control with their own geometry.

## Consequences

- The idle surface is short and navigation-first; conversations are reachable
  without scrolling past every command, and timestamps make recency legible.
- A non-primary command is not visible on open — discoverability relies on the
  Commands chip, typing, and the shortcuts help modal. This is the intended
  trade, not an oversight.
- The section-label casing and row density change for InputHistoryPanel and
  ResumeSessionDialog too (shared classes).
- `formatCompactTimestamp` uses absolute clock times, not relative wording:
  a list of long-lived conversations scans better with stable values.
- Pins: `CommandPalette.test.tsx` (idle layout, full-set search, id-fragment
  matching, chips, Messages hint), `useFocusTrap.test.tsx` (tabindex −1 wrap),
  `format.test.ts` (compact timestamp ladder), `focus-indicator.test.ts`
  (border companion), the brand-row entry-point test in
  `App.default-session.test.tsx`, and its terminal-palette tests, which now
  type a query before asserting a non-primary command row.