# Agent Note: Session state split — persistence codec, meta ownership, runtime domains and SessionServices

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
- **Channels grouped on `Session.runtime.channels`.** `SessionChannels` (built by
  `createSessionChannels()`) owns all sixteen subscriber maps/sets;
  `endAllSubscribers` iterates `Object.values(session.runtime.channels)` instead
  of listing flat fields.
- **Task live state grouped on `Session.runtime.tasks`.** `createSessionTaskState()`
  builds `{ tasks, revision, hydration }`; the pump, watcher, broadcaster and
  manager read/write the one owned object.
- **Dispatch state grouped on `Session.runtime.dispatch`.** `SessionDispatchState`
  (built by `createSessionDispatchState()`) owns `promptUuids`,
  `steeredInFlight`, `dispatchLedger`, `pendingSnapshotAnchors`, and
  `withdrawnUuids`.
- **All remaining runtime state is grouped under `Session.runtime` domains.**
  `Session` is `{ meta, runtime, services }` plus one top-level runtime-derived
  field, `memoryAccess?: () => MemoryRoots | null` (provided by the host
  memory-loop adapter for the permission broker; never persisted). `SessionRuntime`
  contains `channels`, `tasks`, `dispatch`, plus `capabilities`
  (`fastModeState`, `fastModeSupported`, `effortLevels`,
  `thinkingSupported`, `firstPartyErrors`, `firstPartyRevision`, `spawnProfile`),
  `turn` (`pumpTask`, `running`, `pendingTurns`, `clearing`, `workingSince`,
  `turnActive`, `autoInterruptedAt`, `lastTurnSummary`, `lastAssistantUuid`,
  `lastSafeResumeUuid`, `lastSessionState`), `compaction` (`compacting`,
  `autoCompacting`, `manualCompactRequest`, `handoffAbort`), `usage`
  (`lastSessionStats`, `sessionStatsRefreshSeq`, `lastContextUsage`,
  `lastSdkAutoCompact`, `contextUsageProbeInFlight`,
  `contextUsageSeedInFlight`, `lastContextUsageSeedAt`, `aggregateUsageWire`),
  `transcript` (`history`, `subagentHistory`, `lastPromptSuggestion`,
  `lastPromptSuggestions`, `hookRuns`, `recap`, `turnSnapshot`), `ramOverrides`
  (`skillOverride`, `toolProfile`), and `misc` (`dynamicMcpServers`,
  `bootStartedAt`, `initAtMs`, `firstTurnAtMs`, `execAbort`).
  `createSessionRuntime(capabilities)` builds empty buckets and scalar defaults;
  spawn uses it and then seeds dispatch/history/turn/override fields, so test
  fixtures and production share one shape. When auto-memory became a bundled
  App Plugin, its former `memoryRoots` capability left `runtime.capabilities`
  and became the top-level `memoryAccess` callback; see
  [auto-memory as a bundled App Plugin](2026-12-18-auto-memory-as-plugin.md).
- **Provider handle and interactive callbacks live on `Session.services`.**
  `SessionServices` holds `handle`, `canUseTool`, `onElicitation`, and
  `onUserDialog`; `createSessionServices(handle)` wraps the provider handle.
  Spawn wires the three callbacks in place on `services`; these are host-wired
  capabilities, never persisted or projected runtime state.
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
- **Transcript state and flows live in `SessionTranscriptCoordinator`.** The
  per-session transcript seq stores, outline cache, reset journals, writers,
  reconcilers, rebuild admission/defer/waiting sets, seq association WeakMap and
  pending evictions moved from `SessionManager` to `server/session-transcript.ts`.
  The coordinator owns ingest/reconcile/window/outline/eviction, fork pre-seed,
  reset-journal recovery, and rebuild admission/scheduling plus queued status
  frames. It receives dependencies (`historyCap`, state-dir/provider/store
  accessors) and a `SessionTranscriptHost` callback seam
  (`getSession`/`getMeta`/`hasSession`/tombstone, subscriber capability,
  message-status push, quiesce eligibility/blockers, known-session check,
  post-publish lifecycle hook, upload-reference sync, auto-scheduler handoff,
  and `runQuiesceAndRebuild`) instead of importing `SessionManager`. The manager
  keeps its existing public transcript methods as a facade, and keeps lifecycle
  orchestration (`quiesceAndRebuild`, input drain/replay, pending recovery,
  delete/tombstone helpers, subscription hub). Narrow accessors
  (`pendingRecoveryOf`/`replacePendingRecovery`, `sidecarOf`, `isDegradedSync`,
  `imagePayloadOf`, `resetForRebuild`, `quiesceForUnload`,
  `cachedTranscriptSeqOfUuid`, `writerFor`, `dropTranscriptWriter`) let the
  manager adapt without reaching into coordinator maps. The pure disk-seed
  helpers (`mergeResultFrames`, `backfillSubagentCompletions`,
  `sidecarImageContentByUuid`, `projectSeedImageRefs`) live in
  `server/session-transcript-seed.ts`; consumers import them directly from
  there, and the pure `backgroundSubagentLaunches` ack parser lives in
  `subagent-watcher.ts` so the seed module does not pull in the pump. Reconcile,
  rebuild admission/scheduling and holder/writer ownership stay together in the
  coordinator: the scheduler state machine shares holder admission flags and
  writer pending operations with reconcile, so extracting it would create a
  wide callback seam over the same mutable state; its blocked/defer/retry/
  single-flight transitions are pinned by focused tests in
  `session-transcript.test.ts`.
  `quiesceForUnload` returns a promise only when a drain/close actually awaits,
  preserving unload's synchronous fast path for idle/fire-and-forget callers.
  No wire frame, sidecar/reset-journal/fork-seed/prompt-uuid disk format, or
  `SessionRuntime` shape changed.
- **Usage, context probes, auxiliary accounting and compaction live in
  `SessionUsageCompactionCoordinator` and `SessionContextUsageService`.** The
  coordinator (`server/session-usage-compaction.ts`) owns the shared
  `AuxUsageTracker` (exposed to provider/classifier/recap wiring),
  `autoCompactOperations`, `precomputedSummaries`, `precomputeOperations`,
  `precomputeFailures`, public `compact` / `cancelHandoff`, manual-compact request
  recording, pre-compact hook dispatch, in-place auto/manual/mid-turn compaction,
  and background precompute. Context-usage reads/probes/seeding, session stats
  and their public delegates live in `server/session-context-usage-service.ts`.
  Pure context-usage derivation/facts helpers moved from `session-pump.ts` to
  `server/session-context-usage.ts` (with compatibility re-exports from the pump)
  so the coordinator does not depend on the pump loop. Dependencies are injected
  through `SessionUsageCompactionDeps` plus `SessionUsageCompactionHost` (session
  lookup, live/require/phase guards, clear handoff, capability/control/timeout
  helpers, merged history, send-currency assertion, update broadcast and
  `touchMeta`); the coordinator holds no `SessionManager` reference. It is
  constructed early with lazy transcript/upload/state-dir getters because
  `PermissionBroker`, default providers and recap wiring need the auxiliary
  tracker before the stores finish initializing. The manager keeps the public
  usage/compact facade and lifecycle calls (`seedContextUsage`,
  `cancelPrecomputed`, `seedCompactSummary`, `requestManualCompact`,
  `compactDuringTurn`, aux cleanup on clear/delete), while
  `autoCompactBeforeSend` reaches `assertSendCurrent` through the host callback.
