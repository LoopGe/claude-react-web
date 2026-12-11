# Agent Note: LiquidGlass V2 material layer

Status: implemented

## Problem

The UI's glass language (`glass.css`) was V1: a translucent film over `--bg-elev` with a conventional blur. The LiquidGlass V2 reference is a different material — a frosted, tinted body with a bright top rim, a faint inner line, interior shading bands, a warm caustic at the bottom, a two-layer drop shadow, and a very quiet grain. Porting it means replacing the material on every control and floating surface without turning the transcript into glass and without steamrolling the high-contrast / soft-contrast / brutalist skins, which intentionally own their own visual language.

## Decision

A separate material sheet, `src/styles/glass-v2.css`, loaded after `glass.css`. Its rules are scoped to the glass-capable skins — default, Glow and Anthropic — via `:not([data-skin="hc"]):not([data-skin="soft-hc"]):not([data-skin="brutalist"])` on every rule that consumes a `--v2-*` token. The sheet owns paint only; it never changes layout, radii, padding or elevation tokens.

The token family derives from the skin's own surface colour, so Glow and Anthropic tint their own glass: `--v2-glass-fill` is `color-mix(in srgb, var(--bg-elev) 64%, transparent)` in dark and 72% in light, with `--v2-glass-sheen`, `--v2-glass-grain`, `--v2-glass-blur` (10px `saturate(2)`), rim/inner/caustic lines, and three `--v2-surface-insets{,-medium,-small}` presets. Small controls share one raised plate (`--v2-control-shadow`) and only raise the fill's opacity on hover (74% dark / 82% light, `--v2-control-hover-fill`) instead of switching to a second, greyer material. Search/filter fields are recessed wells (`--v2-field-fill` + `--v2-field-inset` + a 3px accent halo on `:focus-within`).

Glass appears only on controls and floating surfaces: buttons, chips, the composer card, the model/picker family, status strips, the tab lenses, and the floating roster (modals, palettes, pickers, menus, popovers, toasts). The transcript and the subagent/workflow transcript drawers stay paper — a backdrop-filter must not wrap a scrolling transcript (same compositing contract `chat.css` spells out). The floating roster keeps each surface's own elevation token chained behind the V2 insets; the popovers adopted with this change (schedule picker, project switch, effort slider, swarm popover, context-orb breakdown, monitor/todo detail cards, quote-selection toolbar, lightbox toolbar, the tasks panel and the project/field picker menus) share the small-surface recipe, and their interior controls (project actions, schedule presets, custom-time field, effort ticks) join the control/field material.

Transparency stays a material property, not a switch that removes the material. `glass` has no `data-transparency` attribute and keeps frost + sheen + grain. `no-frost` (`data-transparency="off"`) collapses the fill to `--bg-elev` and drops blur/sheen/grain while keeping rims, insets, lenses and the button gradients. `opaque` swaps in the `-solid` aliases. V2 surfaces therefore do not enter V1's opaque roster; they follow the V2 token overrides.

Without `backdrop-filter` support the translucent fill would expose the transcript under the editor, so a single `@supports not` block falls every floating surface back to a solid `--bg-elev` body with no sheen.

Tab lenses are positioned by `useSlidingLens` (offset geometry + `ResizeObserver`, `data-ready` gating the first transition so a 0×0 plate does not slide in). Six strips use it: the session nav (the single header nav surface on every host since the desktop titlebar tabs retired — see [unified header nav strip](../simplification/2026-12-10-unified-header-nav-strip.md)), the side-panel tabs, both settings nav rows (group pills and leaf tabs), the help dialog's command/shortcut tabs, and the plugin center's pane tabs. The lens geometry lives outside the V2 scope; only its paint is V2. The resets are scoped to each lens container (the grouped settings rows, the help row), so plain .global-settings-tabs rows elsewhere keep their underline. The sidebar's session list uses the same hook vertically, but as a travelling halo (an inset accent ring + outer glow) on the focused row rather than a filled plate: the rows keep their opaque paper fills, so a filled lens would read as a second frame. The halo shares the run's corner radii through `:has()` so its ring sits exactly on the row's own edge.

The V1 surface tokens are aliases now: `--glass-surface-bg`, `--glass-surface-border`, `--glass-blur-strong` and `--glass-edge-highlight` point at the V2 fill/border/blur/rim on the glass-capable skins, and the scrim blur moves from the 2px film to `blur(10px) saturate(1.4)` — one strength below the surface blur, because a full-viewport blur repainted on scroll is the expensive one. The excluded skins keep their own values, so the aliases never resolve there. Prompt-suggestion chips take the V2 blur, and settings-panel form inputs take the recessed well; standalone form pages keep the shared `.input` language.

