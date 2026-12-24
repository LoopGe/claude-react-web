# Agent Note: Material 3 skin with generated tonal roles

Status: implemented

## Problem

After the [skin consolidation](../simplification/2026-12-24-skin-consolidation.md) the `material` skin was only a placeholder inheriting the default LiquidGlass tokens, and the high-contrast accessibility role the retired `hc` / `soft-hc` skins played was temporarily unavailable. The "Material 3" option in the Appearance panel needed a real token layer: Material colour roles derived from the user's accent seed, M3 shape / elevation / type, no glass, and a contrast setting that covers the accessibility need.

## Decision

**Runtime colour generator — `src/utils/material-color.ts`.** Pure, DOM-free functions turn the accent seed into a tonal palette in OKLCH and emit all 32 M3 colour roles (`primary`, `on-primary`, `primary-container`, ... `inverse-primary`). `surface`, `on-surface`, `outline`, `outline-variant` and related neutrals use hue-tinted neutral palettes; tertiary rotates the seed hue; error uses a fixed red hue. Tones are picked from per-scheme tables indexed by `ContrastLevel` (`standard` / `medium` / `high`): higher levels darken light-theme inks and lighten dark-theme inks, strengthen containers/outlines, and keep the ink pairs at >= 4.5:1 (more separation at high). Tones 0 and 100 map to pure black/white (any chroma would be out of sRGB gamut); other tones reduce chroma until in gamut. Invalid seed hexes fall back to `#6750a4`.

**Token application — `src/utils/apply-theme-colors.ts`.** `applyThemeColors({ skin, accent, dark, contrast })` is shared by `useTheme` and the desktop update dialog. On the material skin it writes every `--md-sys-color-*` inline on `<html>` and points `--accent`, `--accent-strong` at `primary` and `--on-accent` at `on-primary`; on the default skin it clears the `--md-sys-color-*` vars and writes the raw accent plus `accentStrongFor` / `onAccentFor`. `useTheme` re-syncs when accent, skin, resolved theme polarity or contrast changes. The OS `system` theme listener bumps a tick so polarity changes re-render and regenerate roles.

**Contrast setting.** `getStoredContrast` / `applyContrast` in `src/utils/theme.ts` persist `claude-react-web:contrast` (`standard` | `medium` | `high`) and toggle `data-contrast` on `<html>` (absent for standard). The key is part of the appearance reset list. The Appearance panel shows a `Contrast` segmented row only on the material skin and emits the chosen level; `useTheme` exposes `contrast` / `setContrast`.

**Material sheet — `src/styles/material.css`.** Imported in `index.css` after `glass-v2.css` and before `overlay-scrollbar.css`.
- `:root[data-skin="material"]` carries the fallback `--md-sys-color-*` roles for the default accent seed `#7b8cde` (dark), the semantic-token mapping (`--bg` -> `surface`, `--bg-elev*` -> `surface-container-*`, `--fg` / `--fg-muted` -> `on-surface` / `on-surface-variant`, `--border` -> `outline-variant`, `--accent*` -> `primary`, `--danger*` -> `error*`, message tokens -> primary-container / surface containers) and the shape scale (radius scale mapped to M3 steps, `--radius-2xl` 28px for hero surfaces), elevation tokens (`--md-elevation-1..3`), and a `Roboto`-first `--sans` stack (no remote font fetch; falls back to system fonts when Roboto is absent).
- It neutralizes the LiquidGlass V2 token family in place: `--v2-glass-blur` / `--v2-glass-sheen` / `--v2-glass-grain` become `none`, rims / caustic / insets become `transparent` or `none`, the selected fill becomes `secondary-container`, and the button gradient tokens become flat primary / error fills. Every V2 surface, button and control therefore renders flat Material from the existing rules without per-rule overrides.
- `:root[data-skin="material"][data-theme="light"]` overrides the fallback roles and elevation shadows for the light scheme. Runtime-generated role vars written inline on `<html>` win over the CSS fallbacks.
- `data-contrast="medium"` promotes borders to `outline`; `data-contrast="high"` also thickens the selection ring to 2px.
- Component vocabulary additions scoped to the material skin: pill `.btn`, 28px dialogs / palette / appearance panel (`--radius-2xl`).

**Tests.** `src/utils/material-color.test.ts` checks hex validity across seeds / schemes / levels, determinism, seed sensitivity, >= 4.5:1 ink contrast for the standard pairs on every seed (both schemes), monotonic primary-pair contrast across levels, and inline var apply/clear. `src/styles/material.test.ts` checks the import order, the full role fallback set on dark + light, semantic mappings, V2 neutralization, contrast blocks and scoping (every rule under `[data-skin="material"]`). `theme.test.ts`, `useTheme.test.tsx` and `AppearancePanel.test.tsx` cover the contrast storage/attribute, generated roles on switching skins and the material-only Contrast control.

## Alternatives considered

**Static hand-authored token blocks only.** Rejected: M3's premise is dynamic colour from the user's accent seed plus contrast tiers; fixed palettes would look like a generic theme and would not respond to the accent picker.

**Depend on `material-color-utilities` (HCT) or `@material/web` components.** Rejected for this step: the official library adds a dependency for the colour math, and the component package would replace the app's own controls (virtualised transcript, custom pickers, React 19 wrappers) rather than theme them. The OKLCH approximation is kept behind `material-color.ts`, so swapping the maths for HCT later is a local change. A future component pass can still borrow state-layer / ripple ideas.

**Compute roles with CSS `color-mix()` only.** Rejected: CSS cannot derive tonal palettes or contrast tiers from an arbitrary seed, and the inline-style/static-literal contracts keep colours in tokens.

**Keep high contrast as its own skin.** Rejected in the consolidation note: it is now three generated contrast levels under the material skin, with the same `data-contrast` switch.

## Consequences

- The generated palette is an OKLCH approximation of M3's HCT palettes: contrast and hue tracking are close but not byte-identical to Google's tonal palettes.
- The default skin is untouched; the material skin has no backdrop blur, and the Transparency modes still exist in the panel but only affect the wallpaper chrome / token overrides the other skins use (material is flat by design).
- Roboto is only used when locally available — the app adds no network font fetch; systems without it fall back to the existing sans stack.
- First paint before `useTheme` mounts uses the CSS fallback seed `#7b8cde`; a custom accent / contrast / skin combination settles as soon as the hook effect runs. The desktop update dialog shares `applyThemeColors`, so it follows the same tokens.
- Material is intentionally a token/sheet skin, not a component rewrite: custom widgets keep their DOM and behavior, and M3-only flourishes beyond tokens (ripple/state layers, navigation rail, full component set) remain future work.

## Related

- [Skin consolidation](../simplification/2026-12-24-skin-consolidation.md) — the two-skin model this fills in.
- [LiquidGlass V2 material layer](../architecture/2026-12-10-liquid-glass-v2-material.md) — the default skin's sheet whose token family the material sheet neutralizes.