- **Turn input/lifecycle actions live in `SessionTurnController`.** The controller
  (`server/session-turn.ts`) owns `sendStates` and `attachmentSendLeases` and the
  live turn/input flows: `send` / `sendContent` admission and dispatch, idle vs
  queued-not-published routing, explicit steering, withdrawal (`interrupt`,
  `withdrawHostQueue`, `withdrawQueuedMessage`), prompt-uuid pairing and publish
  bookkeeping (`recordPromptUuid`, `onPromptEcho`, `pushToSession`,
  `afterUserMessagePublished`), message-status broadcasting, attachment leases,
  turn-start snapshot anchors, provider callbacks (`onInputConsumed`,
  `onSupplementDelivered`, steered requeue), and the pump turn-settling hook
  (`handleTurnSettling`: steer cleanup, queued materialization, deferred
  compaction trigger, rebuild scheduling, team settle/idle hand-off). The manager
  keeps spawn/resume/respawn/unload/clear/delete/quiesce orchestration,
  pump-exit/auto-resume, `buildPumpDeps` composition, background tasks and
  `execInSession`; it calls the controller's public facade for `send`,
  `sendContent`, `steerQueuedMessage`, `interrupt` and `withdrawQueuedMessage`,
  and its host routes `schedulePendingRebuilds` through the manager method (so
  existing facade spies still observe internal re-arms). The former manager
  helpers `projectFileBlocksForSdk` / `projectImageBlocksForSdk` /
  `isSteerableUserText` / `userTextOf` moved to this module; consumers import
  them directly from `session-turn.ts`. `quiesceEligible` and rebuild
  fences read `hasInFlightSend` instead of a manager-owned `sendStates` map; no
  runtime or persistence shape changed.
- **Task-state folding lives in `session-task-events.ts`.** The pure task
  helpers moved out of `server/session-pump.ts` into
  `server/session-task-events.ts`: `applyTaskEvent`, `applyTaskToolResults`,
  `applyTaskNotificationInjection`, `applyBackgroundTasksChanged`,
  `reconcileTasksFromStopHook`, `settleTasksOnProcessExit`,
  `pruneAndBroadcastTasks`, `taskNotificationWithOutput`, `TASK_EVENT_SUBTYPES`
  and `StopHookTaskSummary`. The module owns only task-map mutation, terminal
  cap pruning and `broadcastTasksSnapshot`; it holds no manager state and does
  not import the pump or manager. `session-pump.ts` keeps the loop, frame
  classification, `PumpDeps` and callback ordering (`recordTasksSnapshot`,
  `onTaskNotification`, `onTaskListChanged`, `onBackgroundTaskSettled`), and
  re-exports the moved helpers for compatibility. `session-manager.ts` imports
  the Stop-hook/process-exit helpers directly from the new module.
- **Deletion state and orchestration live in `SessionDeletionRegistry` +
  `SessionDeletionCoordinator`.** `server/session-deletion-registry.ts` is a
  dependency-free state machine for active delete attempt counts, ordinary /
  permanent tombstones, explicit adoption, permanent-clear replacement retry
  and the title-write barrier. `server/session-deletion-coordinator.ts` owns
  delete orchestration: team-root cascade/member notification, bounded op-lock
  teardown, provider transcript deletion, strict app-sidecar cleanup,
  permanent-delete rollback/re-adoption, worktree cleanup and `removed`
  broadcast. `SessionManager` keeps the `delete`/`clear` public facade and
  lifecycle hooks; tests use `deletionOf(sm)` / `deletionCoordinatorOf(sm)`.
  No delete wire or persistence semantics changed.
- **Spawn/resume Options and session settings live in
  `SessionSpawnOptions` + `SessionControlService`.** `server/session-spawn-options.ts`
  owns `base()` option assembly, MCP-selection application
  (`applySessionMcpServers`/`applyGlobalMcpServers`), `buildResumeOptions`,
  SDK-only option sanitization and the shared Side Chat/thinking helpers.
  `server/session-control.ts` owns effective-settings sync, capability/model
  derived projection, flag-setting persistence, session settings (agent,
  model, effort, fast mode, thinking, task budget, prefs, permission mode,
  hooks), plugin session settings/lookups, contribution selection, profile
  pin/restart and workspace relocation (`setCwd`/`setAdditionalDirectories`).
  Both take explicit host callbacks or narrow deps and never import
  `SessionManager` or the pump. `server/working-dir.ts` holds the shared
  cwd-missing helpers (routes import them directly).
  No wire, persisted-meta or provider control-call semantics changed.
- **Task persistence, reads/control and background watchers live in
  `SessionTaskWorkService`.** The service (`server/session-task-work.ts`) owns
  `TaskResultStore`, `TaskOutputStore` (shared with the native provider through
  its `taskOutputStore` getter), hydration/revive/fork-copy/delete cleanup and
  the service's background watcher registry. It exposes the task facade reads
  and controls (`backgroundTasks`, `stopTask`, `subscribeTaskOutput`,
  `readTaskOutput`, `readTaskResult`), Stop-hook/process-exit reconciliation,
  watcher start/cancel/stop/settle hooks and the pure `backgroundSubagentCount`
  / `backgroundWorkCount` projections. Dependencies enter through
  `SessionTaskWorkHost` (`getSession`, live/known guards, provider-control
  wrapper, caps, touch/persist, `broadcastGlobal`/`info` and
  `schedulePendingRebuilds` routed through the manager method); the service
  never imports `SessionManager` or the pump loop. `SessionManager` keeps the
  public task facade, lifecycle ordering, bulk-delete rollback coordination and
  the provider tasklist read; no wire, sidecar or output-spool format changed.
- **Embedded-terminal slots and channels live in `SessionTerminalService`.**
  The service (`server/session-terminal.ts`) owns the per-session PTY slot map,
  `TerminalScreenStore`, terminal-channel subscribers and terminal metrics.
  It receives a narrow `SessionTerminalHost` (`resolveSession` for live or
  persisted meta cwd, `notifyLifecycleChanged`) instead of importing
  `SessionManager`; the manager retains only the lifecycle projection
  (`broadcastTerminalLifecycle`) and its public terminal facade. `dispose`,
  `disposeAll` and `delete` preserve the existing unload/shutdown keep-file
  versus delete-remove-file contracts, idle-frame-before-channel-end ordering,
  capability/unknown/cwd HTTP errors and bounded subscriber semantics. No
  wire, persistence or `SessionBroadcaster` terminal contract changed.
- **TeamService is a facade over one `TeamRuntime` and six collaborators.**
  `server/team-core.ts` owns the shared runtime state and store/concurrency/
  host-member helpers (`TeamRuntime`: per-root/session locks, epochs, settings
  cache, retired/teardown fences, actor/member resolution) plus the public
  `TeamHost` protocol types. `server/team-snapshot-service.ts` owns snapshots,
  subscriptions, cross-host polling, wait events and stale reminders;
  `server/team-board-service.ts` owns task board validation, CAS actions and
  auto-claim; `server/team-delivery-service.ts` owns message/notice delivery,
  inbox buffering, idle flushes and root-migration inbox re-keying;
  `server/team-membership-service.ts` owns team lifecycle, roster, spawning,
  shutdown, disband, migration and member removal; `server/team-permission-service.ts`
  owns writeScopes enforcement and permission-request collaboration;
  `server/team-worktree-service.ts` owns worktree status/merge/discard
  authorization. Collaborators receive `TeamRuntime` plus explicit callback
  deps (`deliverAndRecord`, `broadcastSnapshot`, `pushTeamEvents`, `runExclusive`,
  etc.) and never import `SessionManager`, the pump, or `team-service.ts`
  back. `server/team-service.ts` keeps the existing public API and re-exports
  the host protocol types; TeamService tests use `teamServiceTestView` from
  `server/__test-utils__/team.ts`. No wire or TeamStore format changed.
