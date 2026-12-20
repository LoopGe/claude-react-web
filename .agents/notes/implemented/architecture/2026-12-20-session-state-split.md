# Agent Note: Session persistence codec, meta ownership and unified info projection

Status: implemented

## Problem

One live `Session` object carried every concern: durable metadata destined for
`sessions.json`, sixteen flat subscriber collections, pending permission /
elicitation / user-dialog maps, background-task live state, and dispatch-side
collections (`promptUuids`, `steeredInFlight`, `dispatchLedger`,
`pendingSnapshotAnchors`, `withdrawnUuids`). Durable fields, ephemeral runtime
state, and broker-owned pending queues were indistinguishable by type, and
`server/persistence.ts` was both the disk store and the single place that
defined/coerced the persisted metadata shape.

That made safe changes expensive: adding a persisted field required touching
`SessionMeta`, the parser and `toSessionMeta` in lockstep; adding a runtime
collection required editing the `Session` literal plus every sweep; and the
three pending prompt maps lived on `Session` only because brokers had no
per-session storage of their own.

## Decision

Split the persistent codec from runtime state and move pending queues into the
brokers that own them, without changing the on-disk `sessions.json` format:

- **Persisted metadata lives in `server/session-meta.ts`.** `SessionMeta`,
  `SESSION_META_KEYS`, the `AllMetaKeysListed` compile-time guard, the field
  coercers, `parseSessionMeta`, `toSessionMeta`, and `sessionMetaFromOptions`
  all live there. `toSessionMeta` copies by iterating `SESSION_META_KEYS`, so a
  key added to `SessionMeta` fails the type guard until it is added to the key
  list (which therefore also drives parsing and writing). `server/persistence.ts`
  keeps only the on-disk `SessionStore` and re-exports the public symbols old
  callers import for compatibility.
- **Channels grouped on `Session.channels`.** `SessionChannels` (built by
  `createSessionChannels()`) owns all sixteen subscriber maps/sets;
  `endAllSubscribers` iterates `Object.values(session.channels)` instead of
  listing flat fields.
- **Task live state grouped on `Session.taskState`.** `createSessionTaskState()`
  builds `{ tasks, revision, hydration }`; the pump, watcher, broadcaster and
  manager read/write the one owned object.
- **Dispatch state grouped on `Session.dispatch`.** `SessionDispatchState`
  (built by `createSessionDispatchState()`) owns `promptUuids`,
  `steeredInFlight`, `dispatchLedger`, `pendingSnapshotAnchors`, and
  `withdrawnUuids`.
- **Pending prompt queues are broker-owned.** `PermissionBroker`,
  `ElicitationBroker`, and `UserDialogBroker` each hold
  `private readonly pendingBySession = new WeakMap<Session, Map<...>>()` and
  expose `pendingOf(session)`. A WeakMap keyed by `Session` preserves the old
  per-`Session`-object isolation while letting GC reclaim an unloaded session's
  pending maps. Pending counts needed on read paths are exposed without
  allocating: `PermissionBroker.pendingCount(session)` (handles `undefined`),
  injected into `PumpDeps.pendingPermissionCount` and
  `HealthMonitorDeps.pendingPermissionCount` by `SessionManager`, so neither
  the idle timer nor the health monitor reaches into session state directly.
- **Persisted fields live only in `Session.meta`.** `Session.meta` is
  `SessionMetaLive` (`SessionMeta` with resolved `provider`); all flat
  persisted fields were removed from `Session`. A compile-time
  `Extract<keyof Session, keyof SessionMeta>` guard (`session-types.ts`) fails
  if a persisted key reappears on `Session`. `sessionMetaForSpawn` in
  `session-meta.ts` builds the complete meta once at spawn, preserving the old
  spawn literal's resume/prefs/snapshot precedence and lifecycle resets;
  `writeStore` only checkpoints ring-derived `messageCount` via
  `checkpointSessionMeta` (which returns a fresh copy, never an alias of the
  store entry). Lifecycle fields (`terminated`, `terminatedReason`, `error`,
  `lastTurnAt`, `lastActivityAt`) stay on the same mutable meta as the single
  source; no runtime mirror exists.
