# Agent Note: Queued prompts render above the composer, not in the transcript

Status: implemented

## Problem

A mid-turn send that cannot steer (image/file attachments, slash invocations,
steering off, a provider without `enqueueSupplement`) is accepted by the
server as queued-not-published: it rides the `message-queued` signal frame,
lives only in the client's `intent.pendingPlaceholders`, and gets no seq/ring
membership until the turn ends and `materializeQueued` publishes it. The
client's render-time merge (`mergePlaceholdersChronologically`) nonetheless
spliced that placeholder into the transcript at its send-time position, so a
message the model has not received yet sat in the conversation history as a
dimmed "queued" bubble — visually indistinguishable from history it could
still be withdrawn from, and drifting the scroll follow while the reply
streamed. The user asked for the scheduled-send treatment instead: waiting
prompts above the input box, entering the transcript only once consumed.

The feasibility research (`docs/research/2026-11-30-queued-message-above-composer.md`)
established that the server/protocol half of the split already exists —
transcript membership for a queued prompt is purely a client render decision.

**Updated 2026-12-10:** every mid-turn send now queues by default, and
steering is an explicit per-card action on this dock — see
[queue-first sends + explicit per-card steer](./2026-12-10-queued-message-steer.md).
The dock layout, partition, and lifecycle described below are unchanged.

## Decision

**The render merge partitions; the data flow does not change.**
`SessionStore.mergePlaceholders` still computes the full chronological merge,
then splits it on one predicate — an INTENT placeholder whose
`deliveryStatus === 'queued'`:

- `snapshot.items` / `snapshot.messages` (the index-aligned render pair)
  exclude those entries. Every transcript consumer (rows, in-panel search,
  TodoChecklist/MonitorBar folds, overlays) sees the filtered view with no
  code change.
- `snapshot.queuedItems` carries the excluded placeholders in Map send order
  (a shared stable empty array when none) — the composer dock's data source.
