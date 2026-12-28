# Agent Note: Computer Use screen overlay (agent feedback + annotations)

Status: implemented

## Problem

Computer Use acted only in the chat/panel: the user saw pointer jumps and
window changes but not what the assistant intended. The panel has a live
screen stream for the user, but the model could not point at anything on
screen ("click here"), and input calls gave no on-screen cue of where the
click or typing landed. Skydive-style overlay annotations and an agent
pointer/window highlight were the missing collaboration layer.

## Decision

The helper renders the overlay itself with small click-through Win32 layered
windows; the plugin service maps coordinates and exposes one model tool plus
an agent-feedback toggle. Everything is additive to the helper protocol
(helper 0.6.0, plugin 0.8.0); no host API change and no new manifest
permission.

### Helper: `OverlayService.cs` (overlay 0.6.0)

- `hello.capabilities.overlay` = `{supported, kinds: [rect, ellipse, arrow,
  line, text], maxElements: 64, maxTextLength: 200, maxTtlMs: 60000,
  captureExcluded}`; `supported` tracks the supported OS build, and
  `captureExcluded` reports `WDA_EXCLUDEFROMCAPTURE` availability (Win10 2004+).
- `overlayShow { elements, ttlMs? }` / `overlayClear { ids? }` (no ids = clear
  all). Elements are validated on the serial worker (`INVALID_ARGUMENT` on bad
  kind/color/geometry/text/size, >64 elements, ttl outside 200 ms–60 s),
  clamped to the physical virtual desktop, and upserted by id (auto ids
  `o1…`). Coordinates are virtual-desktop physical pixels (the PerMonitorV2
  helper's native space).
- A dedicated STA UI thread owns one hidden control window and a Win32 message
  loop; show/clear commands are queued and executed on that thread (the worker
  waits up to 2 s). A 100 ms timer expires elements by TTL; `WM_DISPLAYCHANGE`
  clears everything; `StopAll()` posts `WM_QUIT` on shutdown/exit.
- Each element gets a pooled `WS_POPUP | WS_EX_LAYERED | WS_EX_TRANSPARENT |
  WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST` window rendered with
  GDI+ into a 32bpp PARGB bitmap → `UpdateLayeredWindow`; `WM_NCHITTEST`
  returns `HTTRANSPARENT`. Overlays never activate, never take input, are not
  in `listWindows` (tool-window + empty title filters), and call
  `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` so they never appear in
  screenshots, the WGC monitor stream, or screen BitBlt captures.
- Input methods (`click`, `drag`, `scroll`, `typeText`, `pressKey`) accept an
  optional `feedback: true`: after a successful input the helper flashes a
  pointer ring at the resolved point (`click`/`drag` end/`scroll`) plus a
  border around the target window for 600 ms, best effort (overlay failure
  never fails the input). Feedback elements use reserved ids `fb-pulse` /
  `fb-window`.
- The overlay thread requires an interactive desktop; `overlayShow` refuses
  with `NO_INTERACTIVE_DESKTOP` when locked/non-interactive.

### Service and panel

- `ComputerUseService.annotate(call, {items, ttlMs?, captureId?})` validates
  1–16 items (`rect`/`ellipse` with x/y/width/height, `line`/`arrow` with
  x1/y1/x2/y2, `text` with x/y/text; optional `#rrggbb` color, stroke width
  1–16, fill, font size 10–48), maps capture pixel coordinates to physical
  screen pixels with the active capture's `bounds`/`scale` (same convention as
  `cua_click`), requires an existing capture of the active window
  (`OBSERVATION_REQUIRED` / `STALE_SNAPSHOT`), and calls helper `overlayShow`
  directly (annotations draw only — no application grant, no input, click-
  through, excluded from captures). Tracks element ids per session, exposes
  `status.overlay = {supported, active, count}` (counts ids whose own expiry
  is still in the future), and clears them on `clearOverlay` RPC, session
  eviction, dispose, or helper restart. Old helpers without the capability
  fail with `OVERLAY_UNSUPPORTED`.
- Input calls pass `feedback: true` when the plugin configuration
  `computer-use.claude-react-web.overlayFeedback` is not `false` and the helper
  reports a supported overlay.