- **Persisted writes go through one gateway.** `patchSessionMeta` /
  `touchSessionMeta` / `checkpointSessionMeta` in `session-meta.ts` are the
  only direct meta mutators; `SessionMetaPatch` excludes immutable identity
  (`id`/`provider`/`createdAt`) and derived `messageCount`.
  `SessionManager.patchMeta` / `touchMeta` / `updateMeta` compose those with
  `persist` + broadcast; setters keep their existing `lastActivityAt`
  semantics (`setPinned` and worktree/team updates deliberately skip touching).
  `SessionMcpManager`, `SessionSkillManager` and `session-pump.ts` use the
  pure helpers while keeping their existing write-store/persist timing.
  `session-state-boundary.test.ts` scans production sources for direct
  `*.meta.<field> =` assignments outside `session-meta.ts`.
- **One SessionInfo projection for live and dormant.** `server/session-info-projection.ts`
  exports `projectSessionInfo(meta, liveOverlay | undefined, ctx)`: the base
  object is a pure function of `SessionMeta` + provider capabilities/profile
  lookup/terminal/team context; the optional `SessionLiveOverlay` carries only
  live-only fields (subscriber count, ring `messageCount`, caps/usage runtime
  flags, working/phase, recap, `skillOverride`, `firstPartyRevision`, …).
  `info()` builds the overlay and delegates; `infoFromMeta()` passes no
  overlay. `SESSION_INFO_SOURCE` is a `Record<keyof SessionInfo, 'base'|'live'>`
  so a new wire field fails typecheck until classified; the parity test asserts
  every base key is identical live vs dormant. `teamInfoOf` and
  `isTransientTerminatedReason` moved beside the projector to avoid a manager
  import cycle.

## Alternatives considered

**Change the persisted format to embed a nested runtime shape.** Rejected:
the requirement was protocol/disk compatibility; existing `sessions.json`
files must keep loading and writing unchanged. Keeping the durable shape in a
dedicated codec module gives the same separation at the type level without a
migration.

**Store pending queues as plain fields on the brokers keyed by session id.**
Rejected: session ids can be reused across respawns and concurrent fixtures can
construct sessions with the same id; keying by the live `Session` object keeps
the exact old isolation semantics and lets WeakMap release entries when the
session is unloaded.

**Make brokers test-only accessors or keep pending on `Session` behind
facades.** Rejected: the requirement was to remove the three pending fields
from `Session` and make the broker the single owner; tests read
`broker.pendingOf(session)` and production code goes through the broker.

**Give `Session` constructor/helper objects phantom-typed runtime state.** A
plain nested object per concern (`channels`, `taskState`, `dispatch`) is
simpler to serialize nowhere and inspect everywhere, with factory functions
preventing shape drift between the manager and test fixtures.

**Keep flat persisted fields as getters/proxies over `s.meta` for a softer
migration.** Rejected: getters preserve the old ambiguous surface and let new
code keep writing `s.title = …`; deleting the flat fields lets the compiler
enumerate every caller and makes `SessionMetaPatch` the one mutation type.

**Keep lifecycle fields on a separate runtime object and checkpoint them into
meta only on disk write.** Rejected for this phase: live mutations and the
persisted snapshot would have two homes; putting lifecycle on `Session.meta`
with `messageCount` as the only write-time checkpoint keeps a single source.
Splitting runtime by domain (and moving `handle`/callbacks into
`SessionServices`) is deferred to the next phase so each runtime field is
touched once.

**A flat intermediate `Session.runtime` wrapper plus a later domain split.**
Deferred: source scan showed it would rename runtime fields twice
(`s.history` → `s.runtime.history` → `s.runtime.transcript.history`) without a
behavioral win. The existing Phase 1 groups (`channels`/`taskState`/`dispatch`)
already cover the high-churn collections; the next phase can move the rest
directly into final domain buckets and `SessionServices`.

## Implementation map