- `snapshot.fullMessages` keeps the unfiltered merge for the consumers that
  must see unpublished prompts: `exportConversation`/`exportConversationJson`,
  `countQueuedUserTurns` (the Stop button's withdrawal note), and Chat's
  `messagesRef` — the first-turn auto-title guard, which would otherwise
  re-trigger the title call from a second send while the first is still
  docked. The render/export fork is a single point, not per-consumer guards.

**Only intent placeholders awaiting model intake move.** Acked-`consumed`
placeholders awaiting their materialization echo and ALL mirror items stay in
the transcript — including a requeued steered message, which derives `queued`
but is published history with a seq. This keeps the consumed→echo window
gap-free (the bubble is already in the list when the echo lands) and leaves
steering semantics untouched.

**A mid-turn send's pre-ack `sending` placeholder docks too.** The first cut
docked only acked-`queued` placeholders, and a frame-level browser probe
measured the consequence: the optimistic bubble flashed in the transcript for
the POST round-trip (7–16 ms) before jumping to the dock. The insert now
stamps `sentMidTurn` from the sender's turn state (Chat's bridge-aware
`turnActiveRef`, the drawer's `session.working`; bash-mode sends included),
and the partition docks exactly the stamped placeholders that are `sending`
or server-`queued`. The stamp survives the ack re-key and the consumed
re-derive (both rebuilds carry it) — losing it there let an acked mid-turn
prompt fall back into the list, which the frame probe caught. An idle send
keeps its instant bubble even when its ack beats the WS echo and it briefly
derives `queued`: un-stamped, it never docks. The result-branch sweep keeps
docked pre-ack optimistics alongside server-queued survivors, so a turn
ending mid-POST cannot vanish the send from its only surface. The dock card
labels a still-sending entry `Sending` and an acked-queued one `Queued`.

**`QueuedMessages` is a composer row, not a transcript row.** A compact card
per prompt (clock icon, two-line raw-text clamp, image/file count badges,
"Queued" label; attachment-only prompts get a summary naming EVERY attachment
kind, e.g. "1 image · 2 files"). It reuses the scheduled-chip register:
`composerRows` entry ahead of scheduled-sends, `chip-enter` entrance, card
radius role (`--radius-md`, pinned in `radius-roles.test.ts`), theme vars only.
The column caps at 240px and scrolls (`overflow-y: auto`, pinned in
`queued-dock-overflow.test.ts`): the dock never shrinks inside the bottom
stack's 45% cap, so a deep queue must scroll in place instead of clipping its
oldest cards above the panel top. **The slot mounts and unmounts INSTANTLY,
outside the `composerRows` AnimatedCollapse**: the probe measured a ~210 ms
window where the materialized transcript bubble and the dock card were both
on screen, because the collapse's exit tween keeps its children mounted for
the tween. As a direct child of `.composer-main` the card swaps with the
bubble in one commit (per-card `chip-enter` still animates the entrance);
`Composer.test.tsx` pins the structure, since happy-dom never runs the tween.
The dock's height rides the existing
`bottomStackHeight` ResizeObserver → scroll-padding machinery, so no new
scroll coupling. The Side Chat drawer (its own session/store, same optimistic
send commands) renders the same component in its footer. `EVICT_MESSAGES`
drops the intent placeholder and the card disappears with it. (The original
cut had no per-card cancel — Stop's `cancelQueued` was the whole-set
withdrawal; a per-card × and its one-uuid server API landed later, see
[single queued-message withdrawal](./2026-12-10-queued-message-single-withdraw.md).)

**The empty-state predicates count docked prompts as data.** Between the REST
ack and the consumed/materialization frames a first send leaves the render
pair empty; `MessageList`'s `showsDefaultEmptyState` and its render gate (which
also carries the Side Chat's custom empty content) conjunct on an optional
`queuedItems` subscription, so "Start a conversation" never flashes over a
message the user just sent.

Lifecycle inheritance is the point of the render-only cut: multi-tab
`message-queued` fan-out, reconnect msgstat seed, interrupt withdrawal,
materialization echo-merge, and disk replay (disk prompts carry `consumedAt`)
all keep working because they read intent or the server, never the render
merge.

## Alternatives considered

**Protocol/server split (the original 方案 B).** Rejected as already-built:
queued-not-published prompts have no ring/seq/`message`-channel membership
since T7b; a new dedicated channel would duplicate the existing
seed/withdrawal/materialization machinery and add protocol surface for zero
behavior gain. The remaining substance of B was exactly this render partition.

**Move every unconsumed placeholder (including pre-ack `sending`).** Rejected:
it changes the idle-send feel (the instant "I sent" bubble would flash as a
dock card for the POST round-trip) and makes the optimistic rollback path a
dock concern. Keeping `sending` in the transcript preserves idle-send behavior
exactly; a queued send's pre-ack bubble is one frame on localhost before the
ack docks it.

**Split the queue count instead of keeping a full-merge accessor.** Rejected:
`countQueuedUserTurns` counts queued + injecting (requeued mirror items
included); recomputing it as "filtered count + dock length" forks the counting
logic and invites drift. One `fullMessages` accessor serves count and export
unchanged.

**Per-card cancel button.** Rejected at the time: the server withdrew the whole
queued set (`drainQueued`), not individual prompts; a per-card × would need a
new server API for a marginal gain over the existing Stop affordance.
**Superseded 2026-12-10:** the single-message withdraw API and the dock card ×
shipped — see [single queued-message withdrawal](./2026-12-10-queued-message-single-withdraw.md).

## Consequences

- A queued prompt is no longer findable by in-panel transcript search until
  materialization — deliberate: search follows the rendered rows, and the
  server search index already excludes unpublished prompts (seq-store only).
  Export still includes them, at their chronological position.
- Right-click rewind/discard lose nothing: queued placeholders never had a
  snapshot anchor (anchors are captured at consumption), so those entries
  were already unavailable for them.
- The transcript no longer grows while prompts queue; the dock does. Scroll
  follow handles this through the existing bottom-stack height publication.
- Cost paid: three old-contract test files asserted the queued bubble inside
  `items`/`messages` (`commands.test.ts`, `session-synchronizer.seq.test.ts`
  T7b-4, `SideChatDrawer.test.tsx`); their assertions now pin the dock
  contract (`queuedItems` present, render pair absent, `fullMessages` keeps
  the entry).
- `snapshot.items` identity stability across `LIVE_TURN_FLUSH` extends to the
  two new fields (same three-ref memo); the no-queued case is allocation-free
  (mirror arrays by reference, shared empty `queuedItems`).

## Testing

- `store.test.ts` — partition contract: exclusion, send-order dock, full-merge
  chronology, pre-ack/consumed/requeued stay, EVICT/TERMINATED clear, flush
  identity, stable empty constant.
- `QueuedMessages.test.tsx` — card render, attachment badges/summary (both
  kinds), preview extraction; `Composer.test.tsx` — row presence and ordering
  ahead of scheduled-sends; `SideChatDrawer.test.tsx` — footer dock, acked-send
  dock contract, empty-state suppression; `MessageList.test.tsx` — empty-state
  suppression with a docked prompt; `queued-dock-overflow.test.ts` — the dock
  column's height cap + scroll contract.
- `placeholder-placement.test.ts`, `queued-placeholder-sweep.test.ts`,
  `user-message-lifecycle.test.ts` pass unchanged — the merge function and the
  intent lifecycle are untouched.
- Live smoke (throwaway instance, native provider, real gateway turn): a
  mid-turn image send docks as a card ("queued image note · 1 image · Queued")
  with zero `.msg-queued` transcript bubbles; at turn end the card leaves and
  the bubble lands at the transcript tail as the next turn starts. Zero
  uncaught page errors. Screenshots were captured in the plan workspace
  during review.
- Frame-level membership probe (rAF sampling of transcript vs dock): the
  first cut measured a 7–16 ms pre-ack list flash and a ~210 ms both-present
  window at materialize; after the fix a 92 s turn shows dock-only membership
  from the send and a single clean swap at materialize, one final row. An
  idle send in the same probe keeps its instant bubble with no dock visit.

## Related

- Feasibility research: `docs/research/2026-11-30-queued-message-above-composer.md`
- Implementation plan: `docs/superpowers/plans/2026-11-30-queued-messages-above-composer.md`
