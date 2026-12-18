# Agent Note: Outbound session subscription for in-process App Plugins

Status: implemented

## Problem

A server-half App Plugin could drive a native session (`ctx.session.send`,
`interrupt`, `compact`) but could not observe what the session produced. The
v1 subprocess runtime had an outbound stream (`sessions.subscribe` host call +
`peer.notify('sessions.event', …)`) built for chat bridges such as a Feishu bot,
but retiring the v1 runtime removed that surface too. The session fan-out map
(`Session.pluginSubscribers`) and the pump / ordered-rebuild reset fan-outs
stayed in place with no writer.

Without an outbound stream a chat-bridge plugin cannot relay an assistant
reply back to its chat: the "session → plugin" direction is cut. The
independent `feishu.bridge` marketplace plugin is the motivating consumer.

## Decision

Plugin API **2.6** adds `ctx.session.subscribe(sessionId, onEvent)`, gated by
the existing `sessions.read` permission. The host API version constant
(`shared/app-plugins/manifest.ts`) and the published SDK's copy
(`PLUGIN_API_VERSION`) move to `2.6.0`; the SDK package and testkit bump with
it.

- `SessionManager.subscribePluginFrames(id, onFrame)` attaches a keyed
  `Subscriber` to the live session's `pluginSubscribers` map and returns a
  release handle (or `null` for an unknown/dormant session). It deliberately
  stays separate from browser `subscribers`, so a plugin handler cannot block
  browser queue semantics or count as an ordered-rebase capability blocker.
  `endAllSubscribers` ends the map on session teardown and runs the optional
  `onEnd` callback (an explicit `unsubscribe()` is silent), so the activation
  registry can drop its entry and the plugin can learn the session went away.
- `server/app-plugins/runtime-v2/session-subscriptions.ts` owns one
  activation's subscriptions. `toPluginSessionEvent` maps the pump-filtered
  frames to `PluginSessionEvent`:
  - `{ kind: 'message', sessionId, message }` for the same SDK-shaped frames
    browser subscribers see (`assistant` / `user` / `result` / broadcastable
    `system` / `stream_event`);
  - `{ kind: 'transcript-rebased', sessionId, reason, generation, headSeq, … }`
    for the ordered-rebuild reset envelope, forwarded directly because an
    in-process handler needs no wire capability negotiation (v1's
    `reset-required` branch is gone);
  - `{ kind: 'session-ended', sessionId }` when session teardown calls `end()`
    (the registry releases the entry first);
  - host-only `rebuild-waiting` frames are dropped.
  A handler that throws or returns a rejecting promise is caught, logged, and
  never breaks the session broadcast; later frames still arrive.
- `createHostServices` exposes the service behind `checker.assert('sessions.read')`
  and returns the registry so the pool sweeps it in `disposeTools`. The pool
  wraps `ctx.session.subscribe` with `scope.effect`: the subscription is
  released on deactivation in LIFO order, the plugin's returned
  `unsubscribe()` reverts it early, and a call after teardown (scope closed)
  is refused with `{ ok: false, error: 'plugin is not active' }` and a warning,
  matching the closed gate on the other host registrations.
- Unknown or dormant sessions return `{ ok: false, error }` rather than
  throwing, so a bridge can retry once the session is live; permission denial,
  an empty `sessionId`, or a non-function handler still throws like every
  other `ctx.session` method.
- The public SDK types live in `packages/plugin-api/src/types.ts`
  (`PluginSessionMessage`, `PluginSessionEvent`,
  `PluginSessionSubscribeResult`); the host mirrors them in
  `server/app-plugins/runtime-v2/types.ts`. The plugin-testkit context gains a
  default no-op `session.subscribe`.

## Alternatives considered

**Reuse `SessionManager.subscribe()` / browser subscribers.** It returns an
async iterable queue and participates in the ordered-rebase capability hub;
attaching plugins there would make plugin queue state part of browser-tab
capability decisions and add an async pump loop per subscription. The
dedicated `pluginSubscribers` map already existed for this purpose and its
fan-outs still run in the pump and the ordered-rebuild path.

**Restore the v1 JSON-RPC `sessions.subscribe` host call.** The stdio
subprocess runtime and `RpcPeer` are deleted; resurrecting them for one
surface would reintroduce the retired architecture. In-process callbacks
replace the wire, and the callback return handle replaces the
`sessions.unsubscribe` round-trip.

**Keep capability negotiation (`orderedRebase` / `reset-required`).** That
flag only existed because one plugin process could be older than the host
protocol. In the v2 in-process contract the plugin compiles against a fixed
API range (`engines.pluginApi ^2.6.0`), so a typed reset envelope can always
be delivered.

**Expose frame-correlation metadata (the send's uuid on result frames).** The
native provider's neutral result frame has no `user_message_uuid` today; adding
one is a separate provider/adapter change. `ctx.session.subscribe` delivers
the existing frames unchanged and the plugin owns turn correlation.

## Consequences

- Plugin API 2.6 is purely additive; manifests declaring `^2.0.0`–`^2.5.0`
  still load on a 2.6 host. Plugins that need the outbound stream must declare
  `^2.6.0` (older hosts reject them as `incompatible`).
- A subscription targets a live session only. Dormant sessions return
  `{ ok: false }`; a bridge must keep the target session live or re-subscribe
  after it resumes. Session teardown ends the subscription and emits
  `session-ended` (explicit `unsubscribe()` does not), so a bridge can drop
  its handle without re-subscribing on every message (which would accumulate
  EffectScope entries).
- Frames carry no "which send triggered this turn" tag; bridges correlate
  pending requests themselves. `feishu.bridge` pairs replies FIFO per session
  and documents that a dedicated session is the reliable configuration.
- The decision record supersedes the v1 removal note for this capability; the
  2026-09-03 Feishu design spec in `docs/superpowers/specs/` remains the
  background for the original bridge scope.
