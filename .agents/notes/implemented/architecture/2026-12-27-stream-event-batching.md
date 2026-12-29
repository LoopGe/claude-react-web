# Agent Note: Batched live stream-event frames (`streamEventsV1`)

Status: implemented

## Problem

Every live `stream_event` delta from the pump was serialized and sent as its own
`kind: 'message'` WebSocket frame, then parsed and dispatched into the client
store individually. The client already coalesces *rendering* at the 80 ms
`LIVE_TURN_FLUSH` cadence, but wire JSON, WebSocket frames, `JSON.parse` and
store transitions still scaled with the raw event count — expensive in bursty
subagent/interleaved streams and fast token cadences.

`scripts/bench-streaming.ts` modelled the cost: batching 30k deltas by 16
reduced frames 30k → 1.9k, bytes 6.19 → 2.86 MiB, server `JSON.stringify`
23 → 6.9 ms and client `JSON.parse` 58.6 → 11.2 ms.

## Decision

- **New additive WS frame** `stream-events` (`shared/ws-protocol.ts`):
  `{ kind: 'stream-events', sessionId, items: [{ parent_tool_use_id?, uuid?,
  receivedAt?, event }] }`. No seq/generation, never in the history ring or
  replay — live-only like individual `stream_event` frames.
- **Capability negotiated in hello**: `WS_CAPABILITY_STREAM_EVENTS =
  'streamEventsV1'`; `useWsHub` advertises it. Connections without the
  capability keep the exact legacy per-event `message` path. Plugin
  subscribers still receive raw events because batching lives in
  `server/stream-event-batcher.ts` (composed by `server/frame-bridge.ts`), not
  in the pump/manager.
- **Per-connection, per-session batcher** in `server/stream-event-batcher.ts`,
  composed per subscription by `frame-bridge.ts`:
  `16 ms` window (one animation frame), max `16` items, max ~`256 KiB` estimated
  payload; first event arms the timer, count/bytes caps flush immediately.
  Pending items flush **before** any durable/control frame on the primary
  channel and before the `session-cleared` side-channel boundary
  (`transcript-rebased`/`rebuild-waiting` included), so wire order stays
  delta* → final / delta* → clear. Teardown drops pending items and clears the
  timer. Exportable constants/metrics live beside the batcher; `frame-bridge.ts`
  re-exports its constants/types/factory for existing imports.
- **Client batch reducer**: `SessionSynchronizer` handles `stream-events` with
  one `STREAM_EVENTS_BATCH` action. `message-pipeline.applyStreamEventsBatch`
  reuses `live-turn.updateLiveTurnForEvent` (the field-level core also used by
  the single-message path) and folds only the effects a stream event actually
  has — `eventCount`, `apiRetry` clear, main-thread `thinkingTokens` clear on
  `content_block_start`, live-scope draft accumulation, pending-consumed prune
  and the end-of-message drain/reconcile — producing one store snapshot/emit
  for the whole batch. Order across main and `agent:<toolUseId>` scopes is
  preserved by item order.
- **Metrics**: `ws_frames_sent{kind='stream-events'}`,
  `ws_stream_event_batches`, `ws_stream_event_batch_items`,
  `ws_stream_event_batch_flushes{reason}`, histograms
  `ws_stream_event_batch_size` / `ws_stream_event_batch_serialize_ms`.
  `pump_stream_event_total` still counts input events for ratio tracking.

## Alternatives considered

**Batch at `session-pump` by synthesizing an SDK message (`stream_event_batch`).**
Rejected: a fake SDKMessage would leak into plugin subscribers, transcript
normalization/ring guards and capability checks; legacy tabs would need
unbatching at the bridge anyway.

**Timer-coalesce in `parseSseStream` only.** Rejected as the primary fix: it
merges only adjacent same-block deltas (already done within a read chunk), does
not merge across scopes/event kinds, and delays raw SSE consumption without
reducing client store dispatches.

**New client-side ETag/frame store only.** Rejected: doesn't reduce wire
frames or server serialization.

**Move batch serialization to the pump/shared layer.** Deferred: frame-bridge
per-connection serialization duplicates work across tabs, but multi-tab
sessions are rare and the bridge owns capabilities/ordering cleanly; revisit
if multi-tab metrics show it matters.

## Consequences

- Capable clients receive far fewer frames/parse calls and one store emit per
  batch; legacy clients are byte-for-byte unchanged.
- A lone delta adds at most the 16 ms window; the first-token/durable ordering
  is preserved and `session-cleared` cannot be overtaken by a pending batch.
- The batching window only lives while a batch is pending; timers are unref'd
  and cleared on unsubscribe/close. `stream-events` never replays, so a
  reconnect still reconciles via the durable assistant/result frames and the
  seq window.
- Tests: `server/stream-event-batcher.test.ts` covers the timer/item/char caps,
  teardown/dispose and stopped-channel handling without WebSocket plumbing, and
  `server/frame-bridge.test.ts` covers capability fallback, wire-order barriers
  and subscription integration; reducer parity and synchronizer single-emit
  tests pin client behavior.
