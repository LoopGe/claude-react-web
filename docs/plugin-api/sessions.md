# Sessions: `ctx.session`

A server-half plugin reaches native sessions through `ctx.session`. Every
method is permission-gated per call; in-process access is consent + feature
flags, not a sandbox.

| Method | Permission | Notes |
| --- | --- | --- |
| `read(sessionId)` | `sessions.read` | Coarse metadata `{ provider, cwd, model? }`, or `null` for an unknown session. Never the transcript. |
| `send(sessionId, text)` | `sessions.send` | Enqueue a user-text turn (same path as the composer). 1–20 000 chars. The session must be live. |
| `interrupt(sessionId)` | `sessions.interrupt` | Interrupt the session's current turn. |
| `list()` | `sessions.read` | Live-session activity snapshots. |
| `contextUsage(sessionId)` | `sessions.read` | Cached context-usage snapshot. |
| `compact(sessionId)` | `sessions.compact` | Compact an idle session; returns the fresh session id. |
| `subscribe(sessionId, onEvent)` | `sessions.read` | Subscribe to a **live** session's outbound event stream. Added in plugin API **2.6**. |

## Outbound subscription (`ctx.session.subscribe`)

```ts
const res = ctx.session.subscribe(sessionId, (event) => {
  if (event.kind === 'transcript-rebased') {
    buffer = '' // discard accumulated turn state
    return
  }
  if (event.message.type === 'assistant') { /* read text blocks */ }
  if (event.message.type === 'result') { /* turn complete */ }
})
if (!res.ok) {
  // session unknown or not live (dormant) — retry after the session resumes
  ctx.log.warn(res.error)
}
```

- **Live sessions only.** The subscription attaches to the live session's
  plugin fan-out; an unknown or dormant session returns `{ ok: false, error }`
  instead of throwing (permission denial, an empty `sessionId`, or a
  non-function handler throws, like the other methods). Subscribe before
  `send` when a turn is about to be driven.
- **Event shape.** `PluginSessionEvent` is one of:
  - `{ kind: 'message', sessionId, message }` — the same SDK-shaped frame the
    pump fans out to browser subscribers (`assistant` / `user` / `result` /
    broadcastable `system` / `stream_event`), already filtered by the pump;
  - `{ kind: 'transcript-rebased', sessionId, reason, generation, headSeq, … }`
    — the ordered-rebuild reset envelope. Discard buffered state on a reset;
    the next generation's frames follow it;
  - `{ kind: 'session-ended', sessionId }` — session teardown (unload/delete)
    ended the subscription. Drop the handle and re-subscribe once the session
    is live again. An explicit `unsubscribe()` does not emit this.
  Host-only `rebuild-waiting` control frames are not delivered.
- **Correlation is the plugin's job.** Frames are the raw live stream; the
  host does not tag which plugin send a frame answers. A bridge should track
  its own pending turns (for example FIFO per session) and ignore results for
  turns it did not trigger, or bind a dedicated session.
- **Isolation.** A throwing or rejecting `onEvent` is logged and ignored; it
  never breaks the session broadcast or stops later frames.
- **Lifetime.** Each subscription is tied to the activation: disabling,
  reloading or uninstalling the plugin releases it automatically. The
  returned `res.unsubscribe()` is idempotent and ends it earlier. Calling
  `subscribe` after teardown returns `{ ok: false, error: 'plugin is not active' }`.

Manifest: declare `"sessions.read"` in `permissions` and
`"pluginApi": "^2.6.0"` (older hosts reject it as `incompatible`).
