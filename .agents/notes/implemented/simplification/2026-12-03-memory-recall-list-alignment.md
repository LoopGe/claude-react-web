# Agent Note: memory-recall entries ride the list rung, not nested cards

Status: implemented

## Problem

The `system/memory_recall` card moved onto ToolCard chrome on 2026-11-30 but
kept its original inner entries: each memory was a bordered, filled sub-card
(`--bg-elev-2`, `--radius-md`, 4px/6px padding, 4px gaps) inside the card
body, and its "+N more" control was a bare mono text link.

Seen against the rest of the transcript card family, both were outliers:

- **A card inside a card.** The body is already a surface; wrapping each row
  in another bordered/filled box adds a containment layer every sibling list
  avoids. FindingsCard rows (`finding-row`) and TurnChangesCard rows are
  hairline-separated rows on the card ground with no per-row border or fill;
  TodoCard body lists carry no chrome at all. Measured live: body padding
  8px/10px around rows with 4px/6px inner padding also double-inset the text —
  row names sat 16px in from the card edge where the body's own content edge
  is 10px.
- **A fold control with no family idiom.** Every other fold in the card
  family is either the header-row chevron (ToolGroupCard) or a list-foot
  toggle (TurnChangesCard: full-width, hairline-top, hover wash,
  "Show all N"/"Show fewer"), plus the prose pill in FoldableBody. The
  memory toggle was the only bare, mono, left-aligned text link — and the
  only list fold that changed height with no animation, so the transcript's
  bottom-follow jumped. Its threshold was also incoherent: it folded past 4
  entries but showed only 3.

## Decision

- **Rows ride the hairline rung.** The card body carries zero padding; each
  entry is a full-bleed row (`padding: var(--space-2) var(--space-2-5)`)
  with a 1px `--border` hairline between rows, no border, fill or radius.
  Row text sits on the body's 10px content edge (the header icon column's
  inset), no longer double-inset. Content-bearing entries (synthesized
  summaries, organization URLs) keep their Markdown body in the same row;
  file-backed entries stay filename + scope badge with the full path on
  hover.
- **The fold is a list-foot toggle.** A full-width button under the rows
  (hairline-top, centred, 32px min height, body face at `--fs-sm`, muted
  ink, one hover/active wash), with an `aria-hidden` chevron that rotates
  180° over 150ms (no transition under reduced motion). `aria-expanded` +
  `aria-controls` point at the `AnimatedCollapse` content box. Its focus
  ring is drawn inset (`outline-offset: -2px`): the edge-to-edge footer sits
  under the card's `overflow: hidden`, which clips the global offset ring on
  three sides, so the inset ring is the only way the whole ring paints.
- **The tail is an animated fold, TurnChangesCard's shape.** First 4 rows
  are static; `>4` entries fold. The tail mounts on the first expand and
  unmounts after the close tween (`unmountOnExit=false` keeps the 0px pin,
  so a second open still tweens). The outer `role="list"` plus two
  `role="presentation"` uls keep one logical list across the fold — each row
  carries `role="listitem"` explicitly, because presentational roles are
  inherited by implicit child roles and without it the outer list would
  expose no items — and the mounted tail is `inert` while closed. Only the
  head list sheds its first row's top divider; every tail row keeps one, so
  the seam between the fourth and fifth row reads like every other.
- **Copy states the action and the total.** `memory.more` becomes
  `memory.showAll` ("Show all {count}" / "展开全部 {count} 条"), and the
  expanded state reads "Show fewer" / "收起".

The redesign was checked against Hallmark's gates as an audit lens (its
Floor 4 bans a card inside a card; 72 flags the cramped filled box; 26/27
require focus and reduced-motion states; craft §3's surface ladder reads
whitespace → hairline → well → card). Its page-level rules (stamp, tokens,
type scale) do not apply: this is an existing app with its own system.

Deliberate project-side deviations from Hallmark, kept for system
consistency: rotated chevron timing stays the app's 150ms; the fold runs on
`AnimatedCollapse` at the family's 240ms, not the skill's 420ms; filename
text stays mono (the transcript's established path idiom, like
`turn-changes-path`); `HoverHint` keeps the app's 200ms delay rather than
the skill's 800–1000ms.

## Alternatives considered

**Keep the sub-cards and only loosen the rhythm** (gap 4→8px, padding
6/10px). Minimal, but it still reads as a card inside a card and leaves the
double inset; rejected.

**Centred accent pill toggle** (FoldableBody's `.fold-toggle`). The accent
is a signal; a system card with no action of its own should not add accent
footprint, and the list-foot toggle already exists in the family. Rejected.

**Fold the whole card instead of the list tail.** It would hide the
card's one idea ("what was recalled") behind a click; the header already
answers it, the rows are the answer. Rejected.

## Consequences

- `.memory-recall-entry` no longer paints a card: it left the radius-role
  table's `card` set (rows carry no radius), and `MessageList.test.tsx` now
  pins 4 visible rows, the `aria-controls` target, the animated tail mount
  and the new labels. The old `.msg`-era "unchanged" sentence in the
  2026-11-30 system-card note now points here.
- The visual language matches findings/turn-changes lists; the toggle gains
  hover/active states, an inset focus ring (the global offset ring is
  clipped on a full-bleed footer) and a reduced-motion fallback.
- Rendering rows as plain list items means the scope badge is the only
  per-row capsule; the mode chip remains the header's one chip.
- The fold's threshold and peek are now one number (4). No server, wire or
  i18n-shape change beyond the two transcript keys.

## Related

- [System cards ride ToolCard](2026-11-30-system-card-toolcard-unification.md) — the migration this note refines.
- [Message pill unification](2026-11-28-message-pill-unification.md) — the scope badge's anatomy tier.
- [Radius role unification](2026-11-29-radius-role-unification.md) — the table entry removed here.
