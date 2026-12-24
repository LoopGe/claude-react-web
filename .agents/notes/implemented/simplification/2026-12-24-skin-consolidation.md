# Agent Note: Consolidate six skins into Default and Material

Status: implemented

## Problem

The appearance system offered six skins — `default`, `glow`, `anthropic`, `hc`, `soft-hc` and `brutalist` — and each one carried its own token block, component overrides, i18n copy, test pins and feature locks. The LiquidGlass V2 sheet alone repeated `:not([data-skin="hc"]):not([data-skin="soft-hc"]):not([data-skin="brutalist"])` on every rule (~1,190 occurrences), `brutalist.css` was a separate 370-line language, `brand-fonts.css` existed only for the Anthropic typeface pairing, and `tokens.css` carried ~900 lines of per-skin blocks. A Material Design 3 skin was about to be added on top of that matrix, which would have multiplied the branch count and the regression surface again.

## Decision

The skin set is now exactly two: `default` (the LiquidGlass look) and `material` (Material Design 3 — its token layer, generated tones and contrast setting shipped in the [Material 3 skin note](../feature/2026-12-25-material3-skin.md)). `Skin` is `'default' | 'material'`; `getStoredSkin()` accepts only those two and falls back to `default` for unknown or retired values (no migration table).

Retired with no replacement skin:

- `glow`, `anthropic`, `hc`, `soft-hc`, `brutalist` were removed from the token sheet, the component sheets, the i18n dictionaries, the Appearance panel, the tests and the decision docs.
- `brutalist.css`, `brand-fonts.css` (Poppins/Lora were only referenced by the Anthropic skin) and their structural tests were deleted; `index.css` no longer imports them, and the `--font-head` fallback in `layout.css` became `--font-sans`.
- The accent/background lock helpers (`isAccentLocked` / `isBackgroundLocked`) and their UI branches were removed: both remaining skins use the global accent picker (Material derives its tonal palette from it) and both support the global background feature. The `TodoChecklist` `skin` prop and square-checkbox branch existed only for `hc`; it was removed along with the `skin` prop plumbing through `ChatPanel` → `Chat` → `SessionBottomCards`.
- `glass-v2.css` (and the V2 rules shared with `side-panel.css` and `chat.css`) lost its three-skin exclusion prefix; V2 rules are now plain `:root`-scoped rules for the default skin. The material skin will ship its own token layer and material sheet instead of opting out of each V2 rule.
- Unused effect tokens (`--accent-glow`, `--dot-glow`, `--focus-glow`) were dropped; `--surface-gradient` stays because `layout.css` and `setup-page.css` still consume it.
- Contract tests were narrowed, not deleted where they still guard live code: `theme.test.ts` pins the two-skin union and fallback, `design-language.test.ts`/`glass-v2.test.ts` pin the unscoped V2 sheet, `status-ink-contrast.test.ts` names only `:root` and `[data-theme="light"]`, and `focus-indicator.test.ts` tracks the current stylesheet load order.

High contrast remains a requirement, but as a setting rather than a skin: the Material skin's contrast level (standard / medium / high) covers the accessibility role `hc` and `soft-hc` played, alongside the existing `prefers-reduced-transparency` / `prefers-reduced-motion` handling. The setting is implemented in the [Material 3 skin note](../feature/2026-12-25-material3-skin.md).

## Deferred

- Any accent/background lock semantics are gone; if a future skin needs brand-locked colours, reintroduce the gate deliberately rather than as a list of retired skin names.
- Material-specific interaction vocabulary beyond the token sheet (ripple / state layers, full M3 component set) is future work; the skin keeps the existing widgets.

## Alternatives considered

**Keep the six skins and bolt Material on as a seventh.** Rejected: the V2 exclusion list, per-skin token blocks and lock helpers are the main maintenance tax, and the Material skin would have needed the same three-skin exclusion treatment on every rule it did not want to inherit.

**Migrate stored skin values to the closest survivor.** Rejected: the user chose no migration table. Falling back to `default` for unknown values is validation at the storage boundary, not a behaviour migration; it also means a stale localStorage value can never select a skin without CSS.

**Keep `hc` / `soft-hc` as separate skins for accessibility.** Rejected: high contrast fits naturally into Material 3's contrast levels and the existing appearance settings, and keeping two skins would keep the three-exclusion V2 prefix and the skin matrix alive for exactly the feature that can be expressed as a setting.

**Keep `brand-fonts.css` for future branded skins.** Rejected: it was referenced only by the Anthropic skin; deleting it also removed a render-blocking font dependency and 182 lines of `@font-face` assets. A future skin that wants a typeface can reintroduce self-hosted faces then.

**Delete `--surface-gradient` with the other glow-effect tokens.** Rejected: it is still read by `layout.css` and `setup-page.css`; removing it would change those declarations from an inert `none` to an invalid value.

## Consequences

- `claude-react-web:skin` values other than `default`/`material` now resolve to `default`; existing users on a retired skin silently get the default look on next load. Accent and background preferences are untouched and now apply on every skin.
- High-contrast rendering moved from dedicated skins to the material contrast setting; the intervening gap is closed by the [Material 3 skin](../feature/2026-12-25-material3-skin.md).
- The V2 sheet is simpler to read and extend, and the registry/doc contract no longer has to repeat three exclusions. The material skin must be loaded after `glass-v2.css` and own its own scope; `design-language.registry.ts` still lists `appearance-skin-card` as the skin-choice paper surface.
- Older notes that describe the retired skins are partially superseded by this one: [LiquidGlass V2](../architecture/2026-12-10-liquid-glass-v2-material.md), [message-card bands](../bug-fix/2026-11-29-message-card-bands.md) and [three-mode transparency](../feature/2026-11-16-three-mode-transparency.md). Their mechanisms remain current; the per-skin details no longer apply.

## Related

- [LiquidGlass V2 material layer](../architecture/2026-12-10-liquid-glass-v2-material.md) — the default skin's material sheet whose exclusions this note removes.
- [Message card bands](../bug-fix/2026-11-29-message-card-bands.md) — the band tokens still live, now over the two remaining theme contexts.
- [Three-mode transparency](../feature/2026-11-16-three-mode-transparency.md) — unchanged mechanism, now scoped to the surviving skins.
