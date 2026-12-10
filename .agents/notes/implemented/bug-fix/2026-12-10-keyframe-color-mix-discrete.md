# Agent Note: Keyframes must not interpolate color-mix() colours (Chromium ≤130)

Status: implemented

## Problem

On the desktop host (Electron 33 = Chrome/130.0.6723.191) every "breathing"
status animation read as a hard on/off blink instead of a smooth pulse: the
header session tab wash (`accent-wash-pulse`), the WorkingBubble halo
(`working-bubble-pulse`), and the same family (`session-nav-working-out`,
`crw-reveal-flash`, `tool-group-member-flash`, `plugin-row-highlight`). The
web host on a current Chrome looked perfect, which sent the investigation
through the wrong suspects first (motion prefs, `data-motion="off"`,
reduced-motion, remount churn, lens paint order) — all cleared by probes.

CDP sampling inside the running desktop renderer pinned it: the opacity
keyframes (`status-pulse`, `working-dot-bounce`) interpolated smoothly while
every keyframe whose endpoint colour derives from `color-mix()` held each
endpoint for half the cycle — DISCRETE interpolation. Synthetic in-page
keyframes on the same renderer confirmed the trigger exactly:
`transparent ↔ rgba(...)` smooth, `transparent ↔ color-mix(...)` discrete,
`color-mix ↔ color-mix` discrete, `transparent ↔ var(--x)` where `--x` is
color-mix discrete, while 8-digit hex, `oklab()` literals and relative-color
syntax (`rgba(from C r g b / a)`, directly or through a var) all interpolate
smoothly. Chrome 141 interpolates the color-mix endpoints smoothly, so the
bug is engine-version-bound and invisible in modern-browser testing.

## Decision

The wash recipe stays, but keyframes consume pre-resolved relative-color
tokens instead of inline `color-mix()`: `--accent-wash-{16,18,22,28,35}` and
`--danger-wash-55` in `tokens.css`, defined as
`rgba(from var(--accent) r g b / 0.18)` etc. Relative colour syntax keeps the
exact colour (the source's own rgb at the given alpha — what
`color-mix(in srgb, C n%, transparent)` premultiplies to) while computing to
a plain interpolable colour on Chrome 130. Static (non-keyframe) washes keep
using `color-mix()`; only INTERPOLATED endpoints are restricted.
`keyframe-dedup.test.ts` gained a guard: no `@keyframes` body may contain
`color-mix(`.

## Alternatives considered

Bumping Electron (fixes only the desktop host and forces a major bump for a
CSS-reachable bug); animating opacity on extra pseudo-element layers
(engine-proof, but a multi-surface refactor of paint order for a one-token
fix); per-theme 8-digit hex literals (duplicates every accent definition
across themes/skins).

## Consequences

Relative colour syntax raises the floor to Chrome 119 / Safari 16.4 /
Firefox 128 for the wash tokens. Below that the wash degrades to no wash
(the dot pulses still carry the working signal), which is acceptable for a
local dev tool whose desktop host pins Chrome 130.
