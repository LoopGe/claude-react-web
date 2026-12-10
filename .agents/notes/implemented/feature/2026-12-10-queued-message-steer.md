# Agent Note: Queue-first sends + explicit per-card steer

Status: implemented

## Problem

Mid-run steering was an implicit, global behavior: the `steering` setting
(Global Settings → Server) defaulted ON, and every plain-text send that landed
while a turn was active was injected into that turn at the next tool boundary
(`trySteerMessage` in `dispatchUserMessage`). Users who expected a normal
"send queues behind the running turn" flow got their message folded into the
current reply instead, with no per-message control. The setting was a single
global switch — it could not express "queue this one, steer that one".

## Decision

**Sends always queue. Steering becomes an explicit action on the queued
message card, and the global setting is deleted.**

- The `steering` config key is removed from `ConfigFile` / `ServerConfig` /
  `DEFAULTS` / `WRITABLE_CONFIG_KEYS`, from `FullServerConfig`'s wire type, and
  from the Global Settings Server tab (with its five i18n keys). Existing
  `config.json` files that still carry the key are read as unknown keys and
  ignored; PUT /config no longer accepts it (silently, like every non-writable
  key). No migration is needed because the key has no remaining effect.
- `dispatchUserMessage` no longer calls a steer hook. A mid-turn prompt takes
  the existing queued-not-published route (writer queue, `message-queued`
  frame, dock card), materializes at the turn terminal, and then runs as an
  ordinary turn. A prompt sent while idle is unchanged (synchronous direct
  hand-off).
- `SessionManager.steerQueuedMessage(id, uuid)` + `POST
  /sessions/:id/messages/:messageUuid/steer` promote ONE queued-not-published
  prompt. The manager method holds the session `opLock` and then runs on the
  writer's dispatch chain via the new `TranscriptWriter.runSerialized`, so a
  prompt `takeQueued` still finds is guaranteed unpublished (no seq, no ring)
  — the inverse of the withdrawal race, where a take may interleave a
  materialization's fsync. The callback is synchronous by contract (an await
  would stall every later dispatch commit).
- Admission is the old `trySteerMessage` gate minus the global switch:
  provider `enqueueSupplement`, text-only content, non-empty, non-slash
  invocation, and a live turn. On success the method stamps `steeredAt`, puts
  the message in `steeredInFlight`, records the steered sidecar entry,
  rewrites the dispatch-ledger entry to `supplement` (keeping the op's
  ordinal), prunes the queued route's `promptUuids`/snapshot-anchor entries,
  and calls `pushToSession` — seq + ring + broadcast, so the dock placeholder
  is consumed by the exact-uuid echo and the bubble renders with the
  injecting chip. On refusal it restores the op at its original queue position and returns
  false.
- The route returns `{ steered: boolean }`, not an error, for a refusal: the
  prompt keeps its ordered queue slot and runs normally. The client turns
  `false` into a light info toast ("the turn already ended — the message will
  send in order"). HTTP errors remain for transport failures.
- **Client surface**: only the composer dock cards. `QueuedMessages` gains
  `onSteer`; an acked card shows a zap button. It is rendered DISABLED with a
  reason tooltip for messages that can never steer (any attachment block,
  slash invocation; the check mirrors the server via
  `isSteerableUserText`/`isSlashInvocation` and strips the injected
  `[mention-context]` prefix first). Sending cards render no button (no
  server uuid yet). Chat and the Side Chat drawer post the route; the button
  is hidden when the session's provider reports `steeringSupported === false`.
  No optimistic removal: the server's materialization broadcast is
  authoritative.

## Alternatives considered

**Keep the setting and invert its default (queue-first, opt-in steer).**
Rejected: the setting only controlled an implicit action; once steering is a
per-card button there is nothing left for a global switch to express. Keeping
it would leave a dead knob and two sources of truth.

**Composer-level "steer send" button (send the draft immediately).**
Rejected by the user in favor of the post-send card action: queue-first is
then the unconditional default, and steering is a deliberate promotion of an
already-visible queued message. A composer button could be added later
without changing the server contract.

**Steer a materialized host-queue prompt too (the dimmed transcript bubble).**
Deferred: the dock card is the requested surface and exists exactly during
the window where the prompt belongs to the current turn. Once materialized,
a prompt is the next turn's head; promoting it would need a per-bubble action
surface and a host-queue withdraw/reinject pair. The route is uuid-based and
can grow that leg later.

**Treat a refusal as 409 and toast an error.** Rejected: a turn ending
between render and click is a normal race, and the prompt is not lost — an
error would misrepresent it. `{ steered: false }` + info toast matches the
user's chosen feedback.

**Let a queued op steer from the client by sending a duplicate prompt.**
Rejected: it would leave the original queued (double answer) and lose the
steering stamps/durable sidecar.

## Consequences

- The dock steer covers prompts queued behind the CURRENT turn
  (pre-materialization). After a turn ends, remaining prompts materialize and
  are steerable only if the next turn is already running AND a bubble action
  exists — it does not yet (same scope boundary as single-message withdrawal).
- The request must not race materialization in a way that duplicates the
  message: that is why the operation runs on the writer's dispatch chain
  rather than only under `opLock`. `runSerialized` keeps the writer's
  `hasPendingWork` accounting honest for teardown.
- An undelivered explicit steer behaves exactly like the old automatic steer:
  the turn-end fallback requeues it as a normal next-turn prompt
  (`requeuedAt` → the bubble returns to the queued→consumed flow), and a
  rebuild quiesce preserves it as a `supplement` replay entry.
- The old config toggle's test is deleted; `steeringSupported` remains in
  `SessionInfo` (the button gate). Memory-recall supplements are unaffected
  (they never went through the user-facing switch).
- A user with `steering: false` in an old config sees the queue-first default
  either way; a user with `steering: true` loses automatic injection, which is
  the requested behavior change.

## Testing

- `session-manager-steering.test.ts` — mid-turn sends queue (no supplement,
  no ring append, prompt uuid recorded); explicit steer publishes + stamps +
  prunes; refusal paths (unknown uuid, settled turn, admission closed, no
  provider member, slash invocation) restore the op; delivery/turn-end/
  interrupt/seq-window suites drive the steer explicitly.
- `session-manager.test.ts` — rebuild drain-preserve tests promote their
  supplement via `steerQueuedMessage`.
- `server/providers/native/e2e-thinking-effort.test.ts` — the two native
  steering e2e tests send + steer explicitly; the injected/requeued
  transitions are unchanged.
- `server/providers/native/e2e-slash.test.ts` — the mid-turn `/compact`
  bypass test now asserts an explicit steer is refused.
- `sessions-messages.test.ts` — route forwards the uuid, returns
  `{ steered: true|false }`.
- `QueuedMessages.test.tsx` — enabled zap on acked text cards, disabled zap
  with the reason on attachment/slash cards, mention-prefix prose is
  steerable, no action without the handler; `Composer.test.tsx` prop wiring;
  `SideChatDrawer.test.tsx` posts the steer route.
- Gates: all typecheck configs, affected vitest files, eslint,
  `verify:i18n-copy` (new `queued.steer*` keys, five removed
  `global.server.steering*` keys), `verify:agent-notes`.

## Related

- [Single queued-message withdrawal](./2026-12-10-queued-message-single-withdraw.md)
  — the same dock-card action register and the race analysis this method
  inverts.
- [Queued prompts render above the composer](./2026-11-30-queued-messages-above-composer.md)
- `.agents/docs/server.md` — the manager's queue and explicit-steer paths.
- `.agents/docs/ws-rest-protocol.md` — the steer route contract.