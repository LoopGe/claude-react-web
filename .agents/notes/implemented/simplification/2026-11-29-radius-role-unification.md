# Agent Note: Border-radius role table (surface unification)

Status: implemented

## Problem

The `--radius-*` scale landed in the 2026-08/10 codemod passes as a **value-preserving** literal→token mapping (`docs/superpowers/plans/2026-10-28-brutalist-theme.md` records the snap rules; `src/styles/radius-literals.test.ts` is the floor: no stylesheet may hardcode a radius). What the codemod never did was assign the steps to **roles** — it tokenized the drift instead of resolving it. Result: 430 compliant token usages that still disagree about what a surface is. Concrete contradictions found in the 2026-11-29 survey:

- The same overlay shell carried two radii: `.panel-overlay > .panel-overlay-card` at `md` and its `.input-history-card` variant at `lg`.
- Top-level floating panels split across `md`×8 / `lg`×4 / `xl`×2; dropdown menus and popovers across `sm`×5 / `md`×6 / `lg`×2 (`.palette` lg vs the structurally identical `.cmd-picker` sm).
- In-flow cards split `sm`/`md`; form inputs drifted to `xs` away from the `.input` base at `sm`; the ghost micro-tier (`icon-btn`/`action-btn`, `xs`) was bypassed by git-panel actions at `3xs`.
- Status badges ran across four tiers (`3xs`/`xs`/`sm`/`md`) with no tier rule; the message bubbles grew per-corner tail overrides (`border-bottom-right-radius: 3xs` on `.msg.user`, mirrored on `.msg.assistant`) while `.msg` variants (compact-summary / plugin-install / refusal-fallback / suggestion) re-rounded at `sm`.

The cost: every new surface picked a size by eyeballing neighbours instead of consulting a rule, the nesting order (floating surface > card > control) was not monotonic anywhere it counted, and the survey's worst cases read as bugs rather than taste.

## Decision

One role table maps surface **kind** → scale step; `src/styles/radius-roles.test.ts` pins it by scanning every stylesheet's rules for an explicit selector table. Bigger surface ⇒ rounder; nesting descends.

| Role | Step | Covers |
| --- | --- | --- |
| sheet | `lg` (10px) | top-level floating panels: `.modal`, overlay panel shells, `.toast`, `.palette`, dialogs |
| menu | `md` (8px) | dropdowns and rich popovers: `.ctx-menu`, `.cmd-picker`, `.file-picker`, `.model-picker`, `.hover-pop`, `.plugin-popover` |
| card | `md` (8px) | in-flow content cards: `.tool-card`, `.subagent-card`, `.perm-card`, `.settings-card`, preview cards, hooks cards |
| row | `sm` (6px) | interactive rows inside a floating/panel surface: menu items, `.tasks-row`, `.search-panel-hit` |
| control | `sm` (6px) | buttons and form fields (the existing `.btn` / `.input` base tier) |
| micro | `xs` (4px) | in-card ghost buttons (the `controls.css` archetype tier) |
| badge | `xs` (4px) | small status capsules outside the `.pill` family: header/session/group badges |
| hero | `2xl` (14px) | composer and app-state cards; **`--radius-3xl` is retired from use** |
| micro-text | `3xs` (3px) | `md code`, `.crumb`, `.chip-inline` (unchanged, pill-anatomy territory) |

Three contracts beyond the size assignment, all asserted by the same test:

- **Uniform shorthand only.** A role selector may declare `border-radius` and no corner longhand — the four-equal form *is* the contract. The message bubbles' tail corners were deleted on instruction (2026-11-29 review) and the `.msg.*` variants promoted from `sm` to the card tier, so every message card is four-equal `md`; the corner ban covers **any** head addressing `.msg` (descendant or state included — `.chat-pane .msg.user { … }` fails), so a tail cannot re-enter through the descendant re-skin route this codebase demonstrably uses.
- **One shell, one radius.** Per-card radius overrides on a shared shell are banned outright (the drift sentinel deletes the `.input-history-card` line rather than re-pointing it).
- **Geometry exceptions are exact.** The mobile bottom-sheet redeclarations (`xl xl 0 0`, flush to the screen edge) are whitelisted for four named selectors, for that one value, and only inside an `@media` block — the same pair on a desktop rule is drift the test rejects.

## Deliberate boundaries (what was NOT unified)

