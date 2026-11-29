# Agent Note: Card-button ghost tier unification (.icon-btn / .action-btn)

Status: implemented

## Problem

Every in-card action button had grown its own geometry: four "copy" affordances in four dialects (26×26 ghost on tool cards, 26×26 borderless in TasksPanel, a bordered text chip in code fences, a pill in the copyable path chip), the background verb as a fifth, and hover semantics scattered across five grounds (`--bg`, `--bg-elev`, `--btn-hover-bg`, `--danger`, none) — three of them NOT the system's button-hover token. Two buttons carried bespoke `:focus-visible` outlines next to the app-wide ring; none had the `.btn` family's press feedback. Sizes ran 26/24/22/auto, cluster gaps 6/8. Placement broke one rule outright: the open-in-preview eye sat inside the title flow (left) and "Review permission" floated after the chips, while copy/background/status rode the right-aligned `.tool-card-actions` cluster — actions appeared on both edges of the same row.

## Decision

Two anatomy bases in controls.css, composed in the DOM like the pill tiers, plus a placement rule:

- **`.icon-btn`** — the 26×26 ghost square; archetype is the ORIGINAL `.tool-copy-btn` (the UI the user endorsed): transparent ground at rest with a 1px TRANSPARENT border reserved (hover never nudges the glyph), `--fg-muted`, hover = the original **triad**: a dark `--bg` ground, the reserved border revealed as `--border`, lifted ink. `.copied` is INK ONLY (`--ok-text`, no ground). Members: `tool-copy-btn` (styling empty, hook kept), `tasks-panel-icon-btn`, `tasks-row-stop` (keeps its danger solid-invert hover as the destructive semantic), `tool-card-filepath-open`.
- **`.action-btn`** — the labeled-capsule tier: padding-sized, `--radius-pill`, no fixed height. After two rejected box experiments (a 22px slab, then 26px to "match" the icons) and the terminal outcome below, it survives for exactly one member: the code-fence Copy button. Shape follows content — text capsule = pill (like `.tool-status`), bare icon = xs square (`.icon-btn`).
- **Terminal outcome of the verb (third follow-up): icon-only.** The background verb dropped its label and moved onto `.icon-btn` — the copy button's literal twin (same 26×26 ghost, same hover triad, 14px glyph); the words live in HoverHint + aria-label. The running/done/failed status labels were dropped the same way, collapsing the badge to the ONE 18px dot-circle inside a 26px transparent LAYOUT slot (`.tool-status-slot`): the cluster's children then occupy identical boxes and the uniform `--gap-actions` finally reads as uniform VISUAL spacing (the pre-slot badge box was 18px against the buttons' 26px — the gap arithmetic the user kept pointing at). The 479/590px dense-collapse tiers that used to hide those labels are deleted — a label that exists only at wide widths is itself shape drift. The base needs `padding: 0` explicitly: the failed chip is a BUTTON (jump affordance) and with the label-era padding gone the UA's default padding squashed the icon inside the fixed 18px box — the bug reported as "failed 胶囊图标大小出问题".
- **`.icon-btn-sm` / `.action-btn-sm`** — compact bar-mounted tiers (auto height, 1px padding): the code-fence copy/wrap buttons keep their original metrics; a 22px pill inside a thin bar read heavy.
- **Placement:** every card action rides the right-aligned `.tool-card-actions` cluster. The preview eye left the title — `ToolCard` gained a `preview?: { path; params? }` prop rendering `PreviewOpenButton` (self-gating on the resource-link context; consumers pass it unconditionally). "Review permission" moved into the cluster but stayed a filled warn CTA — it is deliberately NOT a ghost member.
- **Spacing:** one `--gap-actions` (6px — ghost boxes inflate perceived spacing) for both button clusters (`.tool-card-actions`, `.code-block-actions`); chip/metadata rows stay on `--space-2` (`.perm-summary` moved 6→8 to join them).
- **Focus:** the global `:focus-visible` ring owns the family; both bespoke outlines were deleted. Press feedback (`scale(--motion-scale-press)`) matches `.btn`.

## Mid-course correction (what "unified" does NOT mean)

The first cut replaced the prototypes' `--bg` hover with the system token `--btn-hover-bg`, gave `.copied` a soft ok ground, and folded the filled `tool-card-perm-reopen` pill into the action tier for uniform geometry. Reviewed against the live look it was **heavier than what it replaced** — the user's call: "the previous copy button UI was good; align to it." The whole family therefore defers to the original quiet-ghost language: recessive dark-ground hover with a hairline reveal, ink-only copied state, filled CTAs excluded, bar-mounted controls kept compact. Token purity loses to perceived weight here: `--bg` IS the wrong token by taxonomy (it is the page ground, not a button-hover token) and the RIGHT one by outcome; `card-btn-anatomy.test.ts` pins the triad so it cannot "helpfully" migrate to `--btn-hover-bg` later.

## Follow-up (2026-11-30): the chrome goes permanently icon-only

The unification left two text labels in the card header: the background verb ("background") and the status badge ("running" / "done" / "failed"). Both were width-dependent — a 479px container tier (utilities.css) collapsed the tool-card labels, a 590px tier (chat.css) collapsed the subagent background label. The user's call: remove the text permanently, at every width.

- **Background verb → `.icon-btn`.** With no label it is an icon button, so it left the `.action-btn` text tier for the `.icon-btn` 26×26 ghost square — `icon-btn tool-card-bg-btn`, a 14px arrow, zero member rules: now the copy button's LITERAL twin, not just its hover twin. Meaning rides the HoverHint + aria-label.
- **Status badge → permanent dot.** `ToolStatusBadge` dropped its label span and the `compact` prop (the prop's only job was toggling that label); the former `.tool-status-compact` 18×18 geometry is now the `.tool-status` base for every surface. `ToolGroupCard`'s hand-built running/failed group badges lost their `.tool-status-label` spans too. The state reads from glyph + colour; the word stays in the aria-label + HoverHint. `.tool-status-label` / `.tool-status-compact` are deleted.
- **Dead tiers deleted.** Both container queries (479px / 590px) existed only to hide these labels — removed, along with the `tool-card-filepath.test.ts` pins that asserted them. `card-btn-anatomy.test.ts` moves `tool-card-bg-btn` to ICON_MEMBERS; the e2e layout spec drops its vacuous label-hidden assertions.

Accepted delta: the header is quieter and narrower at ALL widths (the labels used to show above the tiers); discoverability leans on hover/aria instead of visible text. The 18×18 dot and 26×26 icon square are the established dense-row geometries promoted to permanent — no new geometry invented.

## Follow-up (2026-11-30): the wrap toggle loses its resting hairline

The user flagged the file-preview wrap toggle as inconsistent with its
neighbours ("UI和其他按钮不一致"). It was the tier's LAST member with an
always-visible border: `.code-block-wrap { border-color }` plus a pressed
border mix — exactly the "bordered at rest reads as a state capsule"
pattern the background verb's outline was dropped for. Both border
declarations are gone; the member's ONLY rule is now the pressed ink
(`.icon-btn.code-block-wrap[aria-pressed='true'] { color }`, still 0,3,0
so hover cannot mute a pressed toggle). Rest = borderless ghost like
every sibling; wrap ON reads from the accent glyph alone. Deleting the
button outright was the user's other option — kept instead, since
horizontal scroll for long lines is a real reading mode; only the chrome
changed. The anatomy pin now asserts exactly one member rule carrying
exactly the color delta. (The "Accepted visual deltas" line below still
describes the pre-follow-up state of the wrap hairline.)

Second round (same day): the user then flagged the remaining two deltas
against Copy — height mismatch and Copy's hover-only visibility.

- **Height:** `.icon-btn-sm` had no `line-height`, so the icon-only
  button's box was the glyph's intrinsic 14px + padding while the text
  sibling's was its 11px `line-height:1` line + padding (~3px taller).
  The tier now declares `line-height: 1` and sizes its glyph `1em`
  (`.icon-btn-sm > svg`), so both buttons ride the SAME line box at every
  `--fs-scale` — measured equal (14.33px) in the browser. Base-tier
  change, not a member delta: any future sm icon toggle inherits it.
- **Copy always visible:** `.code-block-copy`'s opacity-0 hover reveal +
  bar hairline (the tier's last member rules besides stop's danger hover)
  are deleted — the user's call: an action that hides until touch reads
  inconsistent next to the always-visible wrap toggle. Copy is now a
  zero-rule member like the background verb. The keyboard
  `:focus-within` reveal went with it (nothing left to reveal). Both
  Markdown code fences and the file preview share the class, so both
  surfaces changed together.

## Follow-up (2026-11-30): the TasksPanel row joins the tier

The user flagged the TasksPanel output toggle ("Show/Hide output" text
button) as inconsistent with the icon actions beside it. All four row-end
controls are now `.icon-btn` members:

- `tasks-row-output-toggle` / `tasks-row-result-toggle` — text labels ->
  a 12px `IconChevronsUpDown` glyph; meaning rides HoverHint ("Watch
  output" while running, "Show/Hide output" otherwise) + aria-label, and
  the expanded state rides `aria-pressed` with the wrap toggle's exact
  pressed-ink delta (`[aria-pressed='true'] { color: var(--accent-text) }`,
  0,3,0 so hover cannot mute an open toggle). Their bespoke 24px
  borderless-text anatomy is deleted.
- `tasks-row-open` / `tasks-row-view` — the last two hand-rolled 24x24
  ghost squares in the panel became pure hooks (zero member rules), so
  the whole cluster shares one 26x26 geometry and the base hover triad
  (their old `--btn-hover-bg` hover was the pre-unification dialect).

`card-btn-anatomy.test.ts` ICON_MEMBERS gains all four. Same change,
same row: the elapsed readout moved from a fixed right-side slot into
the meta line (`shell · 21s`), and the expanded output/result bodies
moved out of `.tasks-row-main` into a second row lane spanning the
row's full inner width (they were boxed ~80px short of the right edge);
both output bodies attach the shared overlay scrollbar instead of the
native one.

## Alternatives considered

- **`--btn-hover-bg` hover + grounded copied state** — built, looked heavy next to the status pills, reverted (see above). Recorded because the token-consistency argument will resurface.
- **Unify onto `.btn-icon`** (the filled 34×30 header tier). Rejected: in-card actions compete with the just-unified pill row for attention; the ghost tier is the card's correct register. `.btn-icon` stays for header chrome/dialogs.
- **Folding `tool-card-perm-reopen` into `.action-btn`.** Rejected: flattening a filled warn CTA into the ghost family erased its urgency — placement unified, appearance kept.
- **One size for all text actions (22px).** Rejected: the code-bar copy/wrap pair originally ran ~18px; the sm modifiers preserve the originals instead of re-growing bar buttons.
- **Grouped selectors without DOM bases.** Same rejection as the pill round — invisible anatomy, no self-describing composition for new sites.

## Consequences

- **Bought:** one anatomy per tier in one file; six render sites total (two are shared components); hover/focus/press behavior identical everywhere; every card action now reads from the right edge, which the truncation contract (title shrinks, cluster is the fixed anchor) now pins against `.icon-btn` instead of a member's `flex: 0 0 auto`; cluster gap is one token.
- **Accepted visual deltas:** stop button 24→26 (larger hit target); preview eye compact-padding → 26×26 box (glyph unchanged, moved to the right edge); TasksPanel toolbar icons `--fg` → `--fg-muted`; the background verb lost its always-visible outline in the follow-up (rest = quiet text + arrow, the box girds on hover — the same triad as the copy button); fence copy hover `--bg-elev` → `--bg` + hairline; fence wrap hover keeps the always-visible bar hairline via its member `border-color`; cluster gaps 8→6 (cards), chip row gap 6→8 (permissions summary); press scale + global ring everywhere.
- **Test surface:** `card-btn-anatomy.test.ts` (bases, member-anatomy ban incl. `outline`, hover triad, sm tiers, gap tokens, placement guard, DOM-composition source scan); `tool-card-filepath.test.ts` re-pointed at the new anchors; `shared.test.tsx` now exercises `PreviewOpenButton` beside `FilePathTitle`, mirroring the real card structure.

## Related

- [Message-card pill unification](2026-11-28-message-pill-unification.md) — same mechanism (DOM-composed bases + semantic hooks + pin + source scan); its `--btn-hover-bg` chip hover stays valid for PILLS, which sit on card grounds, not for the ghost button tier.
