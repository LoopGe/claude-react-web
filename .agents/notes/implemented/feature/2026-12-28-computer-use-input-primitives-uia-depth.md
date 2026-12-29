# Agent Note: Computer Use input primitives and UIA depth (helper 0.7.0)

Status: implemented

## Problem

Compared with DSH's computer-use provider, the CRW helper offered a narrow
input surface (click/drag/scroll/type/key/activate/launch, foreground
`SendInput` only) and a single full-tree observe. The model could not move the
pointer without clicking, hold a mouse button or key across calls, hold a
click, address a point by window-relative thousandths, restore a minimized
window without stealing focus, or select text/perform explicit UIA pattern
actions. Re-reading a window after a small change returned the whole tree
again, and `cua_set_value` only handled `ValuePattern`.

## Decision

Add input primitives and UIA depth as an additive helper 0.7.0 / plugin 0.10.0
step (DSH gap list items 2 and 3, first phase). Background window-message
input, the system-input policy/approval and clipboard paste are deliberately
left for later phases.

### Capability gate

`hello.capabilities` gains `inputExtras = {mouseMove, toggleMouse, keyEvent,
holdMs, relative, show}` and `uiaExtras = {diff, actions}`. The service checks
them before dispatching new tools/parameters (`ensureInputExtras` /
`ensureUiaActions`, starting the helper with `ping` when it is the first call
so the capability read is real); old helpers fail new tools with `UNSUPPORTED`
and ignore `showDiff` (the tool falls back to a full tree and says so). The
service passes `owner` (= session id) on every input call and a `held` list
comes back in every input result.

### Input primitives (all foreground `SendInput`, `inputExtras`)

- `showWindow { windowId }` → `ShowWindowAsync(SW_SHOWNOACTIVATE)` after
  integrity validation; returns `{shown, windowId, foregroundChanged}`; never
  activates. Exposed as `cua_show` (level 3 restore without focus).
- `mouseMove { windowId, target, owner? }` → absolute pointer move to an
  element/point target (same `TargetResolver` as click) with feedback.
- `toggleMouse { windowId, button, state, owner? }` → press/release at the
  current pointer; `down` requires foreground, `up` is best-effort release.
- `sendKeyEvent { windowId, key, state, owner? }` → one key/modifier down/up;
  shifted characters are rejected with guidance to send the modifier
  separately.
- Held inputs are tracked per owner in `HeldInputStore` (`HeldInputRecord`
  key/button names); complete actions (`click`, `drag`, `pressKey`) refuse a
  key or button the owner already holds (`INPUT_BUSY`); results carry `held`;
  `releaseHeld { owner }` releases everything for an owner. The helper also
  calls `ReleaseAllHeld()` on graceful shutdown; the service calls
  `releaseHeld` on app revocation, session eviction, and dispose, exposes
  `status.heldInputs`, and input tool results append `Held down: …`.
- `click` accepts `holdMs` (0–5000; each press sleeps then releases, and
  finally paths still release); point targets accept `relative: true` where
  x/y are integers 0–999 mapped through `RelativeToLocal` to window-local
  pixels from the referenced capture's window size (clamped, requires a
  capture, incompatible with element targets). `drag`/`scroll`/`move` share
  the same relative flag.

### UIA depth (`uiaExtras`)

- `observe { showDiff: true, baselineSnapshotId }`: the service automatically
  passes the session's current snapshot id as the baseline when the active
  window matches. The helper caches `AutomationElement.RuntimeIdProperty` for
  each element and keeps `SnapshotRecord.Order/MaxNodes/MaxDepth/Truncated/
  Unreadable`. `SnapshotDiff.Compute` matches elements by RuntimeId, then a
  structural fingerprint (`parentId + role + automationId + name + className`),
  then the same fingerprint without the parent (moves), reuses baseline
  element ids for matches, continues new ids from the highest baseline number,
  reports `added/updated(per-field from→to)/removed/moved(parent change)/
  unchangedCount`, rebuilds the snapshot record under the remapped ids, and
  serializes added+updated nodes only. Comparable baselines need the same
  window, geometry/DPI, maxNodes/maxDepth, non-truncated, non-unreadable trees;
  otherwise the full tree is returned with `diff = {full: true, reason}`
  (`NO_BASELINE`, `WINDOW_CHANGED`, `OPTIONS_CHANGED`, `TRUNCATED`,
  `UNREADABLE`). A full observe renumbers from `e1`, matching DSH's series
  reset rule. Tool text renders `+eN`/`~eN changes: …`/`>eN parent a → b`/`-eN`.
- `listActions { windowId, snapshotId, elementId }` → `{actions: [{name,
  schema?}]}` from the live `GetSupportedPatterns()` filtered through the
  `PatternActions` table: `Invoke.Invoke`, `Toggle.Toggle`,
  `SelectionItem.Select|AddToSelection|RemoveFromSelection`,
  `ExpandCollapse.Expand|Collapse`, `ScrollItem.ScrollIntoView`,
  `Value.SetValue` (`{value: string|number}`), `RangeValue.SetValue`
  (`{value: number}`), `Scroll.SetScrollPercent` (`{horizontalPercent,
  verticalPercent}` 0–100 or -1), `Scroll.Scroll` (`{horizontalAmount,
  verticalAmount}` enum strings). Each action validates its argument before
  resolving the pattern.
- `performAction { windowId, snapshotId, elementId, action, argument? }` →
  validates element, input permission and blocking modal like `cua_invoke`,
  binds the argument, resolves the live pattern, invokes and maps
  `ArgumentException → INVALID_ARGUMENT`, `InvalidOperationException →
  UNSUPPORTED`, missing element → `STALE_SNAPSHOT`, COM errors → `UIA_FAILED`.
  It never falls back to pointer input.
