# Agent Note: Streaming thinking-block height flicker (down-then-up dip each flush)

Status: implemented

## Problem

While a thinking block streamed, its bottom edge dipped one growth-step below
the pinned transcript bottom and snapped back on every flush — a visible
"向下一跳动闪烁" (measured live 2026-11-28 on a streaming session: item-list
`scrollHeight` +18 while `scrollTop` held, card bottom 1139→1157→1139). The
thinking block's own fold and the settled expand/collapse were clean; the
dip was specific to live height growth.

Two stacked causes, each necessary:

1. **Pinned body lags the content commit.** `AnimatedCollapse`'s snap-follow
   wrote the body height from a ResizeObserver, one broadcast AFTER the content
   grew. The wrapping Virtuoso row therefore grew in a later rendering step than
   the flush commit, so the transcript's item-list observer fired a frame after
   the growth had already painted.
2. **The item-list growth pin stood down during a follow owner.**
   `useTranscriptScroll`'s item-list RO returned early when `owner.kind ===
   'follow'` and called `pinToBottom` with the default `allowDuringAnimation:
   false`. So even when the observer fired, the growth was not pinned that frame;
   the settle-verify loop re-pinned next frame. The stale-scrollTop frame painted
   in between was the dip.

`layout-shift` never reported it: the growth extends the row's bottom (top fixed,
not a layout shift) and the correction is scroll-driven (also not a layout
shift). Diagnosing it required a ResizeObserver probe registered AFTER the
machinery's observer (so it reads post-pin, pre-paint geometry) — a rAF probe
alone reads pre-pin state and misleads.

A residual ±0.5px shimmer remained after the big dip was gone, and it had a
third cause: **`scrollHeight` is integer-rounded while the content height is
fractional** (line heights). Measured: the card-bottom drift equalled
`fractionalCardHeightDelta − integerScrollHeightDelta` exactly on every clean
growth step. The browser also rounds `scrollTop` to whole pixels at dpr=1
(verified: setting `scrollTop = 1018.234` lands at `1018`), so a fractional pin
cannot align the fractional card bottom — the height itself must be integer.

## Decision

Two changes, both required together:

- `AnimatedCollapse.nativeSnapHeight` (default false; threaded through
  `AnimatedDetails`; `ThinkingBody` passes `live`): a synchronous `useLayoutEffect`
  keyed on `children` re-pins the open body to `content.offsetHeight`
  (device-snapped) in the SAME commit that changes the content, instead of waiting
  for the ResizeObserver snap-follow (one broadcast late). The open/close fold
  still owns the height while animating; `animateResize` and the default
  observer-only pin are unchanged.
- The item-list growth pin no longer stands down during a follow owner: it calls
  `pinToBottom(scroller, { allowDuringAnimation: true, delivery:
  'next-observation' })`, exactly like the synchronous append pin. Safe for the
  same reason — the writer's follow loop re-reads its target each frame, finds
  `remaining ≈ 0` and finalizes. Seek/restore/fold owners still queue the work
  (the fire condition only matches `none`/`follow`), so the pin never fights them.

## Alternatives considered

- Fixing only the follow-pin stand-down: the pinned body still grows a rendering
  step late, so the observer fires after the growth painted — dip remains.
- An AUTO body (the first iteration of `nativeSnapHeight`): removed the observer
  lag so the big dip went away, but the fractional auto height left the ±0.5px
  `scrollHeight`-rounding shimmer. Replaced by the synchronous INTEGER pin.
- Fractional pinning (pin `scrollTop` to the fractional content bottom): verified
  impossible at dpr=1 — the browser rounds `scrollTop` to whole pixels, so the
  fractional card bottom cannot be aligned; the height must be integer instead.
- A bottom-stack spacer debounce (an earlier hypothesis): the spacer transient
  misread is a separate turn-boundary phenomenon, not this per-flush growth dip.

## Consequences

A `nativeSnapHeight` body is re-pinned on every children commit (a layout effect
per streaming flush), scoped to the streaming thinking row so the default
observer-only pin contract holds everywhere else. The pin is device-snapped, so
the card height is integer and matches the integer `scrollHeight` pin (no
sub-pixel wobble); a one-off ±0.5px step can still appear at the `max-height` cap
boundary where the card stops growing. The fold reads the used box
(`currentBodyHeight`), unchanged.
