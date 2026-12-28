# Agent Note: Computer Use selectors, captures, preview rules, and diagnostics

Status: implemented

## Problem

Computer Use's model tools and panel exposed raw, unfiltered data and
implicit state: `cua_observe` returned the whole UIA tree (hundreds of nodes
per call) and the model had to filter it itself, only the latest capture was
addressable, the panel could not refresh a window preview without an agent
screenshot, and failures showed only a raw error code with no durable view of
which capability was degraded. The panel also polled the service every 3 s
(see [panel state stream](../architecture/2026-12-26-plugin-panel-state-stream.md)).

## Decision

- **Selectors and projections** (`src/query.ts`): selectors are plain data —
  a whitelisted `field` (dotted paths like `bounds.x` allowed) and one of
  `eq`, `ne`, `in`, `contains`, `startsWith`, or case-insensitive `matches`,
  AND-combined in `where`, plus optional `orderBy`/`offset`/`limit`. No
  expressions are evaluated. `cua_list_windows` accepts `query` (applied in
  the plugin service over ≤300 windows; window fields include additive
  `rootOwnerWindowId`, `modal`, `dpi`, and `monitor.*`); `cua_observe` accepts `query`,
  `fields`, and `detail` (`minimal`/`default`/`full`), validated in TS before
  approval and applied by the helper after retaining the full snapshot so
  element ids stay operable. Invalid selectors fail with `INVALID_ARGUMENT`
  before any helper call or approval.
- **Captures as session resources**: `ComputerUseService` keeps a per-session
  LRU of up to 5 screenshot captures with a 10-minute TTL (`CaptureRecord`),
  cleared on window switch, session revoke, or helper respawn. `cua_click`,
  `cua_drag`, and `cua_scroll` accept optional `capture_id` for point targets
  and reject ids that are expired or belong to another window with
  `STALE_SNAPSHOT`. `cua_screenshot` still updates the current capture
  pointer used when `capture_id` is omitted.
- **Preview watch rules**: panel-created session rules (`setRule`/`deleteRule`/
  `rules` RPC ops) select windows with the same selector, run on a
  250 ms–60 s interval with a ≤1 h TTL, and capture `screenshot(preview: true)`
  only for windows whose application already has a live grant (the rule's
  approval call always answers `unavailable`, so rules can never prompt).
  Each session holds at most 3 active rules / 12 records; rules stop on
  manual stop, TTL expiry, session revocation, helper restart, and app
  revocation observed by the permission service. Rule results flow through
  the panel state stream; no model-facing tool was added. A tick that finds
  the previous run still in flight past `RULE_RUN_TIMEOUT_MS` (25 s) records
  `lastError: RULE_TIMEOUT`, disowns that run (bumps its ownership token) and
  starts a fresh run. A run writes rule state only while it still owns the
  rule (same token, rule still active in the session map), so a late settle
  can neither clear a newer run nor rewrite a stopped/expired rule. The
  stalled await keeps its own helper timeouts; it is not aborted.
- **Capability diagnostics**: helper `hello` adds capability/environment
  details (see [helper contract](../architecture/2026-12-16-windows-cua-helper.md));
  the service computes `CapabilityDiagnostic[]` entries (`helper`, `desktop`,
  `capture`, `uia`, `input`, `metadata`, `preview`, `clipboard`, plus the
  additive `overlay` row from the screen overlay cut) with
  `ready`/`degraded`/`unavailable`/`unknown`, reason codes, detail text, and
  last error. `desktop` detail appends monitor count/scales/mixed DPI and
  `input` detail appends `inputModes` when reported; expected state changes
  (`DISPLAY_CHANGED`, `OWNED_MODAL_OPEN`, `WINDOW_CHANGED`) are not recorded as
  capability `lastError`. Tool failures are mapped by error code to the owning
  capability (`tools.run` calls `service.recordError`), and the panel renders
  the matrix.

## Alternatives considered

**A Gremlin-like expression/query language.** Rejected: the model-facing
schema would grow unbounded and untrusted regex/expression evaluation would
be hard to bound; a fixed op whitelist covers window/element lookup.

**Filtering elements only in TypeScript after the helper response.**
Rejected: the full UIA tree (with values and patterns) would still cross the
helper pipe and inflate the response, which is what the projection is meant
to avoid; the helper already owns the serialized element maps.

**Preview rules implemented as a model tool.** Rejected for the first
iteration: the panel is the natural place for a user-initiated auto-refresh
toggle, and keeping rules off the tool surface avoids a new approval path or
prompt loop. Rules still require an existing grant so they cannot bypass
consent.

**A global background rule engine persisted in plugin storage.** Rejected:
rules are session-scoped timers tied to the activation lifetime; persistence
and cross-session scheduling add cleanup complexity without a current use
case.

## Consequences

- Observe/list responses shrink when the model uses selectors/projections;
  callers that omit them keep the previous full output (plus `matchedCount`
  when filtered).
- Point actions can target an earlier capture of the active window, but
  captures expire after 10 minutes and are dropped on window change so stale
  coordinates cannot silently hit a new layout.
- Preview rules depend on the existing session/always grant and stop when it
  is revoked; they never create a prompt or persist across plugin restarts.
  A live desktop run showed a rule capturing for only ~40 s of a 60 s TTL
  with no `lastError`; the stalled await was not reproduced headlessly, so the
  stall check now surfaces that condition as `RULE_TIMEOUT` and retries on the
  next tick instead of stalling silently.
- Diagnostics are a plugin-state snapshot (no history beyond `lastError`);
  the clipboard capability reports `unavailable` until a separate consent
  surface exists.