- **Host-side team bridge lives in `SessionTeamHostAdapter`.** `server/session-team-host.ts`
  owns TeamService construction, implements the narrow `TeamHost` port
  (session state/member projection, teammate lifecycle and config/permission
  application, worktree status/merge/discard host ops, team binding/migration/
  cleanup), builds the `TeamToolPort`, and carries the stop-suppression state
  and team-mode/user-write orchestration that used to live in `SessionManager`.
  The manager supplies explicit host callbacks (`SessionTeamHostDeps`) for
  session spawn/fork/transcript, metadata persistence/broadcast, op locks,
  config setters, worktree git operations and deletion; the adapter never
  imports `SessionManager` or the pump loop. `SessionManager` retains only its
  public team API facade stubs and lifecycle wiring; tests use
  `teamServiceOf(sm)` / `teamToolPortOf(sm)` from
  `server/__test-utils__/session.ts`. No team wire behavior or persistence
  format changed.
- **Local shell exec state lives in `SessionExecController`.** `server/session-exec.ts`
  owns `!`/`!!` execution, the per-live-`Session` `WeakMap<Session, AbortController>`
  (removed from `SessionMiscState`), synthetic `<bash-*>` message assembly,
  local-ring vs shared-SDK dispatch through `SessionTurnController`, and
  unload/abort child-process cancellation. `SessionManager` keeps
  `execInSession`/`abortExec` public facades; rebuild/quiesce blockers and
  unload call `exec.isRunning`/`exec.abortFor`. Tests use `execOf(sm)` from
  `server/__test-utils__/session.ts`; no wire or persistence format changed.
- **Cut seeds, fork and discard live in `SessionCutService` +
  `SessionForkDiscardService`.** `server/session-cut.ts` owns reconciled
  cut-at-anchor seed composition (anchor result-frame identity append, durable
  span frames, dormant subagent completion backfill), turn-anchor loading/
  backfill, discard-anchor listing/previews and the shared result-frame
  helpers. `server/session-fork-discard.ts` owns `fork`/`discard` under the
  source op lock: readiness gates, provider fork options/MCP/skill/fastMode
  replay, pre-spawn task sidecar copy, transcript fork seed/start marker,
  turn-anchor/result-frame/subagent/snapshot sidecar inheritance and truncation,
  `deleteOriginal` cleanup and worktree removal. Host operations enter through
  explicit callbacks (`spawnFork`, `unload`, transcript deletion, worktree
  removal, admission/transcript probes); `SessionManager` keeps the public
  `fork`/`discard`/`listDiscardAnchors` facades and `teamHost` cut callbacks.
  `session-cut.test.ts` covers preview/listing/refusal; `createSideChat` is
  absent on current main. No wire, sidecar, journal or persistence format
  changed.
- **Read-side catalog, history/search, import and debug queries live in
  `SessionCatalogService`.** `server/session-catalog.ts` owns `get`/`list`/
  `listActivity`, resumable and transcript-import listing/import, history
  pages/search, subagent transcript reads/resolution, debug summaries/details
  and tasklist projections plus `mergedSessionHistory`. It takes explicit deps
  (`providers`, `transcriptImporters`, stores, `defaultProvider`) and host
  callbacks (`info`, `infoFromMeta`, `broadcastGlobal`, pending counts,
  diagnostics/tool-server/context-usage reads, op lock, and
  `readProviderHistoryPage` routed back through the manager wrapper so existing
  history-page spies observe `getHistoryPage`/resume reads) — no
  `SessionManager` or pump import. `SessionManager` keeps the public facades and
  private `info`/`infoFromMeta`; `catalog.readProviderHistoryPage` remains the
  provider implementation behind that wrapper. No wire, sidecar or persistence
  format changed.
- **Lifecycle orchestration is split into three phase services behind
  `SessionLifecycleCoordinator`.** `server/session-lifecycle.ts` is the stable
  facade and constructor; `server/session-lifecycle-shared.ts` holds the
  explicit `SessionLifecycleDeps`/host contract, shared helpers
  (`resolveConfiguredModel`/`effectiveSkillPolicyFor`/skill-policy application)
  and `SessionLifecycleSupport` (git-head capture, snapshot capture wrapper,
  CLI-debug resolution, active-worktree application, provider-handle destroy).
  `server/session-lifecycle-spawn.ts` (`SessionSpawnService`) owns
  `create`/`spawn`, `clear`/`doClear`, deferred publication and unpublished
  discard; `server/session-lifecycle-resume.ts` (`SessionResumeService`) owns
  incremental resume coalescing (`resumeInFlight`), `resume`/`doResume`,
  same-id `respawnFresh`/`respawnInPlace`, and disk/native adoption
  (`adoptDiskSession`/`adoptToNativeIfPossible`); `server/session-lifecycle-teardown.ts`
  (`SessionTeardownService`) owns `unload`, `shutdown`, per-session auto-resume
  caps (`autoResumeCounts`) and pump-exit handling (`autoResume`,
  `handlePumpExit`, `closePumpExit`, `abandonPumpExit`). None holds a
  `SessionManager` reference: domain services/stores enter through
  `SessionLifecycleDeps` and manager-resident helpers enter through the explicit
  `deps.host` callback seam (`spawn`, `respawnFresh`, `respawnInPlace`,
  `destroyProviderHandle`, `adoptDiskSession`, `adoptToNativeIfPossible`,
  `readProviderHistoryPage`, metadata persist/patch/broadcast/info,
  transcript/rebuild/task/hook helpers, pump and pending-notification hooks).
  Internal calls to the respawn/destroy/adopt/spawn seams route through
  `deps.host.*` so manager wrapper spies still observe them; spawn/resume call
  teardown's `unload` through the coordinator wiring. `SessionManager` keeps the
  public lifecycle facade and synchronous/async wrapper shapes (wrapper
  delegation preserves the original promise-resolution timing for existing
  tests) plus `resetAutoResume`, `autoResume`/`resolveCliDebug` test hooks;
  `resolveConfiguredModel` moved with the lifecycle helpers and is imported
  directly from the lifecycle module. No wire, transient
  persistence, deletion or lifecycle semantics changed.
- **Transcript rebuild and pending-input recovery live in `SessionRecoveryCoordinator`.**
  The coordinator (`server/session-recovery.ts`) owns the quiesce/rebuild
  executor (`quiesceAndRebuild`), live input drain-preserve
  (`drainInputQueue`), replay of durable drained inputs (`replayDrained`),
  crash-recovery pending-input dispatch (`recoverPendingInputs`), attachment
  re-resolution for recovery (`recoveredProviderPayload`), pending-input upload
  reference registration (`registerPendingInputReferences`), the
  quiesce-eligibility/blocker predicates (`quiesceEligible`/`rebuildBlockersOf`)
  and the app-plugin invocation probe state (`setPluginInvocationProbe`). It
  receives explicit deps (`sessions`, store getter, upload store, history cap,
  transcript, turn, exec, taskWork, subscriptionHub) and host callbacks
  (`interrupt`, `unload`, `resume`, `transcriptHead`, `drainInputQueue`,
  `recoveredProviderPayload`) so manager/transcript spies and public facades
  keep intercepting. `SessionManager` keeps the public
  `quiesceAndRebuild`/`quiesceEligible`/`setPluginInvocationProbe` facade plus
  private wrapper seams (`drainInputQueue`, `replayDrained`,
  `recoverPendingInputs`, `registerPendingInputReferences`,
  `recoveredProviderPayload`, `rebuildBlockersOf`) and the lifecycle/transcript
  host callbacks still route through those wrappers. No rebuild, drain/replay,
  transcript or persistence semantics changed.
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
plain nested object per concern (`runtime` domains and `services`) is simpler to
inspect and construct, with factory functions preventing shape drift between
the manager and test fixtures.

**Keep flat persisted fields as getters/proxies over `s.meta` for a softer
migration.** Rejected: getters preserve the old ambiguous surface and let new
code keep writing `s.title = …`; deleting the flat fields lets the compiler
enumerate every caller and makes `SessionMetaPatch` the one mutation type.

