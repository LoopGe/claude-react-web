# Agent Note: Message cards are three bands, not one surface

Status: implemented

## Problem

Every message-card variant in the transcript painted essentially the same
ground. Measured in the shipped light theme: the prose bubble sat on
`--bg-elev` at `#f5f6f8`, `--msg-tool-result-bg` was `#eef3f8`,
`--msg-system-bg` was `#f5f5f5`, and `--msg-tool-bg` was `#f0f4f8` — a spread
of 1.3 L\* points, i.e. CIELAB separations of 0.3–2.4 between grounds that are
supposed to mean different things. `--bg-elev-2` (`#ebedf0`), the NOTICE band,
was closer to them than any of them were to each other.

Two frames were worse than close: `.msg.local-command-output` and
`.msg.memory-recall` declared no `background` at all, so they inherited the
base `.msg` rule and were **byte-identical to the prose bubble**. A `memory_recall`
injection, a `/usage` block, and a message the model actually wrote were the
same colour, the same border, and the same radius; only the header label
distinguished them.

The consequence is that the transcript cannot be scanned. The reader's eye
separates a runtime-emitted frame from a model message by ground; when the
ground is constant, that cue is gone and the label has to be read instead.

## Decision

Three bands, named by who authored the frame:

| Band | Ground | Cards |
| ---- | ------ | ----- |
| PROSE | `--bg-elev` | `.msg.assistant`, `.msg-split` |
| MACHINE | `--msg-tool-result-bg` | `.msg.tool-result`, `.msg.system`, `.msg.tool-use-summary` |
| NOTICE | `--bg-elev-2` | `.msg.plugin-install`, `.msg.refusal-fallback`, `.msg.informational--{warning,suggestion}` |

`--msg-tool-result-bg` moved one step deeper AND cooler: `#14202a` (dark) /
`#eef3f8` (light) → `#17232f` / `#e6eef8`. `--msg-system-bg` is **deleted**:
after the move it held the same value as the machine ground in every context,
and a second knob that can drift is worse than one. `.msg.system` reads
`--msg-tool-result-bg` now and keeps its own `--msg-system-border` (hc's white
rim is deliberate). The three un-backed cards joined the band by declaring
`background: var(--msg-tool-result-bg)` rather than inheriting the base rule.

**Hue carries the separation, not luminance.** These cards all paint
`.msg-header` in `--fg-muted`, so pushing the ground away from prose also
pushes that copy toward the AA floor. Measured on the light theme, `--fg-muted`
drops below 4.5:1 once the ground passes L\* ≈ 90.5 — nowhere near a luminance
gap that would read as a distinct band at this density. The cool shift
achieves dE 4.8–11.1 against prose. Worst case across the inherited contexts:
the tightest separation is glow light at 4.8 dE, and the tightest contrast is
anthropic light at 4.75:1 — both above their floors, neither by much. This is why the band is a *slate* rather than a
grey: `messages.css` carries the arithmetic, and `message-bands.test.ts` pins
both the floor and the AA on every skin.

The existing cool bias was followed, not invented: `--msg-tool-result-bg` and
`--fg-muted` were already the two bluest surfaces in the palette, and
`.msg.tool` / `.msg.tool-result` had already chosen cool rims.

**2026-11-30 update.** `.msg.monitor-event`, `.msg.memory-recall` and
`.msg.local-command-output` left the `.msg` family for the ToolCard anatomy
(monitor-event fold + system-card unification): they ride the `.tool-card`
shell (`--bg-elev` ground, pinned by `tool-card-polarity.test.ts`), so the
MACHINE band no longer lists them. The band decision itself is unchanged
for the frames that remain; the moved cards trade the slate machine ground
for the tool family's ground deliberately — they ARE tool-shaped frames,
and one anatomy with one ground beats a per-frame band label.

## Skin behaviour

`soft-hc`, `glow` and `anthropic` ship no `--msg-*` override, so they inherit
the band and get a visible separation (worst case 4.8 dE, glow light). The `hc`
and `brutalist` skins DO override, and they are exempt from the band-separation
pin because each owns its own ground decision: `hc` sets `--msg-tool-result-bg`
equal to its own `--bg-elev-2` in **both** themes, so MACHINE↔NOTICE collapses
to 0 and the frame is labelled by the rim (`#00ffff` / `#0000cc`) instead of the
fill — the correct outcome for a skin whose whole premise is rim-not-fill.
`brutalist` collapses it in dark (both `#26231f`) but keeps a 4.8 dE step in
light (`#e5e0d0` machine against `#f0ece0` notice), so the exemption is about
who decides, not about what the value happens to be. The AA claim is never
exempted — every skin must clear it.

Brutalist needed one addition: it re-paints the machine band **warm**, and it
never overrode `--msg-system-bg` (there was no need while that token was a
neutral grey). Without `--msg-system-border: #f2ede0` / `#111111`, `.msg.system`
would have been the only cool card in a deliberately cream skin.

## Alternatives considered

**Add a component-token layer** (`--surface-shell` / `--surface-well` / …) and
remap the cards onto it. Rejected before implementation: this app's own CSS
rule is that a `var()` alias freezes at the element that declares it, and
`brutalist.css:331` re-scopes `--bg-elev*` on the card subtree, so a
`:root`-declared alias would break the skin inversion the moment it resolved.
A direct token reference is the only form that survives per-subtree re-scoping.