Paper chrome joins the same family at zero frost. Application-chrome cards — the side panel's stat cards, the settings groups, the empty-state card, the setup wizard card, the plugin list, plugin detail head, marketplace card and settings snippet rows — take the V2 border and top rim over their solid fills (the group head owns the rim because the group clips its children). The sidebar's group-run hairlines alias `--v2-glass-border`/`--v2-glass-rim-top` through `var()` fallbacks, so the excluded skins keep `--border`. Paper is therefore not a second material language: it is the family with the frost removed. Transcript cards (assistant messages, tool/tool-group/subagent/workflow/findings/turn-changes cards) take the same edge + rim with no backdrop-filter, so scrolling the virtual list stays a paint-only cost; the user bubble and semantic variants (tool/system/error/notice) keep their own border colours.

Selection has one language across list rows and choice cards: the accent at 10% fill plus a 1px 35% ring (`--v2-selected-fill` / `--v2-selected-ring`). The git-file rows already shipped that recipe; the palette/model/swarm rows had a neutral grey and the question/profile/skin cards a full-strength accent border. The sidebar's open rows keep their left rail — that marks "open in a panel", not "selected". Badge pills (.pill) take the V2 edge and top rim while their variants keep their tints. List rows inside the glass panels share one neutral hover plate (--v2-control-hover-fill); the accent stays reserved for selection. Every native-disabled control reads --v2-disabled-opacity (0.5); semantic dimming keeps its own values.

## Alternatives considered

**Edit `glass.css` tokens in place.** The V1 sheet is consumed by surfaces that must stay paper (sidebar chrome, transcript containers) and by the excluded skins. Rewriting its tokens would leak the material everywhere and require per-skin exclusions in the same file that defines the older language. A separate material sheet can be adopted, audited, or rolled back as one layer.

**Reorder or duplicate the V2 declarations per component sheet.** The app already has one material sheet; scattering 16+ floating surfaces across `chat.css`/`layout.css`/`messages.css` would interleave two materials in five files. Loading order gives the V2 sheet the cascade win without `!important` (the sheet carries none), which the structural test pins.

**A `data-skin` allow-list instead of an exclusion list.** An allow-list makes every future skin silently miss the material until someone registers it. The exclusion list lets a new skin inherit V2 by default, while the three skins with their own visual language opt out explicitly.

**Make `no-frost`/`opaque` remove the glass body entirely.** The V2 rim, inner line and insets are the material's thickness, not its frost. Removing them in no-frost would leave a flat solid card with none of the language. The modes only change what the material is made of (frost, sheen, grain, fill), not whether it is a material.

## Consequences

Two glass systems now coexist by design. V1 (`glass.css`) governs paper-chrome translucency and the opaque roster; V2 (`glass-v2.css`) governs controls and floating surfaces on the three glass-capable skins. A new neutral surface must pick a side: route it through `--v2-*` tokens (and the floating roster test) or add it to the V1 opaque roster. `opaque-transparency.test.ts` still pins V1's contract; `glass-v2.test.ts` pins V2's scope, token vocabulary, three material modes, floating roster and fallback.

Every V2 surface carries its own backdrop-filter, i.e. one compositor layer per visible control/popover. That is why the paper panels — above all the virtualised transcript and the drawer panels that host it — stay out of the material, and why the animated working bar keeps its halo on the outer box with the static V2 plate on `::before`.

The fill derives from each skin's `--bg-elev`, so Glow's accent-tinted rim/border overrides and the light theme's white-frost overrides matter for contrast; a skin that redefines `--bg-elev` gets a matching V2 body without a separate rule. In no-frost/opaque the material keeps its rim/insets but loses sheen/grain by design.

## Testing

`src/styles/glass-v2.test.ts` derives every rule from the sheet and asserts: every `--v2-*` consumer carries the three skin exclusions; no `!important`; the base token vocabulary exists; the three transparency modes keep their material semantics; every surface on the floating roster appears in a V2-body rule; the `@supports not` fallback covers the whole roster; and the V1 surface aliases still point at the V2 tokens. `focus-indicator.test.ts` registers the V2 search wrappers (model/field/project picker, git filter) as `:focus-within` companion indicators after the redundant `outline: none` was dropped from the wrapper rule. Browser verification covered the default/Anthropic skins in light mode and the Anthropic skin in dark mode, including the composer, tab lenses, settings panel (switch/segmented/badge, form inputs), project popover, schedule picker, context-orb breakdown, and a static probe of the quote/lightbox/monitor/todo surfaces.

## Related

- [Three-mode transparency](../feature/2026-11-16-three-mode-transparency.md) — the V1 transparency contract this sheet layers on top of.
- [CSS cascade layer base](../../implemented/architecture/2026-12-01-css-cascade-layer-base.md) — the base-anatomy layering the sheet relies on.