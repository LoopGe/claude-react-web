# Agent Note: Computer Use compatibility (multi-monitor/DPI, owned dialogs, IME)

Status: implemented

## Problem

Computer Use worked on a single primary monitor at 100% scaling with top-level
windows and plain Unicode text input, but several desktop-compatibility cases
were unreliable or opaque:

- `listWindows`, `observe`, and `screenshot` reported no monitor or DPI context,
  and every geometry change collapsed into `WINDOW_CHANGED`, so a window moved
  across mixed-DPI monitors looked like a generic move and the service kept the
  stale snapshot/capture untouched.
- The pointer mapping used rounded normalized coordinates (a known 1px
  low-bias risk), the foreground screen fallback used `Graphics.CopyFromScreen`
  (DPI-context dependent under mixed DPI), PrintWindow virtualization handling
  relied only on a zero-border heuristic, and UIA element bounds assumed
  physical screen pixels even for DPI-unaware targets.
- Owned dialogs/popups had to be discovered and operated as separate windows;
  activating an owned dialog whose owner was minimized could fail, and operating
  an owner blocked by a modal dialog produced a generic activation failure.
- `cua_type` sent UTF-16 units in fixed 64-unit chunks (which could split a
  surrogate pair) and gave no signal when the target layout/IME makes direct
  Unicode injection a poor fit.

## Decision

Everything below is additive to helper protocol v1 (helper 0.4.0, plugin 0.6.0):
no new permission kinds, no clipboard access, no new model tools, and the
foreground-input security boundary is unchanged. The TS service parses optional
fields so an old helper keeps working; old helpers simply omit the new data.

- **Display metadata and `DISPLAY_CHANGED`** (`native/src/DisplayInfo.cs`,
  `Geometry.cs`, `Windows.cs`, `Accessibility.cs`, `Capture.cs`): each window,
  observation, and capture carries `dpi` and `monitor` (`{ id, deviceName,
  bounds, dpi, scale, primary }`; effective monitor DPI via `GetDpiForMonitor`,
  falling back to `GetDpiForWindow`/96; device name as stable id). `hello`
  advertises `capabilities.dpiAwareness: "perMonitorV2"` and `environment`
  adds `monitors`, `primaryDpi`, `mixedDpi`, and `monitorScales`. A pure
  `WindowGeometry.ClassifyChange` classifies a DPI or monitor identity/bounds
  change as `DISPLAY_CHANGED` (taking precedence over bounds changes) and a
  position/size-only change as `WINDOW_CHANGED`; messages say what changed.
  The service clears snapshot, captures, preview, and recorded window display
  on `DISPLAY_CHANGED` for the active window while keeping the window selected,
  so the model only needs to observe/capture again. `DISPLAY_CHANGED`,
  `OWNED_MODAL_OPEN`, and `WINDOW_CHANGED` are expected state changes and are
  not recorded as capability `lastError`.
- **Multi-monitor / mixed-DPI correctness** (`DisplayInfo.cs`, `Capture.cs`,
  `Accessibility.cs`, `InputService.cs`): the absolute pointer mapping uses the
  virtual-desktop origin offset and the ceiling of the normalized value, the
  smallest value that maps back onto the requested physical pixel under the
  kernel's floor/round mapping for realistic widths; SelfTest proves exact
  round-trips for negative origins and multi-monitor sizes. The foreground
  screen fallback BitBlts the window rect from the physical screen DC (alpha
  forced opaque), refuses windows not fully inside the virtual desktop with a
  terminal `DISPLAY_CHANGED` (no silent fall-through to another backend), and
  fails with `SCREENSHOT_FAILED` rather than returning misaligned pixels.
  PrintWindow passes the target's DPI awareness and monitor
  DPI: DPI-unaware targets use an explicit logical→physical rect scale when the
  observed content matches (125%/150% covered), with the zero-border heuristic
  kept as fallback. UIA coordinates are treated as physical pixels; when a
  DPI-unaware/system-aware target's root bounds prove virtualized coordinates,
  bounds and live element targets are scaled to physical pixels (snapshot
  stores the resolved scale).
- **Owned dialogs and modal blocking** (`Windows.cs`, `InputService.cs`,
  `Protocol.cs`, `HelperServer.cs`): `listWindows` adds `rootOwnerWindowId`
  (root of the `GW_OWNER` chain when listed) and `modal` (visible owned popup
  whose owner window is disabled). Error frames gain optional additive
  `details`; `NativeFailure`/`SendError`/`Protocol.Fail` emit it only when
  non-empty. Activating an owned dialog first restores minimized owner/root
  owners (root-down, cycle-safe, depth cap 8) and attaches thread input for the
  target, root owner, owner chain, and foreground thread. Operating a target
  blocked by a visible owned modal popup fails with `OWNED_MODAL_OPEN`, whose
  message names the popup `wN` and whose `details.popupWindowId` is a
  resolvable id (existing or interned); the check covers foreground
  activation/input and UIA element actions (`invokeElement`/`setValue`) on the
  blocked owner. An owned dialog is never blocked by its
  own owner's modal state, only by a modal popup it owns directly. Application
  identity/authorization rules are unchanged: a strong-identity dialog still
  uses its own grant; weak/missing metadata still inherits the owner's.