**Deepen the cards instead of shifting the band.** Rejected on measurement: the
next step down, `--bg-elev-3`, puts `--fg-muted` card-header copy at **4.33:1**
in the light theme — under the 4.5 AA floor. The depth direction is closed by
accessibility, which is precisely why the separation had to come from hue.

**Recede the container** (make `.tool-group-card` sit on the page ground so its
cards read as lifted). Rejected as a **no-op**: measured on-viewport, the group
card's own background paints **0 visible pixels** — the header bar and body fill
its inner box edge to edge. Same finding killed the "quiet tray" variant.

**Abandon the distinction** and let border/label/rail carry it (the pill note
took that line for chips). Rejected because the two cards that were literally
identical to the prose bubble are the two a user most needs to tell apart from
model output, and the label is a row the user has to read rather than glance at.

## Consequences

Bought: a runtime-emitted frame is now distinguishable from a model message at
a glance in every skin, and `memory_recall` / local-command output stopped
being invisible clones of the prose bubble. Cost: `--msg-system-bg` no longer
exists, so a future skin that wants a system ground different from the machine
ground must reintroduce a token rather than set one. The MACHINE↔NOTICE pair
stays tight (1.9 dE in glow light) — accepted because NOTICE cards always carry
a 3px accent rail, so they are not relying on the ground alone.

The price is contrast headroom: deepening the ground moves `--fg-muted`
header copy closer to it. Measured on the default theme the muted ratio goes
5.13 → 4.89 (light) and 5.42 → 5.22 (dark) — both still clear AA, but the band
cannot be pushed further in the same direction without dropping the header copy
below 4.5:1, so any future widening must come from the rim or the rail, not from
more ground.

## Follow-up: the NOTICE knob and the control-fill step

Two band tokens now own their ground, one does not by design:

- **NOTICE** got `--msg-notice-bg`, a LAZY alias (`var(--bg-elev-2)` declared once
  at `:root`) consumed by the four notice sites and paired with a
  `--msg-notice-bg-solid` alias + `body.has-bg` remap row (the wallpaper pair
  `floating-surface-anchor.test.ts` enforces). Lazy rather than a fixed hex
  because every theme/skin block targets `<html>`, so one declaration resolves to
  each skin's own `--bg-elev-2` (measured live: brutalist `#26231f`, hc
  `#1a1a1a`, anthropic `#2c2b28`) with zero visual change; a fixed hex would
  have frozen all twelve contexts to `#1c2029`. A skin can now retune its notice
  cards without dragging `--bg-elev-2` (136 consumers: table headers, chips,
  badges).
- **`--bg-elev-1` is NOT a band step** and stays the CONTROL-FILL layer: measured
  `--bg-elev` → `--bg-elev-1` is 1.4–2.9 dE across the contexts that inherit the
  ladder (hc and brutalist alias it to a neighbour outright, 0 dE), every step
  under the 3.0 the band pins require, while its 32 real consumers (checkboxes,
  inputs, segmented/stepper tracks, git-panel fields) sit ON cards where a hair
  of difference plus the control's own border reads fine. The declaration now
  says so, and a pin compares each band ground to that context's RESOLVED
  `--bg-elev-1`. The first version of that pin scanned the declaration TEXT for
  `--bg-elev-1` and passed forever without checking anything (see Testing) — a
  band can reach the fill token through a context override or an alias chain,
  which a text scan cannot see.

The band audit turned up a pre-existing AA miss: anthropic/light `--fg-muted`
(`#6b6862`) sat 4.44:1 on the NOTICE ground and 4.08:1 on `--bg-elev-3` — small
uppercase labels, so the 4.5 body floor applies. The ink is now `#62605a`
(5.02 / 4.62); every surface in that warm light palette is lighter, so the
darkening only raises ratios. The band AA pin covers PROSE, MACHINE and NOTICE
grounds in all twelve contexts.

## Testing

`src/styles/message-bands.test.ts` — 7 assertions: band membership (machine +
notice sites), the deleted `--msg-system-bg`, notice laziness, the inherited
machine/prose separation floor, the notice/prose floor in every context, AA on
the muted copy of all three grounds in every skin, and the control-fill step
never being a band ground.

Every pin is verified non-vacuous by mutation, and that discipline earned its
keep twice: reverting `--msg-tool-result-bg` fails at `default/light: 2.41`,
reverting the anthropic ink reproduces `4.44:1`, and hardcoding the notice alias
or pointing a notice site back at `--bg-elev-2` each fail. The control-fill pin
passed vacuously the first time it was written (`.pop()` on a file with TWO
`:root` blocks reads the opaque-alias block, which declares no band token, so
the scanned string was always empty) — it was caught only by the mutation, never
by the green run. The `.pop()`-over-multiple-`:root`-blocks trap had already
bitten once in this same file's history, where it failed LOUDLY (a `tokens.css`
comment even records the fix: look for the block that DECLARES the token, not the
last one) — reusing the broken idiom elsewhere is what made it silent. A passing
test is not a checking test; only the mutation distinguishes them. Also lowered the
wallpaper-alias floor in `floating-surface-anchor.test.ts` from 14 to 13 (one
alias was deleted); its parity assertions are what actually guard the pair, the
number was only a "the regex found the family" check.