**Keep lifecycle fields on a separate runtime object and checkpoint them into
meta only on disk write.** Rejected: live mutations and the persisted snapshot
would have two homes; putting lifecycle on `Session.meta` with `messageCount`
as the only write-time checkpoint keeps a single source.

**Phase 3: add a flat intermediate `Session.runtime` wrapper and split domains
later.** Rejected: a source scan showed it would rename runtime fields twice
(`s.history` → `s.runtime.history` → `s.runtime.transcript.history`) without a
behavioral win. Phase 3 moved every remaining runtime field directly into its
final domain bucket under `Session.runtime`, and moved the handle/callbacks into
`Session.services`, so each call site was touched once.

**Put the provider handle and callbacks in one of the runtime buckets.**
Rejected: `handle`, `canUseTool`, `onElicitation`, and `onUserDialog` are
host-wired capabilities rather than state to project; keeping them in
`Session.services` makes the runtime-only guarantee obvious and lets tests build
a runtime without inventing a provider handle. Renaming `taskState` to `tasks`
also aligns the property name with the bucket it now lives in.

## Implementation map

- `server/session-meta.ts` / `server/session-meta.test.ts`: persisted meta
  contract, key-list guard, parse/coerce/write round-trip, `SessionMetaLive`,
  `SessionMetaPatch`, `sessionMetaForSpawn`, write helpers.
- `server/persistence.ts`: `SessionStore` + re-exports only.
- `server/session-types.ts`: `SessionChannels`, `SessionTaskState`,
  `SessionDispatchState`, `SessionCapabilityState`, `SessionTurnState`,
  `SessionCompactionState`, `SessionUsageState`, `SessionTranscriptState`,
  `SessionRamOverrideState`, `SessionMiscState`, `SessionRuntime`,
  `SessionServices`, their `create*` factories, and `Session` carrying
  `{ meta, runtime, services }` plus the top-level runtime-derived
  `memoryAccess` callback; compile-time persisted-key leak guard.
- `server/session-info-projection.ts` / `.test.ts`: unified projection,
  `SESSION_INFO_SOURCE` classification, team/termination helpers.
- `server/session-state-boundary.test.ts`: source-scan guard for direct meta
  writes.
- `server/permission-broker.ts`, `server/elicitation-broker.ts`,
  `server/user-dialog-broker.ts`: per-session `WeakMap` pending storage and
  `pendingOf` (plus `PermissionBroker.pendingCount`).
- `server/session-manager.ts`: spawn runtime construction via
  `createSessionRuntime` / `createSessionServices`, `patchMeta` / `touchMeta` /
  `updateMeta` gateways, pending-count injection, info overlay assembly,
  transcript facade delegation, and host callback wiring for the coordinator.
- `server/session-transcript.ts` / `server/session-transcript.test.ts`:
  `SessionTranscriptCoordinator` owning transcript maps/caches and
  ingest/reconcile/eviction/reset-journal/rebuild flows; unit tests cover seq
  assignment/accessors, recovery view sync, queued status frames, eviction
  broadcast, synchronous idle unload, single-flight retry, durable admission
  reads, armed-rebuild fencing/abort, and scheduler transitions (auto-fire +
  single-flight, rebuild-waiting emit/clear, defer/resume, retry clearing the
  defer pause, durable-pending confirmation).
- `server/session-transcript-seed.ts`: pure disk-seed reconstruction helpers
  (`mergeResultFrames`, `backfillSubagentCompletions`,
  `sidecarImageContentByUuid`, `projectSeedImageRefs`) extracted from the
  coordinator so resume/cut/fork/seed callers and the coordinator share them
  without depending on the live transcript state machine. The pure
  `backgroundSubagentLaunches` ack parser moved from `session-pump.ts` to
  `subagent-watcher.ts` (pump imports it from there), keeping the seed module
  off the pump.
- `server/stream-event-batcher.ts` / `.test.ts`: connection-scoped
  `streamEventsV1` batching state machine (16 ms window, 16-item / 256 KiB
  caps, payload extraction, flush/dispose, metrics) extracted from
  `frame-bridge.ts`; `frame-bridge.ts` composes it per subscription and
  re-exports its constants/types/factory so existing imports stay stable.
- `server/app-plugins/app-plugin-config-service.ts`:
  `AppPluginConfigService` owning per-plugin configuration stores, permission
  declarations/grants and mention-source/RPC handling behind an explicit
  `AppPluginConfigHost` callback seam; `AppPluginManager` keeps its public
  facade methods and remains the registry/runtime composition point.
- `server/app-plugins/app-plugin-command-service.ts` / `.test.ts`:
  `AppPluginCommandService` owning the in-flight invocation map, execution
  lifecycle, session-cleared cancellation, per-plugin teardown cancellation
  and typed 422 error classification (`mapCommandError`/`pluginCommandError`);
  `AppPluginManager` keeps the `executeCommand`/`hasInFlightInvocation`
  facade and routes config-service teardown cancellation to the command
  service. Focused tests cover error classification, session/settings
  projection, per-plugin cancel scoping, session-cleared unsubscribe and
  global-command isolation.
- `server/app-plugins/app-plugin-desired-state.ts`:
  `AppPluginDesiredState` owning shared desired-document adoption, revision
  gating, single-flight reconcile, source resolution/materialization, consent
  gating, desired-field application and reconcile-driven
  activation/deactivation behind an explicit `AppPluginDesiredStateHost`
  callback seam. `AppPluginManager` keeps the `syncDesired` host-operation
  facade and wires materialization/runtime callbacks; a failed host write in
  `persistInstalled` marks the service for reconcile. New desired-state
  fields extend this service rather than the manager.
- `server/routes/sessions-core.ts`, `sessions-transcript.ts`,
  `sessions-tasks.ts`, `sessions-settings.ts`, `sessions-catalog.ts`:
  session routes split by HTTP domain under the existing
  `sessions-create-body` / `sessions-team` / `sessions-workspace` pattern;
  `buildSessionRouter` only composes the five registrars plus team/workspace
  in order. Core keeps the static `/sessions/resumable` and
  `/sessions/importable` routes ahead of `/sessions/:id`.
- `server/providers/native/prompt-suggestion-service.ts` / `.test.ts`:
  `NativePromptSuggestionService` owning the suggestion snapshot, abort
  controller, in-flight promise, suppression gate, fork orchestration and
  bounded destroy wait behind a `PromptSuggestionHost` callback seam;
  `NativeSession.streamFor` captures through the service and
  enqueue/pumpLoop/interrupt/destroy call its `abort`/`destroy` surface.
- `server/providers/native/prompt/catalog.ts` / `.test.ts`: pure MCP
  instructions, MCP prompt command rows/resolution and slash-command catalog
  helpers extracted from `native-session.ts`; the session keeps only thin
  field/cache access.
- `server/permission-policy.ts` / `.test.ts`: pure permission policy tables
  (`READONLY_TOOL_NAMES`, `SAFE_AUTO_TOOLS`, dynamic first-party read-only
  lookup), plugin approval decoding/summary and SubmitPlan input validation;
  `PermissionBroker` keeps pending state, broadcasts and flow orchestration.
- `server/config-normalize.ts` / `.test.ts` and `server/config-file.ts`:
  `normalizeConfigFile` is pure (input parsed object -> frozen `ServerConfig`,
  log-update directive and notices; no global/logger/disk mutation);
  `createConfigFileStore` owns config path resolution, read-modify-write locks,
  serialized write queue, atomic writes, writable-key filtering and credential
  clearing. `server/config.ts` keeps the frozen runtime snapshot, config path
  override, load/migrate orchestration, log side-effect application and the
  existing public exports.
