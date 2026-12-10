# Agent Note: Single queued-message withdrawal (dock card ×)

Status: implemented

## Problem

Queued prompts render as dock cards above the composer
([queued messages above composer](./2026-11-30-queued-messages-above-composer.md)).
The cards were read-only: the only withdrawal affordance was Stop
(`interrupt({ cancelQueued: true })`), which aborts the in-flight turn AND
withdraws every queued prompt. A user who queued the wrong message while a
long turn was running had no way to cancel just that message without killing
the turn.

The original dock decision rejected a per-card cancel because the server only
had a whole-set `drainQueued`. This note records the reversal: the server now
has a one-uuid withdrawal, and the dock card carries a ×.

## Decision

**A single-message withdrawal route, reusing the interrupt's withdrawal
bookkeeping over a one-element set.**

- `POST /sessions/:id/messages/:messageUuid/withdraw` →
  `SessionManager.withdrawQueuedMessage(id, uuid)`, under the per-session
  `opLock` (serializes with sends). Returns `{ withdrawn: 1 }`; `{ withdrawn:
  0 }` when the uuid is already in the capped `withdrawnUuids` window
  (double-click / retry idempotency); 409 when the prompt is not queued
  (already consumed, already started, or never ours).
- Two queue sources, mirroring `interrupt({ cancelQueued })`:
  1. `TranscriptWriter.takeQueued(uuid)` — a queued-not-published op (the dock
     card). Splices one op and preserves the order of the rest. A take racing
     `materializeQueued` is caught by its `queued.includes` guards.
  2. `ProviderSessionHandle.withdrawQueuedInput(uuid)` — a materialized prompt
     still in the provider's host input queue (the dimmed transcript bubble).
     The native core's `withdrawQueued(uuid)` splices one neutral prompt,
     refuses the parked `pendingDurableInitial` head (its durable-append retry
     owns it), deletes the arrival stamp, and fires the terminal `'failed'`
     persistence outcome so the adapter drops that prompt's host pairing and
     the manager releases its send lease.
- Bookkeeping is the interrupt withdrawal path, one uuid at a time: durable
  `withdrawn` commit for a queued-not-published op, attachment lease release,
  `removeFromHistory` + `evictTranscriptAndBroadcast` (covers an op whose seq
  was allocated mid-materialization), `promptUuids` / `dispatchLedger` /
  `pendingSnapshotAnchors` prune, the capped `withdrawnUuids` reconnect seed,
  and a one-uuid `messages-withdrawn` frame. `pendingTurns` is untouched: the
  running turn keeps its owed result, and the pump's result branch re-reads
  `queueDepth` for whether another turn is pending.

**Ordering and pairing constraints (the non-obvious parts).**

- The durable `withdrawn` commit is awaited BEFORE the withdrawal broadcast.
  `publishQueued` may still have a `message-queued` frame on the writer's
  dispatchQueue; broadcasting first would let it re-create the dock card after
  the eviction landed. A failed commit is logged and the withdrawal still
  broadcasts, matching `interrupt()` (leases are kept for recovery).
- The adapter snapshots the host pairing BEFORE calling the core. The core's
  `'failed'` outcome runs the host callback synchronously, which forgets the
  pairing; the returned host message must still resolve afterwards.
- Attachment lease release differs by source: source 2 releases through the
  `'failed'` outcome callback (per-uuid delete, naturally idempotent); source 1
  (never dispatched) is released explicitly after the durable commit.

**Client.** `QueuedMessages` gains an optional `onCancel(uuid)`. An acked card
(`item.sending` false) renders a 12px × in the scheduled-chip-cancel register;
a still-sending card does not — its server uuid may not exist yet and the POST
is still in flight. Chat and the Side Chat drawer post the route and toast
`queued.cancelFailed` on a 409/network failure. No optimistic removal: the
`messages-withdrawn` frame is authoritative (it also heals the multi-tab and
reconnect cases), and the round-trip is local. Stop keeps its whole-set
semantics.

## Alternatives considered

**Keep Stop-only.** Rejected: cancelling one message would abort the running
turn, which is the exact cost the feature removes.

**Remove the card client-side and let the server run the prompt.** Rejected:
the model would still consume and answer a message the user believes they
cancelled.

**Filter the existing transfer drain (`drainQueuedInput`) and re-enqueue the
siblings.** Rejected: the transfer drain releases every drained prompt's host
pairing silently and deletes their arrival stamps; re-enqueueing re-pairs and
re-stamps, churning every sibling's identity for a one-message operation. A
dedicated core method makes the host/send-lease outcome exactly one message.

**Also add a × on the dimmed transcript bubble (published, unconsumed).** The
server route is already uuid-generic and covers that leg, but the bubble has no
per-message action surface today. Deferred rather than carrying a second UI
design; the dock card is the surface the feature was asked for.

**Cancel while `Sending`.** Rejected: the client's placeholder id is the
clientOperationId, not the server uuid, and the send may not have been
accepted. The card becomes cancellable as soon as it reads Queued.

## Consequences

- The dock × covers prompts queued behind the CURRENT turn (pre-
  materialization). Once a turn ends, remaining prompts materialize into the
  transcript as dimmed bubbles; they still can only be withdrawn with Stop
  until a bubble entry point ships.
- A cancel racing the pump's consumption returns 409 with a toast; the bubble
  proceeds normally. Duplicate clicks / retries are absorbed by the idempotent
  0 response.
- A withdrawal while a transcript rebuild quiesces finds neither queue and
  409s (the quiesce already drained both legs).
- The per-card-cancel rejection in the dock note is superseded here; the dock
  layout, partition, and instant mount/unmount contracts are unchanged.

## Testing

- `transcript-writer.test.ts` — `takeQueued` single/order/unknown; a take
  mid-materialization is not dispatched (single-op F1).
- `native-session.test.ts` — `withdrawQueuedInput` removes one host prompt,
  leaves siblings, returns null for unknown/duplicate; the parked durable head
  is refused.
- `native-host-frame-adapter.test.ts` — the ORIGINAL host object is returned
  after the pairing snapshot; only the target fires `'failed'`.
- `session-manager.test.ts` — one-uuid frame, sibling survives for Stop,
  idempotent 0, 409/404.
- `sessions-messages.test.ts` — route 1/0/409 mapping.
- `QueuedMessages.test.tsx` — × only on acked cards, callback uuid;
  `Composer.test.tsx` — prop wiring; `SideChatDrawer.test.tsx` — the drawer
  posts the withdraw route for its session.
- Gates: typecheck, vitest, lint, `verify:i18n-copy` (new `queued.cancel` /
  `queued.cancelFailed` keys), `verify:agent-notes`.

## Related

- [Queued prompts render above the composer](./2026-11-30-queued-messages-above-composer.md)
- `.agents/docs/ws-rest-protocol.md` — the route and the extended
  `messages-withdrawn` contract.
- `.agents/docs/native-provider.md` — `withdrawQueuedInput` / `withdrawQueued`.
- `.agents/docs/server.md` — the manager's one-uuid withdrawal path.