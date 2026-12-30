# Agent Note: Computer Use model-visible screen watch (`cua_watch`)

Status: implemented

## Problem

The panel can already show a live desktop/monitor stream, but that stream is
user-facing only: its JPEG frames travel over the host's binary panel-media
channel and never enter model context. The model still saw the screen as a
single window screenshot, so it could not see a short change over time (a
spinner, a transition, a scrolling list, an animation) or the whole desktop
without taking several `cua_screenshot` calls of one window at a time.

The gap list item "model-visible live screen" asked for the closest thing the
model interface allows. The model interface is Anthropic Messages API
request/response: there is no realtime audio/video or WebSocket input channel
for the model in this codebase. Tool results can carry MCP image content
blocks, which the host stores as durable image references and sends in the
next request, bounded by 8 images / 20 MiB per result and the shared 28M
base64 request-media budget. A "live" model view therefore has to be a bounded
burst of frames returned by a tool call, not a subscription.

## Decision

Add one model tool, `cua_watch`, that samples a bounded burst of frames and
returns them as standard image content blocks, plus an opt-in `actionFrame`
configuration that attaches one post-action frame to input results.

- **Interface**: `cua_watch { target?: "window" | "desktop" | "monitor",
  window_id?, monitor_id?, fps?: 1–4 (default 2), duration_ms?: 500–5000
  (default 1500), max_frames?: 1–8 distinct frames (default 4), max_side?:
  160–960 (default 480) }`. The result is one JSON text summary (target, ids,
  fps, duration, `skipped` total, reason, and per-frame `index`, `tMs`,
  `width`, `height`, `capturedAt`, `mimeType`, `skipped`) followed by up to
  `max_frames` image blocks in time order (JPEG for desktop/monitor streams;
  the helper's PNG or JPEG for window screenshots). Frames appear in the
  model's next turn; a fresh burst is another call. Identical consecutive
  samples are collapsed into `frames[].skipped` and the summary `skipped`;
  `reason` is `max_frames`, `duration`, `stream_stopped`, or `sample_limit`.
  Argument values are validated (`INVALID_ARGUMENT` for missing, irrelevant,
  or out-of-range values; wrong types are rejected by the tool schema) before
  any approval prompt; unknown extra keys are stripped by the host's non-strict
  tool schema like in every other tool. The tool is read-only (`readOnlyHint`)
  and records a normal activity entry.
- **Window target** (default): samples the active window (or `window_id`)
  through a direct helper `screenshot` call `{ windowId, maxSide }` (no
  `preview` bytes, no capture/preview registration) under the window
  application's lease. It never changes the active target, the capture LRU,
  the preview, or panel state; a `DISPLAY_CHANGED` failure still invalidates
  the observation as usual. Without a grant the existing application approval
  prompts. `fps` is an upper bound because each sample is a real screenshot;
  samples stop at `duration_ms`, `max_frames` distinct frames, or the
  12-screenshot burst cap (`sample_limit`). Each sample still creates a helper
  capture record (the helper keeps the latest 32 globally), so several long
  bursts can evict an older helper capture and make a stale `capture_id` fail
  with `STALE_SNAPSHOT` (take a fresh screenshot).
- **Desktop / monitor target**: needs helper `capabilities.stream`
  (`STREAM_UNSUPPORTED` on old helpers, checked before any approval prompt;
  the helper is started first with `ping` when watch is the first call so the
  capability read is real) and a new `'screen'` `AccessPurpose` backed by a
  synthetic `SCREEN_CAPTURE_IDENTITY` (`id: screen-capture`, name `Screen
  capture (all monitors)`, no path or matching attributes). A `monitor_id` is
  checked against the helper's reported monitor ids before approval
  (`INVALID_ARGUMENT`). Its approval dialog has screen-specific copy covering
  all monitors and warning that protected desktops are not captured. The
  identity lives in the same `permissions.v1` document as applications, never
  merges with a real application record, and is listed and revoked through the
  existing session / always-allow controls; no new permission kind is
  introduced. The burst calls `streamStart { target, monitorId?, fps, maxSide,
  quality: 60, maxFrameBytes: 131072 }`, polls `streamFrame { streamId,
  sinceSeq }` at `max(50, round(500 / fps))` ms, and always `streamStop`s in a
  `finally` without the lease signal so revocation or cancellation still stops
  the helper stream. It does not touch the session's panel stream: the helper
  allows two concurrent streams, the panel stream is never stopped to make
  room, and a third stream surfaces `STREAM_LIMIT`. A 1.5 s first-frame grace
  beyond `duration_ms` covers WGC startup; no frame at all fails with
  `NO_FRAMES`. A `state: "error"` or `error` payload propagates the helper
  code; a stopped stream reason maps `desktop_locked` to
  `NO_INTERACTIVE_DESKTOP` and `monitor_changed` to `DISPLAY_CHANGED`.
- **Host limits**: image blocks go through the same MCP result projection as
  `cua_screenshot` (≤8 images per result, ≤5 MiB and ≤8000 px per image,
  ≤20 MiB decoded per result, shared 28M base64 request-media budget); when
  the history exceeds the budget the host request funnel offloads the oldest
  media occurrences to text placeholders rather than failing the call (see
  [request media budget offload](2026-12-30-request-media-offload.md)).
- **Optional `actionFrame` config** (`computer-use.claude-react-web.actionFrame`,
  boolean, default `false`): `cua_click`, `cua_drag`, `cua_scroll`, `cua_type`,
  and `cua_key` append one post-action frame (direct helper `screenshot`,
  ≤480 px, no preview bytes) to the same tool result. Best effort: a failed
  capture never fails the action and never changes the active target, the
  capture LRU, or the preview; a `DISPLAY_CHANGED` failure still invalidates
  the observation as usual, and each frame adds a helper capture record like a
  window `cua_watch` sample.

## Alternatives considered

- **Feed the panel live stream to the model.** The panel stream is a
  host-managed binary channel sized for a human viewer (up to 8 fps, latest
  frame wins, no history). The model cannot subscribe to it and has no
  realtime input; pushing frames into a request would need a model-side
  streaming API that the provider does not have. Rejected as impossible on the
  current interface.
- **Continuous background watch / persistent stream for the model.** A model
  turn is request/response; frames captured between turns would be stale
  before the next request and would spend the shared media budget without the
  model asking. Bounded bursts keep cost, latency, and privacy proportional to
  what the model requests.
- **Return base64 images inside text JSON.** The host already projects MCP
  image blocks into the image store with validation, dedupe, and request-media
  accounting; a JSON blob would bypass that pipeline and arrive as unusable
  text. Rejected.
- **A separate permission kind for screen capture.** The existing application
  consent store already has session/always/deny/revoke/audit semantics and
  cross-host synchronization; a synthetic application identity reuses all of
  it (including the panel's authorized-apps list and Plugin Center revoke)
  without adding a permission surface. The trade-off is that the panel labels
  it like an application row.
- **Auto-attach a frame to every input action by default.** That doubles the
  image count and token cost of routine input steps even when the model does
  not need visual confirmation. It is opt-in (`actionFrame`, default false)
  while `cua_watch` remains the explicit way to look at change over time.
- **Force JPEG for window frames.** The helper returns PNG unless its image
  byte budget forces JPEG, and the plugin has no encoder of its own. The host
  accepts PNG and JPEG image blocks, so window bursts pass the helper format
  through (the tool summary carries each frame's `mimeType`) while
  desktop/monitor streams are JPEG. Rejected adding an encoder or another
  helper change for no behavioral gain.

## Consequences

- The model can see short changes and the whole desktop/monitor, at the cost
  of an explicit tool call and image-budget usage (default 4 frames at 480 px).
  The first desktop/monitor call prompts for a screen grant; revoking it
  (session or always) stops further bursts and aborts an in-flight stream.
- No helper change was needed: the WGC stream protocol from the panel live
  stream already provides `streamStart`/`streamFrame`/`streamStop`. Old
  helpers fail desktop/monitor bursts with `STREAM_UNSUPPORTED`; window bursts
  work on any helper.
- The panel stream and the model watch are independent; a concurrent panel
  stream can consume one of the two helper stream slots and make a
  desktop/monitor watch fail with `STREAM_LIMIT` rather than interrupting the
  user's live view.
- The model still has no realtime video interface. `cua_watch` is bounded
  sampling; true streaming model input would need a realtime model API and is
  out of scope.

## Related

- [Computer Use live screen stream](2026-12-26-computer-use-screen-stream.md)
- [Computer Use app authorization](2026-12-17-computer-use-app-authorization.md)
- [Computer Use screen overlay](2026-12-27-computer-use-screen-overlay.md)
- [Plugin tool results carry image content blocks](../architecture/2026-12-16-plugin-tool-image-results.md)