- `src/components/settings/global/` (`ServerTab`, `AppearanceTab`, `LogsTab`,
  `AboutTab`, `controls`): global settings tabs split out of
  `GlobalSettingsModal.tsx`; the modal keeps only tab state, config load/save,
  navigation and lazy dialog composition. `AppearanceTab` remains exported
  from `GlobalSettingsModal.tsx` for existing test/import compatibility.
- `src/components/settings/session/` (`GeneralSettingsTab.tsx`,
  `AppearanceSettingsTab.tsx`, `SkillsSettingsTab.tsx`,
  `McpSettingsTab.tsx`): session-settings tab bodies split from
  `SettingsPanel.tsx`; the panel keeps tab/nav state, prefs and API
  mutations, skills usage loading, height/overlay wiring and lazy
  composition. General owns identity/live fields and plugin session settings;
  Appearance owns per-session display overrides over global defaults; Skills
  owns policy/loaded-skill controls; MCP owns provenance boxes, cards and add
  actions.
- `src/components/useSettingsMcp.ts` / `.test.tsx`: MCP controller extracted
  from `SettingsPanel.tsx` — global `/mcp-config` names, backoff-loaded
  `mcp-status`, first-party tool filtering, provenance partitioning,
  optimistic toggle/reconnect state, add-server payload preservation and the
  installer open/save/close flow. The panel passes session, shared busy setter,
  toast and runtime translator, then feeds the derived lists to
  `McpSettingsTab`; focused tests cover provenance grouping, add-body
  preservation and confirmed toggle cleanup.
- `src/components/useSettingsUsage.ts` / `.test.tsx`: lazy detailed
  context-usage read for the Skills tab plus pull-only session usage. It owns
  the one-shot guard, abort/stale-sequence supersession, retry reset, merged
  live/detailed usage memo and reload-skills invalidation; the session settings
  tab union lives in `src/components/settings/settings-tab.ts`. Focused tests
  cover lazy trigger/merge/once-only behavior, retry after failure and reload
  invalidation.
- `src/components/useSettingsSessionActions.ts` / `.test.tsx`: editable
  session title and task-budget drafts (focus-guarded server resync, Escape
  cancel skip, commit/validation/error reset) plus the shared busy/toast
  mutation wrapper for model, permission-mode and skill-override writes.
  Focused tests cover title commit/skip/error, task-budget validation/clear,
  and mutation routing.
- `src/components/useChatQuoteController.ts` / `.test.tsx`: select-to-quote
  popover state, transcript-area ref, selection anchoring, pending-card
  add/remove/edit/delete and stale-edit auto-close extracted from `Chat.tsx`;
  the hook receives the `usePendingQuotes` operations, composer-disabled gate,
  toast and chat translator. Pending-card persistence and send-time composition
  continue to live in `usePendingQuotes` and `prompt-comments`.
- `src/components/useChatTurnTailActions.ts` / `.test.tsx`: turn-tail copy-text
  lookup, fork-to-anchor dispatch and safe fork-anchor resolution (against
  discard anchors) extracted from `Chat.tsx`; focused tests cover lookup,
  fork dispatch and failed-turn anchor degradation.
- `src/components/useChatPluginSelectionMenu.tsx` / `.test.tsx`:
  message-selection context-menu items derived from plugin contributions by
  location + `when`, with click forwarding the selection/anchor to the plugin
  command runner; focused tests cover filtering, command context and
  session-working suppression.
- `src/components/ChatContextMenu.tsx` / `.test.tsx`: transcript right-click
  menu rendering extracted from `Chat.tsx` (copy/search, plugin items, scroll
  navigation, rewind, exports, settings/group/panel/delete actions). The
  component owns its i18n/toast hooks and receives callbacks/data through
  `ChatContextMenuProps`; `SessionAskConfirm` is shared from
  `session-delete-menu.tsx`. Focused tests cover selection actions, disabled
  rewind, panel management and delete confirmation.
- `src/app-plugins/panel-ui/` (`shared.ts`, `leaf-nodes.tsx`, `HostNode.tsx`,
  `PluginPanelViewMount.tsx`): plugin panel tree renderer split into pure
  helpers/context, leaf components, node dispatch and mount lifecycle;
  `src/app-plugins/panel-ui.tsx` is the stable public entry re-exporting
  `PluginPanelViewMount` / its props.
- `server/__test-utils__/session-manager-fixture.ts`: shared real-temp-dir,
  timing, native-log, transcript/subagent and plugin hang fixtures extracted
  from `server/session-manager.test.ts` for reuse by future domain suites.
- `server/session-context-usage.ts`: pure context-usage derivation, SDK
  auto-compact facts and reconciliation helpers moved out of the pump loop
  (`session-pump.ts` re-exports them for existing imports).
- `server/session-usage-compaction.ts` / `server/session-usage-compaction.test.ts`:
  `SessionUsageCompactionCoordinator` owning auxiliary usage, context probes,
  session stats and compaction/precompute flows; tests cover context facts,
  auxiliary usage accounting, probe timeout release, mid-turn join semantics,
  precompute cancellation, manual-compact request recording and handoff cancel.
- `server/session-task-events.ts` / `server/session-task-events.test.ts`: pure
  task-state folding (`applyTaskEvent`, notification injection/XML folding,
  background live-set replacement, Stop-hook reconciliation, process-exit
  settling, tool-result joining, output-file hydration) with focused tests
  moved from the pump suite; `reconcileTasksFromStopHook` /
  `settleTasksOnProcessExit` / `applyTaskToolResults` / `taskNotificationWithOutput`
  retain the pump loop's existing callback ordering at the call sites.
- `server/session-deletion-registry.ts` / `server/session-deletion-registry.test.ts`:
  pure deletion state machine (tombstones, attempt counts, adoption,
  replacement retry, title-write barrier).
- `server/session-deletion-coordinator.ts` / `server/session-deletion-coordinator.test.ts`:
  deletion orchestration (team cascade, op-lock teardown, transcript/sidecar
  cleanup, permanent-delete rollback, worktree cleanup and broadcast).
- `server/session-spawn-options.ts` / `server/session-spawn-options.test.ts`:
  `SessionSpawnOptions` owning base/resume option assembly, MCP selection
  application, app-only key sanitization and Side Chat/thinking helpers.
- `server/session-control.ts` / `server/session-control.test.ts`:
  `SessionControlService` owning settings/projections/plugin settings/
  contribution selection/profile-restart/workspace relocation; focused tests
  cover model/effort/thinking/permission modes, plugin settings, profile/
  restart buckets, live-in-place and dormant workspace updates.
- `server/working-dir.ts`: shared `cwdMissing` / `workingDirMissingMsg`
  helpers imported directly by routes.
- `server/session-task-work.ts` / `server/session-task-work.test.ts`:
  `SessionTaskWorkService` owning task-result/output stores, hydration/revive/
  fork/delete persistence, task read/control APIs, watcher orchestration,
  Stop-hook/process-exit reconciliation and background-work counts; focused
  tests cover hydration races/native restart, fork copy/removal, control and
  dormant reads, watcher seed/cancel and count exclusions.
- `server/session-terminal.ts` / `server/session-terminal.test.ts`:
  `SessionTerminalService` owning PTY slots, persisted screens, terminal
  subscribers and metrics; focused tests cover host resolution/error mapping,
  capability-gate precedence and idempotent lifecycle teardown, while
  `server/session-manager.terminal.test.ts` remains the real-shell integration
  contract.
- `server/session-turn.ts` / `server/session-turn.test.ts`:
  `SessionTurnController` owning send/steer/withdraw/interrupt/attachment/anchor
  and turn-settling flows; tests cover idle dispatch/idempotency, queued
  dispatch, steer promotion/restoration, turn-settling callback ordering and
  input-consumption bookkeeping.
