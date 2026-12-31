# Agent Note: WorkingBubble lives in the transcript tail (Virtuoso Footer)

Status: implemented

## Problem

The WorkingBubble (running status line: phase label, thinking heading, timer,
subagent pill) was portaled into MessageList's `bottomOverlay` — the
absolutely-positioned `.chat-bottom-stack` above the composer dock. It was a
floating panel-bottom overlay, not part of the message flow: it stayed pinned
to the viewport bottom when the user scrolled up, and it could never sit "at
the bottom of the messages" the way opencode's running summary row does
(opencode renders the in-progress activity/reasoning row as the last row of
its `stickyScroll` scrollbox; scrolled up, it goes with the transcript).

The overlay placement came from the floating-composer-dock change (`82326361`,
2026-09-20), when the bubble carried a frosted card shell. The opencode-style
message list (`885ad2df`, 2026-12-31) removed the glass card — the bar is now
plain text that reads like a transcript row — but left it in the overlay, so
its look and its position disagreed.

## Decision

The bubble is the transcript's **last content row**, rendered inside Virtuoso's
Footer:

- `MessageList` takes a new `transcriptFooter` prop (Chat passes the stable
  `.working-bubble-slot` element; the WorkingBubble portal is unchanged). The
  Footer component (`TranscriptFooter`) renders
  `.virtuoso-footer-row` (the slot) FIRST, then the existing
  `BottomOverlaySpacer` reserved for `.chat-bottom-stack`.
- The bottom overlay stack keeps only the task cards + composer dock; its
  measured `bottomStackHeight` and the spacer now cover just that stack. The
  bubble is normal scroll content: it sits directly under the last message and
  scrolls away when the user reads back (follow intent drops; returning to the
  bottom brings it back).
- Footer component identity is **module-stable**. Its dynamic inputs (spacer
  height, tail element) arrive through `TranscriptFooterContext`, and
  `virtuosoComponents` became a `[]`-deps object (`Item` `MeasuredItem`,
  `Header` `VirtuosoTopSpacer`, `Footer` `TranscriptFooter`). Virtuoso remounts
  a Header/Footer whose component type changes; recreating the Footer on every
  height commit would churn the portal slot ref and replay the bubble's
  entrance.
- A second measurement, `footerRowHeight` (ResizeObserver on
  `.virtuoso-footer-row`, re-attached on `transcriptRevealKey` because the
  footer sits inside the keyed `.chat-messages` subtree), feeds
  `useTranscriptScroll`. The hook's committed-height re-pin and geometry sync
  key on `bottomStackHeight + footerRowHeight`: a bubble mount/growth is footer
  content (no scroll event, and the item-list observer watches a SIBLING of the
  Footer slot), so it needs the same same-frame pin the spacer growth gets.
- `getBottomSpacerHeight` stays spacer-only (`.virtuoso-bottom-spacer`). The
  dead zone is still the overlay stack; the tail row is real content and stays
  in every distance calculation.

## Alternatives considered

**Keep the bubble in the bottom-overlay stack (status quo).** The bar floats
over older messages when scrolled up, and it is separated from the message
flow by the reserved spacer. Rejected: after the card shell was removed the
bar reads as a row; opencode's equivalent is the transcript's last row.

**Show the overlay only while `following`.** Keeps the overlay structure but
hides/shows a fixed element on follow state flips — a visual trick rather than
the in-flow model, and the last-message gap would still come from the spacer.
Rejected.

**Add a "Jump to latest ↓" affordance.** opencode shows one below the scrollbox
when scrolled away. Our transcript's floating jump button was already removed
(2026-11); the away-state way back is the right-click menu's "scroll to bottom".
Out of scope for this change.

**Append the bubble as a synthetic transcript row.** Would put the status line
through row measurement, search addressing and the Work Run fold. Rejected:
the slot only needs to be the last flow element — the Footer gives that without
touching the row model.

## Consequences

- Scrolled up, the user does not see the running status: `waiting` (background
  subagents after the turn) and `recapping` (idle compaction) are invisible
  until the bottom is reached again. Same as opencode's scrollbox.
- The running Work Run header and the bubble both show an elapsed timer. Not
  merged here.
- The spacer no longer includes the bubble height; the footer row height is
  measured and re-pins the following viewport in the same frame on mount/growth
  (commit band = `FOOTER_HEIGHT_COMMIT_HYSTERESIS_PX`, shared with the
  bottom-stack height; returning to 0 always commits so an exit lands).
- The bubble's `margin: 0 var(--chat-reading-inset) var(--chat-row-gap)` is
  unchanged: the footer row carries no padding, so the bubble keeps its
  reading-column alignment and the gap to the dock/cards below.
- The dead `.virtuoso-footer-wrapper` rule was removed; `.virtuoso-footer-row`
  (`display: flex; flex-direction: column`) is layout-only — no new material
  surface.

## Testing

- `src/components/MessageList.test.tsx`: `transcriptFooter` renders inside the
  footer row before the spacer and outside `.chat-bottom-stack`; footer row
  growth re-pins a following viewport to the fresh bottom; the footer row
  element survives `bottomStackHeight` changes (no Footer remount).
- `src/components/Chat.send-scroll.test.tsx`: the SessionMessageList stub
  renders `transcriptFooter` beside `bottomOverlay`.
- `src/components/streaming-render-isolation.test.tsx`: the SessionWorkingBubble
  mount still goes through the slot ref callback.

## Related

- [Thinking stream block](2026-11-23-thinking-stream-block.md) — the Working
  status line carries the live thinking state.
- [Work Run turn-level transcript density](2026-12-09-work-run-transcript-density.md)
  — the in-flow running summary row the bubble now sits under.
- [Idle compaction keeps the WorkingBubble visible](../bug-fix/2026-12-21-idle-compaction-working-bubble-visibility.md)
  — `recapping` mount gate (now scrolled with the transcript).
