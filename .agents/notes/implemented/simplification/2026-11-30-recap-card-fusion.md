# Agent Note: the recap boundary + summary fuse into one ToolCard

Status: implemented

## Problem

A compact event rendered as TWO legacy surfaces: a `.msg.recap` hairline
divider (label + token meta) and a dashed-border `.msg.compact-summary`
card with a bespoke uppercase Show/Hide pill. After the tool/system/bash
card unifications this pair was the last off-family shape in the
transcript, and the Show/Hide button was a one-off fold control unlike
every other card's details affordance.

## Decision

1. First pass kept the divider and moved the summary into ToolCard.
2. User then chose: **drop the divider, fuse everything into ONE card**,
   and **reuse the existing fold logic** instead of Show/Hide.

Final shape — `RecapCard` renders a `tool-card-recap` ToolCard:

- Scissors icon (accent ink), title `Recap (auto|manual)` / `Handoff`.
- Stats ride header chips: `150k → 24k` token pair, `saved 84%` (accent),
  `3200ms`; a handoff shows `150k carried`. Zero/absent counts render no
  chip (the old "0 tokens carried" guard survives as chip absence).
- The summary body folds through the SAME `AnimatedDetails` +
  `.tool-result-details`/`.tool-result-summary` affordance as tool
  results — peek line, click to expand, animated. No bespoke button.
- Copy-recap action when a body exists; a stats-only card is header-only.

**Row-model pairing** (transcript-rows.ts): each `isCompactSummary` item
claims the nearest unclaimed preceding `compact_boundary` in the window;
the claimed boundary's row is DROPPED and its frame rides the summary row
(`TranscriptRow.compactBoundary` → MessageView → the card's `boundary`
prop). A boundary whose summary is paged out keeps its own stats-only
card — fail-visible, never dropped. Root transcript only; overlays never
carry compact frames. This is a visibility pairing, not a content merge:
both frames stay in the store/disk/search unchanged.

## Alternatives considered

**Keep divider + card, restyle both.** Built first; user rejected the
two-surface shape — one event should read as one card.

**Merge in the reducer/store.** Rejected: the two frames have different
roles (system metadata vs model-facing user summary); the model context,
disk replay and search must keep both. The row model is the right layer
for a render-only fusion (same precedent as tool_result consumption).

**Keep the Show/Hide ghost button.** User flagged it as odd next to the
other cards; the tool-result details fold is the house affordance and
carries the animation for free.

## DSH comparison (read after landing)

DSH renders compaction as ONE 24px marker row (`CompactionItem`): context
icon + "Context compacted" + "Compacted N history items (~T tokens)", and
the summary body opens in the RIGHT SIDEBAR as a document-preview tab
(`compaction-summary`), fetched on demand by seq. The checkpoint payload
itself "is an instruction envelope written for the model and never
renders". Our fused card keeps the body in-transcript behind the shared
fold instead of a sidebar fetch — the summary is already in the window,
so an on-demand read would add a round-trip for content we hold. The
one-row-at-rest goal matches DSH's: our collapsed card is header + one
peek line. If a sidebar preview is ever wanted, the ResourceModal
document-preview path is the natural home (noted, not built).

## Consequences

- `.msg.recap`, `.recap-label/-meta/-icon`, `.msg.compact-summary`,
  `.compact-summary-toggle/-peek` deleted; brutalist's divider exemption
  now names only `.msg.result` (the recap card takes the family shadow).
- `CompactSummary` component removed; the boundary renderer (now
  `RecapCard`) takes `summaryText?` + `boundary?`. Tests rewritten around the fused card;
  row-model pairing pinned (drop, stats-only fallback, nearest-unclaimed).
- Search: the summary frame's index segment is unchanged; the boundary
  row dropping means a boundary-frame hit (none today — it has no indexed
  text) could not seek. The summary card's peek is the visible surface.
- Browser fixture + spec pin the fused card end-to-end, including the
  search force-open + active-mark path (ToolResultDetails parity: query
  opens the fold, the body carries marks/ordinal, the peek stays unmarked).
- The component is named `RecapCard` (it renders the whole fused event,
  not just the boundary).