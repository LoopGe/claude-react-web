# Agent Note: Computer Use live screen stream (desktop/monitors over binary panel media)

Status: implemented

## Problem

Computer Use could show only a single "latest screenshot" preview in its panel:
the preview rules poll a window screenshot every 250 ms–60 s and hand the JPEG
through the small JSON panel-state stream / on-demand `preview` RPC. That is
enough for a thumbnail, not for watching the desktop while the assistant works,
and it cannot show a whole desktop or several monitors at all. The panel also
had no way to receive anything larger or more frequent than a small JSON state
object: panels only read `sessionRpc` data and `app-plugin-panel-state` frames.

Route D therefore had to add (1) full-screen / multi-monitor capture and (2) a
host binary WebSocket/MessagePort channel for plugin panels. The approved
choices were full desktop/monitor capture (not window-only) and a host binary
stream channel (not RPC polling), with panel-side start/stop and defaults of
4 fps, 480 px, JPEG quality 60, ≤128 KiB frames, 10 s idle stop, and a 30 min
hard TTL.

## Decision

The feature is a **panel-only, user-initiated** live view: no model tool, no
activity entry, no application grant involved, no audio, no recording, and no
frames persisted or written to logs/model context. It is split into three
additive layers; old hosts hide the section, old helpers report
`STREAM_UNSUPPORTED`, and the plugin manifest keeps `pluginApi: "^2.9.0"` so
an older host still loads the plugin and simply hides the feature.

### Helper: WGC monitor stream (`native/src/StreamService.cs`, helper 0.5.0)

- `hello.capabilities.stream` (`{supported, maxFps: 8, maxSide: 960,
  maxFrameBytes: 131072, formats: ["image/jpeg"], targets: ["monitor",
  "desktop"]}`) and `environment.displays` (per-monitor `MonitorInfo`).
- `streamStart { target: "desktop" | "monitor", monitorId?, fps?, maxSide?,
  quality?, maxFrameBytes? }` validates ranges (fps 1–8, maxSide 160–960,
  quality 40–80, maxFrameBytes 8 KiB–128 KiB), resolves monitors, refuses when
  WGC is unavailable (`STREAM_UNSUPPORTED`), requires an interactive desktop
  (`NO_INTERACTIVE_DESKTOP`), and caps active streams at 2 globally
  (`STREAM_LIMIT`).
- Each stream owns a background MTA thread with its own COM/D3D device and one
  free-threaded Windows Graphics Capture session per monitor
  (`CreateForMonitor`, cursor capture disabled). A `desktop` target composes
  updated monitor frames onto a persistent physical virtual-desktop canvas
  (monitors without a new frame keep their previous pixels; uncovered gaps are
  black); a `monitor` target captures just that monitor. The canvas is scaled
  to `maxSide` and JPEG-encoded through a quality-then-size budget ladder; an
  impossible budget ends in `capture_failed`, never an oversize frame.
- `streamFrame { streamId, sinceSeq? }` reads a lock-protected **latest-wins**
  slot: monotonic `seq`, only the newest frame retained, `data` omitted while
  `seq` is unchanged or the stream is no longer active, `base64` conversion
  outside the lock. The serial worker only reads the slot; capture/encode never
  block other tool calls.
- The thread stops on desktop lock (`desktop_locked`), monitor set/bounds/DPI
  change, item close or content-size mismatch (`monitor_changed`), and fatal
  WGC/encode failure (`capture_failed`, with `error {code, message}`).
  `streamStop` is idempotent; stopped streams stay as tombstones (capped at 16)
  so a final `streamFrame` still reports `active: false`; `StopAll` joins
  threads briefly on `shutdown`/exit.
- The exe is built with `-optimize-`. Some endpoint-protection heuristics
  (observed on the build machine with ThreatBook `Gen:Variant.MSILHeracles`)
  quarantine the Roslyn-optimized IL of this helper on write; the unoptimized
  build is functionally identical and the cost is negligible next to native
  WinRT/GDI/UIA work. This is a documented build-setting workaround, not an
  attempt to hide the binary (the helper remains a signed-free, checked-in
  open source artifact).

### Host: binary panel-media channel (plugin API 2.11.0)

- **Envelope** (`shared/app-plugins/media.ts`, client-safe): 4-byte LE header
  length + UTF-8 JSON header (`pluginId, panelId, sessionId, streamId, seq,
  mimeType, width, height, capturedAt, byteLength`) + payload bytes.
  `encodePluginPanelMediaFrame` throws on invalid input;
  `decodePluginPanelMediaFrame` returns null on malformed input. Limits:
  payload ≤256 KiB, header ≤4 KiB, 12 fps and 4 MiB/s per panel+session,
  declared panel only, `image/jpeg` only.
- **Service sink** (`ctx.panelMedia.publish(panelId, sessionId, frame)`
  → boolean): validates panel ownership/session/frame shape and rate limits
  (drops with a warn, never throws) and returns **watcher presence** (true iff
  at least one connection is subscribed); a backpressure drop at the transport
  still counts as watched, so a slow tab does not stop the stream.