- `server/session-meta.ts` / `server/session-meta.test.ts`: persisted meta
  contract, key-list guard, parse/coerce/write round-trip, `SessionMetaLive`,
  `SessionMetaPatch`, `sessionMetaForSpawn`, write helpers.
- `server/persistence.ts`: `SessionStore` + re-exports only.
- `server/session-types.ts`: `SessionChannels`, `SessionTaskState`,
  `SessionDispatchState` interfaces and their `create*` factories; `Session`
  carries `meta`, `channels`, `taskState`, `dispatch`; compile-time
  persisted-key leak guard.
- `server/session-info-projection.ts` / `.test.ts`: unified projection,
  `SESSION_INFO_SOURCE` classification, team/termination helpers.
- `server/session-state-boundary.test.ts`: source-scan guard for direct meta
  writes.
- `server/permission-broker.ts`, `server/elicitation-broker.ts`,
  `server/user-dialog-broker.ts`: per-session `WeakMap` pending storage and
  `pendingOf` (plus `PermissionBroker.pendingCount`).
- `server/session-manager.ts`: spawn meta builder call, `patchMeta` /
  `touchMeta` / `updateMeta` gateways, pending-count injection, info overlay
  assembly.
- `server/session-manager-mcp.ts`, `server/session-manager-skills.ts`,
  `server/session-pump.ts`: meta writes through the pure helpers; pump uses
  injected `pendingPermissionCount` and `session.taskState`.
- `server/session-health.ts`: injected `pendingPermissionCount`.

## Consequences

Bought: persisted fields cannot drift between `SessionMeta`, parser and writer
without failing `AllMetaKeysListed`/`session-meta.test.ts`; `Session` cannot
regain a flat persisted key without failing the compile-time leak guard;
runtime state is grouped by owner so teardown and tests iterate one object;
brokers own their pending queues and unloaded sessions are collectable; live
and dormant `SessionInfo` share one projection with an exhaustive
base/live classification table; no disk migration.

Given up / known edges:

- Existing consumers of `persistence.ts` still find the re-exported codec
  symbols there; new code should import `session-meta.ts` directly to keep the
  dependency direction clear (`session-meta.ts` must not import
  `persistence.ts`).
- `Session` fixtures built with `as unknown as Session` bypass typechecking
  for the new grouped fields; tests that read `tasks`/`dispatch`/`channels` or
  persisted meta fields through narrow casts must keep those cast shapes in
  sync (e2e `LiveSession` helpers cast `taskState.tasks`, `dispatch`,
  `channels`; broker/manager fixtures now nest persisted fields under `meta`).
- `PumpDeps` and `HealthMonitorDeps` gained a required
  `pendingPermissionCount` callback, so every hand-built pump/health test
  dependency must supply one.
- Pending maps are reachable only through their broker and only while the
  `Session` object is alive; debugging code must go through `pendingOf` rather
  than inspecting a session field.
- `SESSION_INFO_SOURCE` makes every new `SessionInfoBase` field a deliberate
  classification decision; adding a field to only one path fails typecheck or
  the projection parity test.
- Live session runtime fields outside `channels`/`taskState`/`dispatch` remain
  flat on `Session` until the next phase; `SessionServices` does not exist yet.

## Testing

- `server/session-meta.test.ts`: full-field round-trip, key-list guard, legacy
  `claude` → `native` and `plan` → `default` coercion, team binding, option
  snapshot, spawn precedence/lifecycle resets, write-helper non-aliasing.
- `server/session-info-projection.test.ts`: 68-key classification coverage,
  live/dormant base parity, dormant defaults vs live overlay values, provider
  fallback/context reads, transient reason/phase, team helper.
- `server/session-state-boundary.test.ts`: no direct `*.meta.<field> =`
  assignments outside `session-meta.ts`.
- Broker, pump, manager, MCP, skills and e2e suites updated for `Session.meta`;
  `npm run typecheck` shows only the seven pre-existing unrelated node errors;
  full server test run matches the pre-existing Windows/environment failures.