- **Text input / IME** (`InputService.cs`, `HelperServer.cs`): `typeText`
  splits on UTF-16 chunk boundaries that never split a surrogate pair (shrink
  by one unit; lone surrogates pass through; 8000-unit limit and cleanup on
  failure preserved). After typing, a read-only best-effort probe reports
  `inputMode: "unicode"`, `keyboardLayout` (hex HKL), `imeOpen`
  (`bool | null`, via `WM_IME_CONTROL`/`IMC_GETOPENSTATUS` with a timeout), and
  `imeLikely` (IME open or CJK layout); when `imeLikely` it includes a `hint`
  pointing at `cua_set_value` and noting that clipboard paste is unavailable.
  Probe failures never fail typing; no IME state is changed. `hello` advertises
  `capabilities.inputModes: ["unicode"]`. Paste mode is explicitly deferred
  until action-level authorization and clipboard consent exist.
- **Service / panel / selectors** (`src/computer-use-service.ts`,
  `helper-client.ts`, `query.ts`, `tools.ts`, `rpc-types.ts`, `client.ts`):
  error `details` pass through `CuaHelperError`; session state tracks the
  active window's last `windowDisplay` and `ime`; `PanelStatus` adds
  `display`, `windowDisplay`, and `ime` (panel-state stream stays small, no
  preview bytes); diagnostics append monitor info to the `desktop` detail and
  `inputModes` to the `input` detail; window selectors add
  `rootOwnerWindowId`, `modal`, `dpi`, and `monitor.*`; `formatWindows` appends
  `modal`/`rootOwner`; `cua_type` appends the helper `hint`; the panel renders
  read-only display and text-input lines hidden when unavailable, with en/zh
  `pluginPanels` keys.

## Alternatives considered

- **Bump the helper protocol version.** Rejected: all fields and the optional
  error `details` object are additive, and old helpers/hosts already negotiate
  v1; a version bump would strand existing packaged helpers for no gain.
- **Always scale UIA bounding rectangles by monitor DPI.** Rejected: a
  PerMonitorV2 client normally receives physical pixels; scaling unconditionally
  would break those targets. The scale activates only when the target's DPI
  awareness indicates virtualization and its root bounds size matches the
  scaled window size; otherwise physical pixels are assumed.
- **Keep `Graphics.CopyFromScreen` with per-monitor cropping.** Rejected: the
  calling thread's DPI context remains a hazard under mixed DPI; BitBlt from
  the physical screen DC is direct and testable, and failing when a window is
  off the virtual desktop avoids silently wrong screenshots.
- **Inject IME composition or clipboard paste for text input.** Rejected for
  this iteration: IME composition injection is unreliable and crosses the
  foreground boundary, while clipboard writes overwrite user data and need
  action-level and clipboard consent (route B/C). Unicode injection plus a
  hint and `cua_set_value` is the safe, bounded step.
- **Report modal blocking only as a generic `ACTIVATION_FAILED`.** Rejected:
  the model could not tell which dialog to operate. `OWNED_MODAL_OPEN` names a
  resolvable popup id in both the message and `details`, and is enforced for
  foreground activation/input as well as UIA element actions on the owner.
- **Per-window authorization for dialogs.** Rejected: existing per-application
  consent plus owner identity inheritance already covers owned dialogs; adding
  per-window permission would change the consent model for no compatibility
  gain.

## Consequences

- Windows on mixed-DPI or negative-origin multi-monitor desktops report their
  monitor/DPI, and moving across display contexts yields `DISPLAY_CHANGED`
  instead of a generic move; callers must re-observe/capture (active window
  stays selected).
- Foreground screen capture now fails for windows not fully on the virtual
  desktop; WGC and PrintWindow paths remain first/bounded fallbacks.
- Models can operate modal dialogs directly: `cua_list_windows` marks `modal`,
  operating the owner fails with `OWNED_MODAL_OPEN` naming a resolvable dialog
  id, and activating an owned dialog restores a minimized owner chain.
- Unicode typing no longer splits emoji/surrogate pairs; results carry IME
  context and a hint when relevant. IME composition and clipboard paste remain
  out of scope.
- Known limits: UIA coordinate virtualization conversion is evidence-based
  (tiny virtualized windows whose root bounds cannot confirm the scale fall
  back to physical pixels); the pointer round-trip is proven by the helper's
  mapping model and SelfTest, while real-pointer checks remain opt-in
  interactive tests (`interactive-display.test.ts`, `interactive-dialogs.test.ts`,
  `interactive-ime.test.ts`) and were not executed in agent runs; modal
  detection is based on a visible owned popup whose owner is disabled and is
  checked for foreground activation/input and UIA invoke/set-value actions.

## Testing

- `CuaHelper.exe --self-test` covers geometry classification and messages,
  monitor/DPI environment and `MONITORINFOEX` layout, virtual-desktop negative
  origins, pointer round-trips for widths 1920–7680, 125%/150% DPI
  virtualization normalization, UIA coordinate scaling/centering, owner-chain
  cycles/depth cap and modal blocking rules, error `details` round-trip/omission,
  surrogate-safe chunking (boundary offsets, CJK, combining marks, lone
  surrogates, 8000-unit text), and IME helper truth tables.
- Headless plugin tests cover the additive service/window/observe/screenshot/
  typeText contracts, `DISPLAY_CHANGED` invalidation, `OWNED_MODAL_OPEN`
  details passthrough, selector fields, diagnostics details, panel rendering
  (with and without the new fields), old-helper degradation, and i18n keys.
- Opt-in interactive tests exercise fixture placement, owned dialogs, and
  emoji/IME typing on a real desktop; they are gated on
  `CUA_INTERACTIVE_TESTS=1`.

## Related

- [Windows CUA helper process](../architecture/2026-12-16-windows-cua-helper.md)
- [Computer Use per-application authorization](2026-12-17-computer-use-app-authorization.md)
- [Computer Use selectors, captures, preview rules, and diagnostics](2026-12-26-computer-use-selectors-captures-diagnostics.md)
