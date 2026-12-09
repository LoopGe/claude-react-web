# Perfetto iframe spike — manual check

The embedded timeline is a spike: it loads the official remote UI
(`https://ui.perfetto.dev/#!/?mode=embedded`) and streams a user-picked file
into that page. There is intentionally no automated browser test (it would
depend on the remote site).

## Preconditions

- Plugin built and enabled; a trace copied into the session cwd.
- Network access to `ui.perfetto.dev`.

## Steps

1. Open the session side panel → Trace page.
2. Click **Open Perfetto UI**. The panel shows "Connecting…", then
   "Perfetto UI ready" once PONG arrives.
3. Pick the trace with **Choose File**. The embedded timeline should render it.
4. Note usability at side-panel widths 320 / 480 / 720 px.
5. Close the panel/tab while the handshake is running; no timers or message
   listeners should remain (the panel cleanup stops them).

## Observations (fill in during validation)

| Width | Timeline usable? | Notes |
| --- | --- | --- |
| ~380 px (current default, 2026-12-09) | yes, coarse inspection | Handshake ready; tiny.json loaded; Process/Thread tracks visible; Perfetto command bar overlays part of the top |
| 320 px | not measured | |
| 480 px | not measured | |
| 720 px | not measured | |

Privacy: the trace bytes are transferred into the `ui.perfetto.dev` page
context and are not uploaded by the plugin. The remote page is third-party
code; for sensitive traces prefer a self-hosted Perfetto UI or a local canvas
viewer in M2.