- Diagnostics gain an `overlay` row: `ready` when the helper reports overlay
  support (detail names the element cap and whether captures are excluded),
  `unavailable` + `OVERLAY_UNSUPPORTED` on old helpers, `unknown` before hello.
- Model tool `cua_annotate { items, ttl_ms?, capture_id? }` draws over the
  active capture and returns the element ids; it is not read-only.
- Panel: the diagnostics matrix shows the `overlay` row, and the header shows
  a `Clear annotations` button while `status.overlay.active` is true (calls
  the `clearOverlay` RPC). New copy lives in the en/zh `pluginPanels`
  dictionaries.

## Alternatives considered

- **Render the overlay from the desktop Electron host.** Rejected: only the
  desktop host could open a transparent always-on-top window, the web host
  would gain nothing, and it would need a new host API; the helper already
  owns physical coordinates and serves both hosts.
- **One full-monitor layered canvas per monitor.** Rejected for this cut: a
  monitor-sized 32bpp bitmap per update is wasteful next to one small pooled
  window per element (pointer ring ≈ 40 px, shapes/text the size of their
  box).
- **WDA_EXCLUDEFROMCAPTURE with a hide-during-capture fallback first.** The
  affinity needs Win10 2004+, which is already the helper's supported baseline;
  the capability reports `captureExcluded` (the `overlay` ready detail names
  it) instead of adding capture-time flicker paths now.
- **Require an application grant for `cua_annotate`.** Rejected: drawing is
  purely visual, click-through, excluded from screenshots and TTL-bounded; it
  does not operate the app. Requiring a capture already implies the model has
  seen the target window.
- **Freehand drawing, color themes, on-screen conversational replies (Skydive
  overlay surface) or a model-visible video feed.** Deferred: the five
  primitive kinds cover "circle where to click" / short labels; freehand and
  live model feedback belong to a later real-time streaming cut.

## Consequences

- The user can see where the agent clicks/types (pointer ring + window border)
  and the model can annotate the screen for teaching/review; annotations are
  short-lived (default 10 s, max 60 s, ≤64 active) and per session.
- Overlay windows never appear in screenshots, the WGC monitor stream, or the
  window list, so captures and automation stay clean; they are also invisible
  in UAC/secure-desktop contexts and can be covered by other topmost windows.
- Old helpers keep working: inputs simply carry no feedback and `cua_annotate`
  fails with `OVERLAY_UNSUPPORTED`; old hosts are unaffected (no host API).
- The helper grows a second background UI thread (overlay) beside the stream
  capture threads; shutdown joins it briefly.

## Testing

- `CuaHelper.exe --self-test` covers overlay element parsing/validation
  (kinds, colors, geometry, text length, font size, ids, caps, TTL bounds),
  desktop clamping, and the advertised overlay capability.
- `test/interactive-overlay.test.ts` (opt-in `CUA_INTERACTIVE_TESTS=1`) shows
  all five kinds on the live desktop, checks the window list does not gain
  overlay windows, clears, TTL expiry, and rejects invalid elements. Live
  probing additionally confirmed the layered/no-activate/topmost styles,
  `WindowFromPoint` pass-through and capture-exclusion pixel equality.
- `test/tools.test.ts` covers capture→screen coordinate mapping (scale +
  bounds), `OBSERVATION_REQUIRED` without a capture, `overlayShow`/`overlayClear`
  payloads, `status.overlay`, the `overlay` diagnostic, feedback flag policy
  (supported + config on only), and `OVERLAY_UNSUPPORTED` on old helpers;
  `test/helper-client.test.ts` parses the additive capability; `test/client.test.ts`
  renders the overlay diagnostic and the Clear annotations button;
  `test/manifest.test.ts` pins plugin 0.8.0 and the `overlayFeedback` property.

## Related

- [Computer Use live screen stream](2026-12-26-computer-use-screen-stream.md)
- [Computer Use selectors, captures, preview rules, and diagnostics](2026-12-26-computer-use-selectors-captures-diagnostics.md)
- [Windows CUA helper process](../architecture/2026-12-16-windows-cua-helper.md)
