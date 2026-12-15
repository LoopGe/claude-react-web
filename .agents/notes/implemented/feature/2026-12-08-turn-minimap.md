# Agent Note: turn minimap over the session outline

Status: implemented

## Problem

Long sessions are hard to skim: the pinned-user-message header is a precise
list, but it offers no spatial sense of where a turn sits in the session, and
nothing in the transcript gutter lets a reader jump by position. KiroCrew's
turn rail solves that with a hover-revealed preview card; its data model is a
loaded-window list, which would duplicate a turn authority this app already
has.

## Decision

1. **The rail maps the WHOLE session outline, not a second turn list.**
   `Chat` already folds the server outline into `PinnedMessageRow[]` through
   `mergeOutlineRows` for the pinned dropdown. The minimap consumes the same
   array through `TurnNavProvider`; it adds no prompt/response extraction and
   the two surfaces always agree. Loaded rows carry the navigable
   `renderableItems` index; outline-only rows keep `loaded: false` and `index:
   null`.
2. **Geometry stays in `MessageList`; data and page-back live in `Chat`.**
   `TurnMinimap` mounts inside `.chat-messages-stage`, beside the scroller
   wrapper, so its centering box spans the full stage (inset symmetrically by
   the floating header band + 16px, `inset-block`) while the Virtuoso scroller
   stays `overflow:hidden`. The rail centers on that FULL stage: it
   deliberately does not subtract the bottom stack, whose cards and composer
   sit in the reading column and cannot cover the left-gutter rail; the
   floating header band is reserved on BOTH top and bottom so clearing the
   header does not shift the center down by half its height.
   A context carries the outline rows, the load-through callback and its
   progress; only the minimap consumes it, so jump progress never re-renders
   the row list.
   The provider wraps the MAIN `SessionMessageList` only — side chat, subagent,
   workflow and static search previews have no provider, and `MessageList`
   also gates on `subagent` / `static` / `parentToolUseIdFilter` / `clearing`.
3. **Loaded markers navigate; outline-only markers page history in.** A loaded
   marker calls the same `navigateToIndex` the Alt+↑/↓ stepper uses, keeping
   one navigation cursor. An outline-only marker calls `handleOutlineJump`
   (`loadThroughSeq`), and the card shows its existing progress / error state.
   Selection is keyed by `uuid ?? seq:N` because the row id changes when the
   outline-only entry pages in.
4. **The rail is index-proportional and bucketed.** Markers are evenly spaced
   by turn index (never by scroll offset), capped at 45; above the cap old
   turns are evenly bucketed and the newest turn keeps its own final marker. A
   bucket is represented by its first LOADED turn when it has one, else its
   first turn, so a click never triggers a long load when an accessible turn
   exists in the same bucket.
5. **In-view highlighting is measured, not inferred from `rangeChanged`.**
   Virtuoso's reported range includes ~600 px of overscan; the rail instead
   reads `[data-item-index]` rows, subtracts `firstItemIndex`, and binary
   searches the loaded turn starts (a long reply keeps its turn lit after the
   prompt scrolls away). State only changes when the visible bucket set
   changes.
6. **Timestamps come from the outline.** `SessionOutlineEntry.ts` is an
   additive field filled by `outlineTimestampOf` (`receivedAt`, else the ISO
   `timestamp`) in the shared fold the server and the live client both use;
   `mergeOutlineRows` falls back to the loaded row's `receivedAt` in degraded
   mode. This is the only protocol-adjacent change: no new WS frame, no schema
   version.
7. **Card text is cleaned at render.** The outline previews still carry
   markdown decoration; the card runs `summarizeTurnResult` (the turn-toast
   formatter) so `**`, backticks, fences, links and table pipes do not appear
   in a 264 px tooltip. Copy is in `transcript.turnMinimap.*`; the four
   existing English `handleOutlineJump` failure literals moved to
   `chat.outlineJump.*` so the pinned header and the minimap share localized
   errors.
8. **Not in this change:** drag-to-scrub (the scroll machine's seek is a
   token-owned ease; instant scrubbing needs a new seek path), a right-edge
   placement (collides with the custom overlay scrollbar), and an opt-out
   preference (a server-backed `GlobalPrefs` addition). These are separate
   subsystems, not data gaps.

## Alternatives considered

- **Derive turns from `renderableItems` only (loaded window).** Rejected: it
  duplicates the outline's prompt/response extraction, loses the complete
  ordinal and cannot preview an outline-only turn before loading it.
- **Mount the rail in `Chat` and query `.chat-virtuoso-scroller` from the
  DOM.** Rejected: the scroller and `firstItemIndex` are `MessageList` state;
  querying by class would turn them into hidden contracts.
- **One `HoverPopover` per marker.** Rejected: up to 45 triggers, admission
  registrations and observers for one rail; the card is positioned by marker
  fraction, not an element anchor.
- **A scroll-proportional rail.** Rejected: the requested feature is a turn
  index, and loaded/unloaded turns must remain equally addressable.
- **Fold drag-scrub / right side into this change.** Rejected: both touch
  unrelated subsystems (the scroll state machine, the overlay scrollbar) and
  would make the outline/rail change hard to review.

## Consequences

- The rail is an overview, not a precise list: above 45 turns markers are
  buckets, and the pinned dropdown remains the per-turn list.
- Outline-only markers depend on `loadThroughSeq`; a tombstoned prompt can
  still fail to land and surfaces the existing error text.
- Evicted prompts are absent, exactly as they are from the pinned dropdown
  (the outline is the ordering authority and does not invent entries).
- A running server built before this change returns outline snapshots without
  `ts`; unloaded turns show no relative time until the server restarts or the
  turn is loaded (loaded rows supply `receivedAt`). No client workaround
  guesses a time.
- The rail centers on the stage's full height. The old bottom-stack inset
  raised it even at rest (the composer dock is always in the stack) and
  further when a task or monitor card opened, and the one-sided top header
  inset that replaced it still lowered the center by half the floating
  header. Reserving the header band symmetrically clears the header without
  moving the center.
- The minimap adds one scroll/resize/mutation measurement loop, but only
  while it is visible; it renders at most 45 marker spans and never
  subscribes to live-token fields.