- `server/session-manager-mcp.ts`, `server/session-manager-skills.ts`,
  `server/session-pump.ts`: meta writes through the pure helpers; pump uses
  injected `pendingPermissionCount` and `session.runtime.tasks`.
- `server/session-health.ts`, `server/session-broadcaster.ts`,
  `server/subagent-watcher.ts`, brokers: runtime field access through
  `session.runtime.*` / `session.services.*`.
- `server/session-services.ts`: single owner of `SessionServices` wiring —
  resolves supplied vs broker-built interaction callbacks at spawn, writes them
  onto `services` and the spawn options, reapplies stored callbacks to resume /
  in-place respawn options (including the dialog-kind pair), and binds/replaces
  the provider handle.
- `server/__test-utils__/session.ts`: shared test spawn profile, fresh runtime
  helper (`makeSessionRuntime`), standalone `makeTestSession` fixtures, the one
  `SessionManager` live-map escape hatch (`liveSessionOf` /
  `liveSessionMaybeOf` / `liveSessionsOf`), and the `transcriptOf`,
  `usageCompactionOf` and `turnOf` test views for the private coordinators behind
  the manager facade, so manager and native e2e tests do not duplicate
  private-session cast shapes.
- `server/session-services.test.ts`: spawn callback resolution/precedence,
  stored-interaction replay, dialog-kind pairing, handle binding.
- `server/team-core.ts` plus `server/team-snapshot-service.ts`,
  `server/team-board-service.ts`, `server/team-delivery-service.ts`,
  `server/team-membership-service.ts`, `server/team-permission-service.ts`,
  `server/team-worktree-service.ts`: TeamService collaborators sharing one
  `TeamRuntime`; `server/team-service.ts` is the public facade. Team tests keep
  using `server/__test-utils__/team.ts` for private collaborator access.
- `server/session-team-host.ts`: `SessionTeamHostAdapter` owning TeamService
  construction, the `TeamHost` implementation, `TeamToolPort` wiring, team
  spawn/config/worktree/migration host operations and stop-suppression state;
  `SessionManager` keeps public team facade stubs and passes host callbacks
  through `SessionTeamHostDeps`.
- `server/session-exec.ts` / `server/session-exec.test.ts`: `SessionExecController`
  owning `!`/`!!` shell execution, per-session abort controllers, synthetic
  bash frames and local/shared dispatch; manager keeps the public facade and
  delegates rebuild/quiesce checks and unload cancellation.
- `server/session-cut.ts` / `server/session-cut.test.ts`: `SessionCutService`
  owning cut-at-anchor seed composition, anchor sidecar backfill and discard
  anchor previews; `server/session-fork-discard.ts`: `SessionForkDiscardService`
  owning fork/discard orchestration, sidecar inheritance/cleanup and provider
  spawn callbacks; manager keeps the public fork/discard/list facades.
- `server/session-catalog.ts` / `server/session-catalog.test.ts`:
  `SessionCatalogService` owning read-side list/get/activity, resumable and
  transcript-import listing/import, history/search, subagent transcript
  reads, debug snapshots and tasklist projections plus
  `mergedSessionHistory`.
- `server/session-lifecycle.ts`: `SessionLifecycleCoordinator` facade wiring
  `SessionSpawnService` (`session-lifecycle-spawn.ts`), `SessionResumeService`
  (`session-lifecycle-resume.ts`), `SessionTeardownService`
  (`session-lifecycle-teardown.ts`) and `SessionLifecycleSupport`
  (`session-lifecycle-shared.ts`); `SessionManager` keeps the public lifecycle
  facade and supplies host callbacks (`buildPumpDeps` and the pump loop stay on
  the manager). `resolveConfiguredModel` lives in the lifecycle shared module.
- `server/session-recovery.ts`: `SessionRecoveryCoordinator` owning ordered
  rebuild quiesce/execution, drain-preserve-replay, crash pending-input
  recovery and quiesce eligibility/blockers; `SessionManager` keeps the facade
  and wrapper seams (`buildPumpDeps` and the pump loop stay on the manager).
- `server/providers/native/session-context-usage.ts`: `NativeContextUsageService`
  owning native context-usage probe/pricing/breakdown/raw-index logic over the
  explicit `NativeContextUsageHost` getters; `NativeSession` keeps
  `turnSystemParts`, session-owned usage/sample fields and thin wrappers.
- `server/frame-bridge-helpers.ts` / `server/frame-bridge.ts`:
  `frame-bridge-helpers.ts` owns the `FrameSink` contract, panel-media key and
  cap, `hookSnapshotEvent`, cached `messageFrameJson`, chunked
  `sendTasksSnapshot` and `promptSuggestionFrameOf`; `frame-bridge.ts`
  re-exports `FrameSink` and keeps connection/channel state and dispatch.
- `server/routes/sessions-create-body.ts`, `server/routes/sessions-team.ts`,
  `server/routes/sessions-workspace.ts`: create-body narrowing/validation,
  Agent Team REST routes, and workspace/snapshot/file-search routes extracted
  from `sessions.ts`; `buildSessionRouter` composes them in the same URL and
  handler order.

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
- `Session` fixtures built with `as unknown as Session` still bypass
  typechecking for the grouped fields; tests that read `runtime.*` or
  `services.*` through narrow casts must keep those cast shapes in sync (e2e
  `LiveSession` helpers now nest history/tasks/handle under `runtime` /
  `services`; manager and broker fixtures use the shared runtime helper or
  nest persisted fields under `meta`).
- `PumpDeps` and `HealthMonitorDeps` gained a required
  `pendingPermissionCount` callback, so every hand-built pump/health test
  dependency must supply one.
- Pending maps are reachable only through their broker and only while the
  `Session` object is alive; debugging code must go through `pendingOf` rather
  than inspecting a session field.
- `SESSION_INFO_SOURCE` makes every new `SessionInfoBase` field a deliberate
  classification decision; adding a field to only one path fails typecheck or
  the projection parity test.
- Runtime access is three levels (`s.runtime.turn.pendingTurns`) instead of
  one; the buckets keep ownership boundaries clear, but new runtime fields must
  be added to the matching domain interface and fixture factory (`createSessionRuntime`) in
  lockstep with call sites. The one deliberate exception is top-level
  `Session.memoryAccess`, a runtime-derived `() => MemoryRoots | null` callback
  read by the permission broker; `runtime.capabilities` no longer carries
  `memoryRoots` (see [auto-memory as a bundled App Plugin](2026-12-18-auto-memory-as-plugin.md)).
- Transcript/usage/turn state is reached through `SessionManager`'s facade or
  the matching coordinator accessors; new transcript/usage/turn code belongs in
  its coordinator with explicit host callbacks rather than growing the manager
  or importing it back. Tests that need private coordinator state use
  `transcriptOf(sm)` / `usageCompactionOf(sm)` / `turnOf(sm)` from
  `server/__test-utils__/session.ts`. `session-coordinator-boundaries.test.ts`
  pins the one-way import graph. `session-pump.ts` imports the pure context
  usage module rather than the coordinator, and the manager retains
  `buildPumpDeps` / pump-exit lifecycle as composition/orchestration code.
- Terminal slot/channel state is reached through `SessionTerminalService` and
  the manager's public terminal facade; new terminal code belongs in the
  service with host callbacks rather than growing manager fields or importing
  `SessionManager` back.
- Task-state folding belongs in `session-task-events.ts`; the pump owns only
  loop/orchestration and callback ordering, and must not absorb task-map
  mutation back into the loop. The pump's compatibility re-exports can be
  removed once downstream imports are fully migrated.
- Task durability, reads/control and background watcher lifecycle belong in
  `SessionTaskWorkService`; new task features should extend the service with
  host callbacks rather than growing manager task fields. Tests that need the
  private service use `taskWorkOf(sm)` from `server/__test-utils__/session.ts`.