- **The `.pill` family.** `.pill`/`.pill--bar` stay `pill`, `.chip-inline` stays `3xs` — anatomy owned by the [message-pill unification](2026-11-28-message-pill-unification.md); this pass only redirects `subagent-card-mode`/`image-preview-compressed` (sm→xs) into the badge tier.
- **Bottom-dock tucked geometry.** `.todo-panel-collapsed` / `.monitor-bar-collapsed` squared bottoms and the error-bar release are pinned by `bottom-dock.test.ts`; untouched.
- **`--run-radius`** (session-list runs at `md`) stays — it is the card tier and `drag-motion.test.ts` pins it.
- **Code-block bar tops** (`sm sm 0 0`) and the `.bash-msg-out` / `.pinned-user-message-body` attachment edges keep their intentional asymmetry — none of them is a role selector.
- **Tabs and un-enumerated capsules** (`.git-tab`, `.resource-tab`, `.question-option`, `.perm-preview`, content panes) were not part of the approved families and keep their current values; extending the table to them is a future amendment, not a violation.
- **Skins keep working untouched**: this pass only changes which token a selector names, so the `hc` / `brutalist` whole-scale zeroing (tokens.css blocks) flattens the new assignments for free. `--radius-2xl`/`3xl` keep existing in the scale for skins and future steps — retirement of 3xl is a usage rule, not a token deletion.

## Accepted visual deltas

Reviewed at the family level and approved on 2026-11-29: the transcript's most-seen surfaces (`.tool-card`, `.subagent-card`) gain +2px roundness; all floating sheets gain up to +2/+4px over the overlay panels; menus tighten or loosen by ≤2px; user/assistant bubbles lose their pointed tail corner (four-equal by explicit instruction); compact-summary/refusal/plugin-install/suggestion message cards promote `sm`→`md`; the inline-styled crash screen joins the sheet tier (`xl`→`lg`, its buttons `md`→`sm`).

## Alternatives considered

- **Semantic alias tokens** (`--radius-menu: var(--radius-md)` …). Rejected for the same reason the pill bases declare alias-free geometry: a `var()` alias freezes at the declaring element and a skin that overrides the scale token would silently stop flattening the alias unless every skin block also redeclares the aliases. With an 11-step scale the role→step mapping is small enough to live in one test table instead.
- **Collapsing the floating tiers** (menus = sheets = one step). Rejected: the whole perceptual point is the descending order sheet > menu > row > control; a single step would flatten the layering the overlay system spends shadows and backgrounds to express.
- **Majority-vote per family** (pick each family's modal value, edit the minority). Rejected: the modal values themselves were inconsistent across sibling families (cards and menus both happen to be most-populated at their drifting tiers); the table sets the tiers by nesting depth instead.
- **Documentation only, no test.** Rejected per the pill/card-btn precedent — conventions without a scan fail exactly the way the codemod-era conventions did: visibly, on every new surface.

## Consequences

- **Bought:** one rule per new surface (pick a role, not a size); the shell contradiction is structurally impossible to re-grow; message cards are uniform by test; a new selector wearing a whitelisted exemption is a table edit, i.e. a review.
- **Cost:** 56 radius declarations rewritten across 16 stylesheets (52 retokenized, 4 tail/override lines deleted — one of them replaced by a pointer comment) plus the crash screen's inline styles; the +2px transcript-card roundness and the tailless bubbles change the established feel (explicitly approved); a new sheet/menu/card/row/badge surface must land with its `radius-roles.test.ts` row — that friction is the point.
- **Known gaps:** the table asserts **enumerated** selectors — an entirely new surface passes until its row is added (the scan cannot know it is a sheet), un-enumerated drift (tabs, content panes, `.elicit-url-box`) survives, non-`.msg` descendant re-skins (`​.foo .ctx-menu { … }`) bypass the uniform check, and inline TSX `borderRadius` is scanned by nothing (only the crash screen was hand-aligned), and a `#id.msg` compound head (no separator) would slip the corner ban — none exists today. The survey lists the families if a future pass wants to extend the scan.

## Related

- [Message-pill unification](2026-11-28-message-pill-unification.md) — the capsule-anatomy tier this table deliberately excludes (and the alias-free-geometry precedent it follows).
- [Card-button ghost unification](2026-11-29-card-button-ghost-unification.md) — defines the `xs` micro tier this table adopts as its lowest control step.
