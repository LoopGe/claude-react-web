# Agent Note: Session persistence codec and runtime state ownership split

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

## Implementation map

- `server/session-meta.ts` / `server/session-meta.test.ts`: persisted meta
  contract, key-list guard, parse/coerce/write round-trip.
- `server/persistence.ts`: `SessionStore` + re-exports only.
- `server/session-types.ts`: `SessionChannels`, `SessionTaskState`,
  `SessionDispatchState` interfaces and their `create*` factories; `Session`
  carries `channels`, `taskState`, `dispatch`.
- `server/permission-broker.ts`, `server/elicitation-broker.ts`,
  `server/user-dialog-broker.ts`: per-session `WeakMap` pending storage and
  `pendingOf` (plus `PermissionBroker.pendingCount`).
- `server/session-manager.ts`: spawn literal factories, pending-count
  injection into pump/health deps, broker-owned pending reads.
- `server/session-pump.ts`, `server/session-health.ts`: use injected
  `pendingPermissionCount` and `session.taskState`.

## Consequences

Bought: persisted fields cannot drift between `SessionMeta`, parser and writer
without failing `AllMetaKeysListed`/`session-meta.test.ts`; runtime state is
grouped by owner so teardown and tests iterate one object; brokers own their
pending queues and unloaded sessions are collectable; no disk migration.

Given up / known edges:

- Existing consumers of `persistence.ts` still find the re-exported codec
  symbols there; new code should import `session-meta.ts` directly to keep the
  dependency direction clear (`session-meta.ts` must not import
  `persistence.ts`).
- `Session` fixtures built with `as unknown as Session` bypass typechecking
  for the new grouped fields; tests that read `tasks`/`dispatch`/`channels`
  through narrow casts must keep those cast shapes in sync (the e2e
  `LiveSession` helpers now cast `taskState.tasks`, `dispatch`, `channels`).
- `PumpDeps` and `HealthMonitorDeps` gained a required
  `pendingPermissionCount` callback, so every hand-built pump/health test
  dependency must supply one.
- Pending maps are reachable only through their broker and only while the
  `Session` object is alive; debugging code must go through `pendingOf` rather
  than inspecting a session field.

## Testing

- `server/session-meta.test.ts` (9 cases): full-field round-trip, key-list
  guard, legacy `claude` → `native` and `plan` → `default` coercion, team
  binding, option snapshot, unknown-field drop.
- Broker and manager suites updated to use `pendingOf`/`pendingCount`; channel,
  task and dispatch tests read the grouped fields.
- `npm run typecheck` shows only the seven pre-existing unrelated node errors;
  full `npm run test` matches the pre-existing Windows/environment failures
  (symlink EPERM, worktree path, open-path, team e2e), with the refactor
  affected suites passing.