- Spawn/resume Options construction and session setting/control flows belong
  in `SessionSpawnOptions` / `SessionControlService` with explicit host
  callbacks; tests that need the private spawn builder use `spawnOptionsOf(sm)`.
  MCP/Skill forwarding proxies and the provider tasklist read intentionally
  remain in the manager.
- Deletion tombstones and title-write barriers belong in
  `SessionDeletionRegistry`, and delete orchestration belongs in
  `SessionDeletionCoordinator`; tests use `deletionOf(sm)` /
  `deletionCoordinatorOf(sm)`. `clear` and team-migration orchestration remain
  in the manager and call the coordinator for source/replacement deletion.
- Team coordination logic belongs in the six TeamService collaborators backed
  by `TeamRuntime`, not in `team-service.ts` or `SessionManager`. Host-side team
  operations belong in `SessionTeamHostAdapter` with explicit deps callbacks;
  new cross-collaborator side effects go through explicit deps callbacks; tests
  needing private collaborator state use `__test-utils__/team.ts` or
  `teamServiceOf(sm)` / `teamToolPortOf(sm)` from
  `server/__test-utils__/session.ts`.
- In-flight `!`/`!!` abort state belongs in `SessionExecController`, not
  `Session.runtime.misc`; tests simulating an active exec use `execOf(sm)`.
- Fork/discard orchestration and cut-seed projection belong in
  `SessionForkDiscardService` / `SessionCutService`; new fork/discard features
  extend their explicit deps rather than growing `SessionManager`. Sidecar
  formats and cut semantics stay in `session-cut.ts` as the single source.
- Read-side catalog/history/search/import/debug/tasklist queries belong in
  `SessionCatalogService` with explicit deps; routes keep their existing
  `SessionManager` facade calls (a future `SessionCatalogPort` can narrow them
  without moving code again).
- Lifecycle phase logic belongs in `SessionSpawnService`, `SessionResumeService`
  or `SessionTeardownService` (sharing `SessionLifecycleDeps`/`SessionLifecycleSupport`);
  `SessionLifecycleCoordinator` remains the thin facade/wiring point and
  `SessionManager` the public facade. New lifecycle features extend the phase
  service's explicit deps/host callbacks rather than growing `SessionManager`
  fields or importing the manager/pump back. The manager's synchronous
  spawn/respawn wrappers and host callback routing must stay intact so existing
  facade spies and promise-timing contracts keep working.
- Rebuild/quiesce orchestration and crash pending-input recovery belong in
  `SessionRecoveryCoordinator`; new rebuild/recovery features extend its
  explicit deps/host callbacks rather than growing `SessionManager`. The
  manager's wrapper seams remain the interception points for existing tests.
- The `streamEventsV1` batching policy belongs in `server/stream-event-batcher.ts`;
  `frame-bridge.ts` owns only subscription lifecycle and wire-order barriers
  (flush before durable frames / `session-cleared`), and keeps its re-exports
  for callers that still import the constants/factory from the bridge.
- App-plugin configuration, permissions and mention RPC belong in
  `AppPluginConfigService`; new changes there extend `AppPluginConfigHost`
  rather than growing `AppPluginManager`. Desired-document adoption,
  materialization and reconcile activation belong in `AppPluginDesiredState`
  and extend `AppPluginDesiredStateHost`; `AppPluginManager` keeps only the
  host-operation wrapper and composition callbacks. If the host seam grows
  further, narrow high-fan-out callbacks (especially runtime activation)
  behind a smaller collaborator instead of adding more manager callbacks.
- Disk-seed backfill/projection helpers belong in
  `session-transcript-seed.ts`; new seed logic must not import the coordinator,
  `session-pump.ts` or the manager. Live transcript ingest/reconcile/scheduler
  state stays in `SessionTranscriptCoordinator`; tests get private access via
  the coordinator test view or the focused scheduler cases in
  `session-transcript.test.ts`.
- In-flight plugin command state and cancellation belong in
  `AppPluginCommandService`; do not reintroduce an `inFlight` map or command
  error-classification methods in `AppPluginManager`. New domains for session
  routes belong in the matching `routes/sessions-*.ts` module with only the
  deps it needs; `routes/sessions.ts` stays composition-only and must keep the
  static routes before `/sessions/:id`.
- The native turn-end suggestion lifecycle (snapshot/abort/in-flight/destroy)
  belongs in `NativePromptSuggestionService`; new callers use its
  `captureSnapshot`/`maybeSuggestPrompt`/`abort`/`destroy` API rather than
  touching session fields. Prompt catalog/MCP guidance projections belong in
  `prompt/catalog.ts`; the turn loop (`pumpLoop`) stays in `native-session.ts`.
- Permission allowlists, plugin approval decoding and plan-input validation
  belong in `permission-policy.ts`; PermissionBroker owns only pending
  maps/broadcast/flow orchestration and must import policy helpers rather than
  re-declaring the sets.
- Config normalization stays pure in `config-normalize.ts` (no global state,
  logger or file I/O); config file locking/queueing/atomic persistence stays in
  `config-file.ts`; `config.ts` remains the stateful public facade. New config
  fields belong in the normalizer/defaults, not in the file store.
- Global settings tab views belong under `src/components/settings/global/`;
  `GlobalSettingsModal.tsx` owns only modal orchestration and must not regain
  update/log/appearance domain logic. Session settings tab bodies belong under
  `src/components/settings/session/`; `SettingsPanel.tsx` owns tab/nav state,
  API mutation orchestration and composition rather than tab-specific JSX.
  MCP status/provenance/action loading belongs in `useSettingsMcp.ts`; extend
  that hook rather than regrowing MCP polling/optimistic logic in the panel.
  Skills detailed-usage loading/retry/reload and session-usage state belong in
  `useSettingsUsage.ts`; extend that hook rather than regrowing lazy-load and
  merge logic in the panel. Editable title/task-budget drafts and shared
  session mutation wrappers belong in `useSettingsSessionActions.ts`. Plugin
  panel node rendering belongs under
  `src/app-plugins/panel-ui/`; keep the `panel-ui.tsx` public re-export stable
  for host consumers and tests.
- Composer's `@` picker trigger/query state, candidate row assembly (quotes,
  sessions, actions, plugin sources, files, links) and settle/drill/dismiss
  actions live in `useComposerAtPicker.ts`; history recall + wheel navigation +
  draft-image stash live in `useComposerHistoryNavigation.ts`. `Composer.tsx`
  owns the editor, attachments and layout. New mention sources extend the
  picker hook rather than growing Composer.
- Session context-usage reads/probes/seeding, context-usage reconciliation,
  session statistics and aux-usage reads live in
  `server/session-context-usage-service.ts`; `SessionUsageCompactionCoordinator`
  owns compaction/precompute/handoff execution and delegates its public usage
  methods. Pure accounting math stays in `server/session-context-usage.ts`.
- Chat composer draft restoration/debounced persistence lives in
  `useChatDraftPersistence.ts`; send / bash / scheduled-send orchestration lives
  in `useChatSendController.ts`; select-to-quote popover/card editing lives in
  `useChatQuoteController.ts`; turn-tail copy/fork/anchor actions live in
  `useChatTurnTailActions.ts`. `Chat.tsx` keeps transcript subscriptions, refs,
  composer/command callbacks and wires them into the hooks. New quote
  selection/popover behavior extends the controller rather than the panel;
  pending-card persistence and send-time composition stay in
  `usePendingQuotes` / `prompt-comments`; new turn-tail behavior extends the
  turn-tail hook instead of the panel; plugin selection-menu filtering and
  command dispatch live in `useChatPluginSelectionMenu.tsx`; transcript
  right-click menu items/actions live in `ChatContextMenu.tsx` and new entries
  extend that component rather than the Chat render body.