- **Fan-out**: `AppPluginMediaHub` (owned by `AppPluginManager`) keys
  subscribers by `(pluginId, panelId, sessionId)`, encodes the envelope once,
  and hands the same bytes to every subscribed connection sink. No history;
  latest-wins.
- **WS/desktop transport**: client text frames `app-plugin-media-subscribe` /
  `app-plugin-media-unsubscribe` (cap 8 per connection, duplicate replaces,
  cleanup on close). `FrameSink.sendBinary` is implemented by `WsFrameSink`
  (binary WS frame straight to the socket, dropped above the 1 MB backpressure
  threshold instead of entering the 64M string queue; metrics
  `ws_media_frames_dropped`) and `PortFrameSink` (ArrayBuffer over the desktop
  MessagePort). `TransportFrameHandlers.onBinary` routes binary payloads on
  web (`binaryType = "arraybuffer"`) and desktop (preload converts buffers to a
  clean ArrayBuffer); JSON frame handling is unchanged.
- **Client**: `useWsHub` adds binary listeners and a ref-counted
  `subscribePanelMedia(pluginId, panelId, sessionId)` re-sent on reconnect;
  `PluginPanelServices.watchPanelMedia` decodes envelopes, filters by
  plugin/panel/session, and delivers `{streamId, seq, mimeType, width, height,
  capturedAt, bytes}`. Types/docs/versions (`plugin-api` and `plugin-testkit`
  2.11.0, `HOST_PLUGIN_API_VERSION`, docs/plugin-api) cover the new surface.

### Plugin service and panel

- `ComputerUseService` takes an optional `publishPanelMedia` sink wired from
  the optional `ctx.panelMedia` (structural cast so old hosts simply lack it).
  One stream per session; `startStream` validates target/monitorId/fps before
  any helper call (`INVALID_ARGUMENT`), requires the sink
  (`STREAM_UNAVAILABLE`) and helper support (`STREAM_UNSUPPORTED`), stops any
  existing stream (`replaced`), and calls `streamStart` directly (no app
  lease). A non-overlapping `setTimeout` pull loop at
  `max(100, round(1000/fps))` ms fetches `streamFrame {streamId, sinceSeq}`,
  decodes `data` to a `Uint8Array`, and publishes it as a `PanelMediaFrame`.
- Panel-state is published only on start/stop/error transitions (never per
  frame; the state stream is rate-limited and carries no frame bytes).
  `status.stream` carries the small `ScreenStreamView`; `status.helper.stream`
  and `status.display.displays` expose the helper's new hello fields;
  `preview` diagnostics mention the live stream and record `STREAM_*` errors.
- **Stop rules**: `publish` returning false (or no new frame) for 10 s →
  `idle`; 30 min → `expired`; user Stop → `user`; helper-reported
  `desktop_locked`/`monitor_changed`/`capture_failed` → stop with reason +
  `lastError`; thrown error → `error` (`helper_restarted` for helper exit /
  `STREAM_NOT_FOUND`); helper pid change → all streams `helper_restarted`
  without calling the dead helper; session eviction → `evicted`; dispose
  stops all (best-effort helper stop). `streamStop` is idempotent.
- **Panel**: a `.cua-stream` section rendered only when `watchPanelMedia` exists
  and `status.helper.stream.supported` is true. Target select (All monitors +
  each display) and fps select (2/4/8, default 4). Every Start opens an inline
  confirmation card (captures the whole desktop/selected monitor, frames stay
  in memory and go only to this panel, stop anytime); Confirm calls the
  `streamStart` RPC. A media subscription on mount — detached while the
  document is hidden and re-attached when visible, through `host.effect` —
  renders frames as Blob URLs on `.cua-stream-image` with a
  `Live · fps · W×H · seq` caption, revoking previous URLs; frames that arrive
  while the start RPC is still in flight are accepted. Stop clears the image
  and calls `streamStop`; stopped/error states show the localized reason and
  `lastError`. When the document hides, the panel detaches the media
  subscription and calls `streamStop` if it owns a starting or active stream;
  unmounting does the same (also while a start RPC is in flight, stopping the
  stream once the start resolves). A hidden keep-alive side-panel slot stays
  mounted (`hidden` → `display:none`), so `document.hidden` never flips there;
  the panel root is therefore also observed with `IntersectionObserver` and a
  non-intersecting root is treated like a hidden document (same detach + stop
  path, and the visible transition re-attaches media). All copy has en/zh
  `pluginPanels` keys.

## Alternatives considered

