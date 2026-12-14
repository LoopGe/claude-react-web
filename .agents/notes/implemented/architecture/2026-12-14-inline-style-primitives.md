# Agent Note: Inline styles move to u-* primitives and component classes

Status: implemented

## Problem

Components carried about 300 `style={{ … }}` objects, most of them all-literal
(`gap: 8`, `marginTop: 6`, `color: 'var(--fg-muted)'`), plus whole
`const styles: Record<string, CSSProperties>` sheets in `SetupPage.tsx` and
`SetupWebImport.tsx`. They bypassed every stylesheet contract: pixel literals
instead of `--space-*`, near-duplicate values (dialog bodies capped at 60 / 62
/ 65 / 68vh, close buttons at `2px 10px` beside `.btn-sm`'s `2px 8px`), scroll
boxes the scrollbar-coverage guard never saw, and skins that could not reach
them because inline specificity beats any rule.

## Decision

- `src/styles/primitives.css` holds single-purpose `u-*` classes (display/flex,
  `u-gap-*`, `u-mt-*`/`u-mb-*`, `u-fs-*`, ink colours, `u-break-anywhere`, …).
  Every value is a token; the scale names mirror the token names
  (`u-gap-2-5` = `var(--space-2-5)`). The sheet is imported last in
  `index.css` so a primitive wins a same-specificity tie with a component
  class on the same element, as the inline style did.
- A look that recurs or has more than layout in it gets a named component
  class in the sheet that owns the area: `.modal-scroll-body` and
  `.modal-size-sm`/`-md` (messages.css), `.settings-pill`, `.settings-loading`,
  `.settings-card--warn`/`--invalid` (utilities.css), `.resume-row*`
  (overlays.css), `.setup-*` wizard parts (setup-page.css), `.error-fallback*`
  and `.crash-*` (layout.css).
- Button overrides collapse onto the existing size steps: inline paddings on
  `.btn` became `.btn-sm` / `.btn-xs`; the wizard's hand-rolled buttons are
  `.btn` / `.btn-primary` plus `.setup-btn` for the 44px height.
- `style` stays only for runtime values (measured widths, drag positions,
  custom properties fed from state). `inline-style-literals.test.ts` fails on
  any all-literal `style={{ … }}` in `src/**/*.tsx`.
- Scroll boxes that moved into CSS are classified for the overlay-scrollbar
  guard: `.modal-scroll-body` is overlay-wired in all four hosts,
  `.error-fallback-message` rides `os-hidden`, `.crash-log` keeps the native
  bar because the crash screen is hook-free by design.

## Alternatives considered

**Named component classes only (no primitives).** Matches the codebase's
semantic naming, but most of the inline objects were one-off flex/gap/margin
glue; naming each one would have added roughly a hundred classes that each
say `display: flex; gap: var(--space-2)`.

**Keep inline styles but feed them tokens (`gap: 'var(--space-2)'`).** Fixes
the literals but leaves skins unable to override them and keeps scroll boxes
invisible to the scrollbar guard.

**`!important` primitives (Tailwind's `important` mode).** Would make
primitives beat higher-specificity descendant rules too, but the design
language forbids `!important` and sheet order already reproduces the
inline-style outcome for every converted element.

## Consequences

- Small visual unifications: MCP / plugin-install dialogs share one 65vh body
  and one 560px card (were 520–640px, 60–68vh); close buttons use `.btn-sm`;
  3px gaps/nudges round to the 2/4px steps; the wizard buttons take the V2
  `.btn` material; the crash icon is `--fs-lg` (was 18px).
- The subagent transcript dialog now opens at `min(860px, 92vw)`. Its old
  inline `maxWidth: 860` never applied (the `.modal` width of 680px capped
  it); `.subagent-transcript-card` sets the width it meant.
- A primitive can still lose to a higher-specificity descendant rule
  (`.modal-footer .hint`) that an inline style used to beat; such a pairing
  needs a component class instead.
- Component tests assert classes, not `element.style`, because happy-dom
  does not load the stylesheets.
