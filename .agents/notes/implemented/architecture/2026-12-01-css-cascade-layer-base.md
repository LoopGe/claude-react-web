# Agent Note: a `base` cascade layer root-cures the sheet-order override trap

Status: implemented

## Problem

Shared anatomy primitives (`.tool-card` chrome in utilities.css, `.pill` /
`.tool-result-details` / `.tool-result-summary` in messages.css) load AFTER the
sheets that carry per-card semantic overrides (chat.css). At equal specificity
the later base rule won, so an early single-class override silently lost:
`.recap-details { margin-top: 0 }` and `.tool-card-recap { margin-top: 0 }` both
had no effect until rewritten as two-class selectors. The workaround (raise
specificity per override) treats the symptom and must be remembered every time;
the trap reappeared twice in one day (recap fold margin, recap row margin).

## Decision

Introduce ONE named cascade layer, `base`, declared first in index.css
(`@layer base;`). Wrap the shared anatomy primitive blocks in `@layer base { … }`
inside their existing files. Everything else stays UNLAYERED, and unlayered
styles beat layered styles regardless of source order or equal specificity — so
any per-card semantic override, in any sheet, in any order, now beats the base
primitive with a plain single class.

Wrapped set (the "base" side of every equal-specificity cross-sheet conflict):
utilities.css `.tool-card` … `.tool-card-body` chrome; messages.css `.pill` /
`.pill--bar` and the `.tool-result-details` / `.tool-result-summary` fold family.
The recap overrides were simplified back to single classes as the proof.

## Constraints that shaped the design

- **Not `@import … layer()`.** pill-anatomy / focus-indicator read the sheet order
  from index.css with a regex on `@import './x.css';`; a layer suffix breaks it.
  Imports stay plain; layering is per-block inside files.
- **Files are role-mixed**, so per-FILE layering cannot separate base from
  override; per-BLOCK wrapping of just the primitives is the minimal root cure.
- **`parseBlocks` (contrast-test-utils) hid nested rules**: it attributed an
  `@layer` body to the opener, which would have blinded every guard that pins a
  base primitive. It now DESCENDS `@layer` (recurses into the body) while keeping
  `@media`'s historical attribution; `leafRules` / `standaloneRuleBodies` already
  handled nesting.

## Alternatives considered

- **Per-override specificity bumps** (the status quo ante): symptom-level, must be
  repeated per case, and the comments rot. Rejected.
- **Reorder imports / split base into an early file**: moves the trap rather than
  removing it; any future late base re-introduces it. Rejected.
- **Full role-based relayer of every sheet**: larger blast radius and a audit of
  every intentional order-dependent conflict; unnecessary because layering just
  the base primitives already root-cures the class (the base side of every such
  conflict IS a shared primitive). Rejected as over-scope.
- **A pin test flagging early-single-class vs late-base redeclaration**: catches
  but does not cure; kept as a possible future guard, not built.

## Why the flip set is exactly the intended fixes

Two directions must be audited, not one:

- **Unlayered override vs layered base** (the cure): semantic pill/button members
  carry ONLY colour/background/text-case deltas by convention (pill-anatomy /
  card-btn-anatomy pin that), so they never redeclare a base geometry property —
  layering the base cannot flip them. The early single-class rules that redeclare
  a layered base property on a co-occurring element are the recap overrides, the
  intended cure. Skins (`[data-skin] …`) and theme tokens stay unlayered and keep
  beating the base.
- **Layered rule vs unlayered base** (the regression risk): a rule INSIDE the layer
  that overrides a DIFFERENT, unlayered base loses regardless of specificity. The
  first pass wrapped `.tool-result-details[data-state="open"] .tool-input` (a reset
  of the unlayered `.tool-input` base) and silently lost it — caught in review and
  moved back OUT of the layer. Any contextual reset whose target base is unlayered
  must stay unlayered; only true primitives belong in `base`.

Partially supersedes the load-order rationale of
[message-pill-unification](../simplification/2026-11-28-message-pill-unification.md):
its "a base-declared ground would repaint chat.css members" constraint is now
structurally impossible (base is layered), though its anatomy split still stands.

## Consequences

- The load-order constraint documented for the pill base ("a base-declared
  background would repaint chat.css members") is now structurally impossible;
  the base may declare grounds safely in future.
- `parseBlocks` sees base primitives as their own blocks again (descended), so
  existing guards keep pinning them; a future `@layer` wrapper is transparent to
  the suite.
- Verified: 303 styles/component tests green; live browser shows recap row and
  fold margins at the family 12px/0 with SINGLE-class overrides, pill geometry
  intact, and dark/light/glass/brutalist skins still overriding the base.