- Composer's `@` picker trigger/query state, candidate row assembly (quotes,
  sessions, actions, plugin sources, files, links) and settle/drill/dismiss
  actions live in `useComposerAtPicker.ts`; `Composer.tsx` owns the editor,
  attachments and layout. New mention sources extend the hook rather than growing Composer.
- Pure git porcelain/diff parsers, path/ref validators and diff truncators live
  in `server/git-parse.ts`; `git.ts` owns the `runGit` execution layer and
  re-exports the public helper surface (`trimGitErrorOutput`,
  `validateRepoRelativePath`, `parseNumstatZ`, `validateRef`,
  `validateCommitHash`). New parsers belong in `git-parse.ts`.
- ChatPanel session-generation commits (permission/fast/effort/model/agent/
  thinking) live in `useSessionSettingsCommits.ts`, with the pure thinking
  projections in `chat-panel-settings.ts`; `ChatPanel.tsx` keeps menu anchors,
  optimistic composer UI and title/worktree orchestration.
- Inbound WS client-frame parsing, validation and dispatch live in
  `server/frame-bridge-client-frames.ts` over the narrow `ClientFrameHost`
  surface; `frame-bridge.ts` owns connection state and channel drivers and only
  wires the host object. New client frame kinds extend the dispatcher instead
  of growing `SessionConnection`.
- Team side-panel page state and mutations stay in `TeamPage.tsx`; pure
  member-config/filter/task-board helpers live in `team-page-helpers.ts`, the
  task row renderer in `TeamTaskRow.tsx`, and the inline member action panels
  in `TeamMemberPanels.tsx`. New TeamPage views extend those modules rather
  than regrowing the page component; DOM classes/roles remain the test contract.
- Shared SessionManager test fixtures belong in
  `server/__test-utils__/session-manager-fixture.ts`; new suites import them
  rather than copying timing/transcript/plugin fixtures into another file.
  Domain test splitting should add shared mocks/fixtures deliberately instead
  of duplicating `vi.mock` blocks.

## Testing

- `server/session-meta.test.ts`: full-field round-trip, key-list guard, legacy
  `claude` → `native` and `plan` → `default` coercion, team binding, option
  snapshot, spawn precedence/lifecycle resets, write-helper non-aliasing.
- `server/session-info-projection.test.ts`: 68-key classification coverage,
  live/dormant base parity, dormant defaults vs live overlay values, provider
  fallback/context reads, transient reason/phase, team helper.
- `server/session-state-boundary.test.ts`: no direct `*.meta.<field> =`
  assignments outside `session-meta.ts`.
- `server/session-usage-compaction.test.ts`, `server/session-turn.test.ts`,
  `server/session-task-events.test.ts`, `server/session-task-work.test.ts`,
  `server/session-deletion-registry.test.ts`,
  `server/session-deletion-coordinator.test.ts`,
  `server/session-spawn-options.test.ts`, `server/session-control.test.ts`,
  `server/session-terminal.test.ts` and
  `server/session-coordinator-boundaries.test.ts`: focused coordinator/service
  tests plus the structural import-direction guard; `session-pump.test.ts`
  retains pump-loop task lifecycle/persist-hook coverage and imports the moved
  helpers from `session-pump.ts` (the compatibility re-export). Lifecycle
  extraction is covered by the full `server/session-manager.test.ts` suite
  (create/resume/clear/unload/respawn/adoption/auto-resume/deferred
  publication/shutdown and wrapper-spy timing cases) plus
  `server/session-manager-team.test.ts` and the coordinator boundaries guard
  (`session-lifecycle.ts` must not import the manager or pump). Rebuild/quiesce
  and pending-input recovery coverage stays in the `session-manager.test.ts`
  rebuild/drain-preserve-replay/crash-recovery sections, with
  `session-recovery.ts` included in the boundaries guard. Native context
  usage extraction is covered by `native-session.test.ts`,
  `memory-loop.test.ts`, `native-session-read-file.test.ts` and
  `e2e-context-window.test.ts` (350 cases), plus `native/host-free.test.ts`
  and `native/vocabulary/neutrality.test.ts` structural guards. Frame-bridge
  helper extraction keeps `server/frame-bridge.test.ts` green (72 cases), and
  the route split keeps the `server/routes` + `server/ws.test.ts` suites green
  except the pre-existing environment-only daemon launcher failure (708 passed,
  1 skipped in the route/ws run).
- Broker, pump, manager, MCP, skills, steering, file-block, watcher, broadcast,
  health, e2e and fixture suites updated for `Session.meta`, `Session.runtime`
  domains and `Session.services`; `server/session-transcript.test.ts` covers the
  extracted transcript coordinator (13 cases including scheduler auto-fire/
  single-flight, rebuild-waiting emit/clear, defer/resume, retry clearing the
  defer pause and durable-pending confirmation) and
  `server/session-manager-helpers.test.ts` covers the pure backfill/merge/
  seed-projection helpers imported directly from
  `server/session-transcript-seed.ts` (plus model-resolution cases split out
  of the manager suite) /
  `compact-hooks.test.ts` / `session-outline.test.ts` use the shared coordinator
  test views for private access. The P0 batch adds focused suites for the
  plugin command service (43 tests across the command/manager integration
  files), domain route split (709 routes+ws tests), native prompt suggestion
  service/catalog (4 + 4 focused tests alongside 339 native-session/prompt
  tests) and permission policy (144 policy+broker tests). The next P1 batch
  adds config-normalize tests (pure defaults/validation/legacy-first-party
  folding) alongside 223 existing config/profile/route tests, and keeps
  `GlobalSettingsModal` tests (36), panel UI renderer tests (26) and the
  session manager suite (766) green after tab/renderer/fixture extraction.
  The seed extraction keeps `session-pump.test.ts`,
  `subagent-watcher.test.ts`, `session-cut.test.ts` and `transcript-incident.test.ts`
  green (355 focused tests) with `backgroundSubagentLaunches` imported from
  `subagent-watcher.ts`; `session-coordinator-boundaries.test.ts` pins the seed
  module off the coordinator/pump/manager and the coordinator off the pump.
  `stream-event-batcher.test.ts` adds 7 timer/cap/
  teardown unit tests alongside `frame-bridge.test.ts` (86 combined), and the
  app-plugin config service extraction keeps the 6 plugin suites green (60
  tests); the desired-state extraction keeps the manager, split, desired-store,
  default-install and marketplace-desired suites green (43 focused tests);
  session-settings tab extraction keeps the SettingsPanel, MCP-card and
  PluginSessionSettings suites green (59 tests); the follow-up Skills/MCP tab
  split plus the new quote-controller hook tests keep those suites plus
  QuoteSelectionToolbar green (73 tests, including 5 hook cases). The MCP
  controller hook adds 3 focused tests (62 combined with SettingsPanel suites)
  and the turn-tail hook adds 2 focused tests. The settings usage hook adds 3
  focused tests (49 combined with the SettingsPanel/MCP hook suites) and the
  plugin selection-menu hook adds 2 focused tests. The session-actions hook
  adds 4 focused tests and `ChatContextMenu` adds 2 focused tests (52 combined
  with the SettingsPanel and Chat send-scroll suites).
  `tsc -p tsconfig.json --noEmit`, `tsc -p tsconfig.node.json --noEmit`,
  `npm run lint`, `npm run verify:agent-notes` and `npm run build` pass, and
  `server/session-manager.test.ts` + the transcript/sidecar/store/writer suites
  pass (946 tests). The full `npm run typecheck` still stops in
  `desktop/tsconfig.json` on pre-existing `Buffer`/`BodyInit` errors in
  `server/api-response-edge.ts` and `server/static-assets.ts` (files untouched
  by this change).