- `selectText { windowId, snapshotId, elementId, text, prefix?, suffix?,
  selectionType? }` uses `TextPattern`: finds one literal occurrence in the
  document text (prefix/suffix disambiguate; 0 or >1 matches →
  `TEXT_NOT_FOUND`), locates the matching range by index, adjusts endpoints
  for `cursor_before`/`cursor_after`, selects, and verifies the control kept
  the requested selection (`SELECTION_CHANGED` otherwise). Helper 0.7.1
  fixed a false `SELECTION_CHANGED` on Chromium static text: the helper's
  first `GetSelection` right after `Select()` returned the *previous*
  selection (Chromium commits the range to the renderer asynchronously;
  fresh state arrived within ~50–150 ms in a live probe), and once fresh,
  `CompareEndpoints` on the end endpoint still returned 1 for the very range
  just selected at a paragraph boundary while the selected text matched
  exactly. Verification now polls `GetSelection` up to 24 × 25 ms, requires
  a single range whose start endpoint compares equal, and checks text
  selections by read-back content (`GetText == text`; collapsed cursor
  selections by empty text). Verified live: Chrome static text
  (text/cursor_before/cursor_after, full text, substrings, trailing-space
  label) and the WinForms `TextBox` fixture all succeed; missing text still
  returns `TEXT_NOT_FOUND`. Chrome headings (`h1`/`h2`) and `DataItem`s do
  not expose `TextPattern` at all — that remains `UNSUPPORTED`.
- `setValue` falls back to `RangeValuePattern` (finite number in range,
  read-only refused) when `ValuePattern` is unavailable.

Tool surface adds `cua_move`, `cua_toggle_mouse`, `cua_key_event`, `cua_show`,
`cua_list_actions` (read-only), `cua_perform_action`, `cua_select_text`, plus
`show_diff` on `cua_observe`, `hold_ms`/`relative` on `cua_click`, and
`relative` on `cua_drag`/`cua_scroll`; descriptions and README document them.
All arguments that the service can check (holdMs range, relative integers,
element/action/argument/text shapes) are validated before any approval prompt.

## Alternatives considered

- **UIA event-streaming diff (DSH's `WindowNotifications`).** Subscribing to
  UIA structure/property/text events gives live deltas, but adds a
  notification buffer, event subscriptions, and cross-callback lifetime
  management to the helper. CRW observes by re-reading the full tree anyway;
  comparing two snapshots is deterministic, needs no event lifecycle, and is
  unit-testable in `--self-test`. Cost: sibling-order-only moves are not
  reported and RuntimeId-less trees fall back to structural fingerprints.
- **Stable element ids for every observe.** Keeping matched ids in full reads
  would make old `element_id` references survive, but changes the existing
  dense `e1..eN` numbering contract and tests. Only the `show_diff` series
  keeps ids stable; a full read resets the series (DSH does the same).
- **Fold selectText into performAction.** A dedicated `cua_select_text` tool
  keeps the prefix/suffix/cursor ergonomics explicit for the model; the
  `PatternActions` table stays focused on pattern methods.
- **Background window-message input and system-input gate in this phase.**
  DSH defaults to `PostMessage` input with a per-session system-input
  approval; changing CRW's default route and input semantics is a larger,
  behavior-changing step that needs its own defaults decision and real-app
  validation. This phase keeps foreground `SendInput` and adds the missing
  primitives first; `sendKeyEvent`/`toggleMouse`/held tracking are the base
  the later route work builds on.
- **Clipboard paste now.** Clipboard write/restore plus a clipboard consent
  identity is a separate consent surface; deferred to its own phase.
- **Make `relative` coordinates resolution independent of a screenshot.** DSH
  scales relative coordinates to the window dimensions after any AX
  observation or screenshot; CRW maps them from the referenced capture's
  window size, so existing capture/window/stale checks apply unchanged.

## Consequences

- The model can hover before clicking, hold buttons/keys (e.g. Shift-click
  sequences spread over calls), hold a click, target window-relative points,
  restore minimized windows without stealing focus, query and run explicit
  UIA pattern actions, select text by literal occurrence, and set range
  controls. `cua_observe show_diff` makes repeated observation of dynamic
  windows compact while keeping ids addressable in the diff series.
- Held keys/buttons can be left down if the helper is force-killed (documented;
  graceful shutdown, session revoke/evict/dispose release them). Held state
  is per session (`owner`), so sessions do not block each other's keys.
- TextPattern/RangeValue/Scroll support varies by UI toolkit; unsupported
  controls return `UNSUPPORTED` / `TEXT_NOT_FOUND` rather than silently
  falling back to typing/clicking.
- Helper protocol v1 stays additive; old helpers keep working and new tools
  report `UNSUPPORTED` until the helper is updated. The plugin now ships
  helper 0.7.1 and plugin 0.10.0; helper `--self-test` grew snapshot-diff,
  held-input, pattern-table, relative-coordinate and capability checks.

## Related

- [Windows CUA helper process](../architecture/2026-12-16-windows-cua-helper.md)
- [Computer Use selectors, captures, preview rules, and diagnostics](2026-12-26-computer-use-selectors-captures-diagnostics.md)
- [Computer Use compatibility (multi-monitor/DPI, owned dialogs, IME)](2026-12-26-computer-use-compatibility.md)
- [Computer Use model-visible screen watch (`cua_watch`)](2026-12-28-computer-use-model-visible-watch.md)