- **Window-only stream over the existing `preview` RPC / panel-state.** The
  smaller first cut (and this note's initial proposal) reused the JSON
  channels and polled `streamFrame` over `sessionRpc`. The user chose full
  desktop/multi-monitor capture and a real host binary channel instead: a
  whole-desktop view is more useful for supervising the assistant, and binary
  WS frames avoid base64 JSON overhead and per-frame HTTP round trips.
- **Base64 frames inside JSON WS/panel-state frames.** Rejected: the
  panel-state contract is small JSON with tight rate limits and no binary
  payload; a dedicated binary envelope keeps JSON parsing and string queues out
  of the frame path.
- **A separate HTTP/SSE media endpoint.** Rejected: the app already has one
  multiplexed WS connection per tab (and an IPC MessagePort on desktop); a
  parallel stream would need new auth/origin plumbing and would not work over
  the desktop transport.
- **DXGI Desktop Duplication for the whole desktop.** WGC per monitor with a
  composed canvas reuses the existing WinRT interop and works on the supported
  Windows 10 2004 (build 19041)+ baseline without adding a second D3D/DXGI capture stack;
  Desktop Duplication remains a future option if per-monitor composition proves
  too costly.
- **Helper-pushed frames over stdio / binary stdio frames.** Rejected for this
  cut: `streamFrame` long-poll style reads keep the framed JSON helper protocol
  unchanged (`CuaHelperClient` stays request/response), and the background
  capture thread keeps the latest frame ready so worker calls stay fast.
- **Model-callable stream tool or automatic screen capture.** Rejected: a
  full-desktop stream is broader than per-app consent, so it is gated to an
  explicit user action in the panel with an inline confirmation, never to a
  model tool. No new manifest permission kind was added (the plugin is already
  a full-trust in-process program); a host approval-dialog flow for RPC calls
  remains a possible future hardening step.
- **Persisting/recording frames or writing clips.** Rejected: frames are
  memory-only Blob URLs, never written to disk, logs, status, panel-state,
  activity, or model context.
- **Add a `screen.capture` manifest permission.** Rejected for now: manifest
  permissions are install-time consent UX, not a per-stream gate, and would
  change the consent surface for every host; the panel confirmation + 10 s
  idle stop keeps the stream bounded and visible.

## Consequences

- The panel can watch the whole desktop or one monitor at 1–8 fps (defaults:
  4 fps, 480 px, JPEG 60, ≤128 KiB/frame) with immediate stop controls; the
  stream is one per session and at most two active streams per helper.
- Frames are latest-wins at every hop (helper slot, host sink drop, panel Blob
  URL); slow tabs drop frames rather than buffering them, and the service
  stops the stream 10 s after the last subscribing viewer disappears.
- Old hosts (no `watchPanelMedia` / `ctx.panelMedia`) hide the Screen stream
  section; old helpers (no `capabilities.stream`) make `startStream` fail with
  `STREAM_UNSUPPORTED`. The manifest keeps `pluginApi: "^2.9.0"` so the plugin
  still loads on older hosts.
- Desktop locks, monitor topology/DPI changes, helper restarts, and capture
  failures stop the stream with an explicit reason + `lastError`.
- Known limits: no audio, recording, cursor rendering, or model access to the
  stream; Windows Graphics Capture is required; the full-screen stream is
  user-initiated in the panel only (not protected by a host dialog beyond the
  inline confirmation); interactive stream tests are opt-in and were not
  executed in the agent runs; the helper is built unoptimized to avoid an
  endpoint-protection false positive (see above).

## Testing

- Helper `--self-test` (832 checks) covers stream config validation, desktop
  composition/output dimensions, monitor-change detection, the JPEG budget
  ladder (including real GDI+ encodes), latest-wins slot/seq/`sinceSeq`
  semantics, stream caps and hello capabilities/displays.
- Plugin headless tests cover helper-client stream/display parsing, the stream
  lifecycle (start validation, frame publish as `Uint8Array`, idle watcher
  stop, 30 min TTL, helper restart, stopped/error reasons, user stop, start
  replacement, dispose, no frame bytes in status/panel-state), RPC ops, the
  panel DOM (controls, inline confirm, frame Blob URL + caption, stop,
  visibility-hidden/unmount cleanup, non-intersecting keep-alive slot stop +
  media detach/re-attach, old-host hiding) and en/zh keys.
- Host tests cover the envelope codec, panel-media sink validation/rate
  limits/watcher presence, media hub fan-out, frame-bridge/WS subscription and
  cleanup, binary sinks (WS drop threshold + desktop MessagePort), web/desktop
  transport `onBinary`, `useWsHub` media subscribe/reconnect, and
  `watchPanelMedia` decoding/filtering.
- Opt-in `test/interactive-screen-stream.test.ts` exercises desktop and monitor
  streams on a real desktop (`CUA_INTERACTIVE_TESTS=1`); it was written but not
  executed in the agent runs.

## Related

- [Windows CUA helper process](../architecture/2026-12-16-windows-cua-helper.md)
- [Computer Use compatibility (multi-monitor/DPI, owned dialogs, IME)](2026-12-26-computer-use-compatibility.md)
- [Computer Use selectors, captures, preview rules, and diagnostics](2026-12-26-computer-use-selectors-captures-diagnostics.md)
- [Computer Use model-visible screen watch (`cua_watch`)](2026-12-28-computer-use-model-visible-watch.md)
  — separate model-facing bounded burst that reuses the same helper stream protocol
- Plugin API 2.11 panel media: `docs/plugin-api/README.md`,
  `docs/plugin-api/client-ui.md`, `docs/plugin-api/manifest.md`
