# Agent Note: Phase 4 — deleting the claude provider and the SDK package

Status: implemented

## Problem

Phases 1–3 removed every reason the SDK package had to stay: the first-party
tool servers run on the MCP SDK, the host's SDK types are vendored, legacy
sessions adopt on resume, and tokenless users get a setup-required state. What
remained was the destructive pass — delete the provider, its subprocess
lifecycle, its UI surfaces, and the package itself — without stranding a single
legacy transcript or breaking the provider-agnostic manager.

Three facts made the ordering load-bearing:

- `registry.get(name)` throws for an unregistered name, and the manager resolves
  `meta.provider ?? defaultProvider` through it at ~15 dormant read sites. Stored
  `claude` metas with no registered claude provider break every one of them, so a
  load-time remap is mandatory, not optional.
- Adopt-on-resume keyed on the META (`meta.provider === 'claude'`). Remapping
  first would therefore DISABLE adoption and strand every CLI transcript.
- The process-monitor machinery in the manager (`closingHandles`,
  `resumeAfterProcessExit`, the close-waits) was claude-subprocess specific:
  native handles close via `destroy()` and never registered there.

## Decision

The deletion shipped as seven reviewed commits on `main`.

### 4a–4c — gate first, then delete (`d836a538`)

**The adopt gate is re-keyed to the DISK FACT before the remap lands.**
`adoptClaudeMetaToNativeIfPossible` fires when a CLI transcript exists for
`(id, cwd)` and no COMPLETE native successor is published — not when the meta
says `claude`. Completeness (`totalBytes === completeBytes`), not bare existence:
a torn successor falls through to re-conversion from the intact CLI source. Only
then does `effectiveDefaultProvider()` collapse to `native` and the load coercion
remap stored `claude` / provider-less metas.

Deleted: `server/providers/claude/` (16 files), `claude-binary.ts`,
`process-monitor.ts`, the CLI health route, the `--claude-binary` flag, the
`claudeCli` / `agentSdk` update-info overlays. The manager lost
`handleProcessExit`, `closingHandles`, `resumeAfterProcessExit`, the close-waits
and the `exiting` field; `destroyProviderHandle` is now just `handle.destroy()`.
`win32-job.ts` keeps `processIdentity` / `captureBirthTime` / `killTreeWin32`
(exec, terminal, native hooks/MCP/bash still need them) and loses the Job-object
API. `deleteProviderTranscript`'s JSONL fallback STAYS — deleting a legacy
session should still clean its CLI file.

The manager test suite replaced its `vi.mock(SDK)` with a **fake provider test
double** (`server/__test-utils__/fake-claude-provider.ts`) registered through
`vi.mock('./providers/default-providers.js')` beside the REAL native provider, so
the native-specific describes keep real native. The double is still NAMED
`claude` — a historical label for a controllable frame stream, not a shipped
provider.

### 4d — the package leaves (`1cbf4824`)

`@anthropic-ai/claude-agent-sdk` and its platform optionals left `package.json`
and the lockfile; `build.mjs` / `desktop/build.mjs` externals and the
`electron-builder.yml` `@anthropic-ai` globs went with them.
`scripts/vendor-sdk-types.mjs` survives as the provenance tool with a header note
that re-extraction needs a temporary `npm i --no-save`; `shared/sdk-shapes/` is
the sole source of truth.

### 4e — the dead surfaces (`2fe5ce25`, `197e92cb`, `cf8d7e05`, `68ba2f03`, `710e2244`)

- **Provider picker + pre-create capability map.** The dialog omits `provider`
  (the server default governs); `shared/provider-capabilities.ts`, its behavioral
  test and the server agreement pin are deleted — the picker was their only
  production consumer. `NewSessionForm.provider` STAYS: New-like-this and Restart
  carry the source session's provider.
- **Sandbox UI + `sandboxSupported` projection** removed; the server vertical
  stays dormant (see Consequences).
- **Setup wizard Step 0** (the `/health/claude` CLI probe, whose route 4b had
  already deleted) retired; the wizard starts at Auth Token.
- **`providerDiscoversScope` deleted** — native discovers every writable root plus
  plugin skills, so the predicate was always true for any valid `SkillScope` and
  its two SettingsPanel filters were dead.
- **The crash-recovery ladder deleted.** Its only trigger was `handleProcessExit`,
  gone in 4a–4c, so nothing set `session.lastCrash` and the whole ladder was
  unreachable. Native failures ride the pump-error → `cleanupPump` termination
  path. The user-facing "Fork from last completed turn" recovery fork
  (`forkFromLastSafe` / `crash_recovered_fork`) is a SEPARATE live feature and is
  untouched.
- **The subagent-transcript router collapsed to native.**
  `subagent-transcript-hub.ts` keeps only the host wire vocabulary (the neutrality
  pin bans core imports of that path, so the file stays);
  `createSubagentTranscriptHub` is a resolve-then-delegate factory preserving the
  subscribe-time 404/501. The deleted hub's two metrics series are re-emitted from
  the native source.
- **Dead cost-model fields removed.** Native has no USD cost model: the
  StructuredPanel budget field (and its `claude` fetch-failure fallback that
  re-enabled it) and the create dialog's "Max budget (USD)" field are gone. The
  API-level `maxBudgetUsd` field stays for direct callers.

## Alternatives considered

- **Remap stored metas before re-keying the adopt gate.** Rejected: adoption
  short-circuits on a non-claude meta, so every legacy transcript would be
  stranded with no reader (the claude history path is deleted in the same pass).
  The gate-first order is pinned by an adopt test that converts a REMAPPED meta.
- **Existence-only successor check in the adopt gate.** Rejected after review: a
  torn successor (a crashed prior conversion) would short-circuit adoption
  forever. The gate checks completeness so the intact CLI source re-converts.
- **Convert-on-read for legacy sessions.** Rejected as a larger change: it makes
  every dormant read path a conversion trigger. The accepted cost is empty
  dormant reads until first resume.
- **Delete the whole sandbox vertical (route, method, validator, persisted
  field).** Deferred: that is a wire-format change. The UI + projection go now;
  the persisted type stays dormant. The load remap DROPS the intent so a legacy
  sandbox session can still spawn.
- **Keep the crash ladder for native.** Rejected: its trigger is gone, so it is
  unreachable code, not a safety net. Native's pump-error termination is the real
  path.
- **Rewrite the manager tests onto native's scripted stream.** Rejected in favour
  of the fake provider double: ~950 SDK-mock references and the controllable
  frame pacing are the suite's value; a fake provider preserves both without
  rewriting every assertion.
- **Rename the fake double to a neutral name in the same pass.** Deferred: it is
  a test-only label with no production branch depending on it (the manager is
  seam-neutral by pin). Renaming it rides with retiring the CLI-disk readers it
  still consumes.

## Consequences

The registry registers native only; the SDK package is not a dependency; the
manager stays provider-agnostic (`seam-neutrality.test.ts` green throughout). Full
typecheck, build, desktop build and the unit suites are green at every commit.

Known gaps and deliberate half-measures:

- **Legacy dormant reads render empty until first resume** (the lazy-adopt
  verdict's accepted cost). The CLI JSONL is never overwritten, so a later resume
  with credentials converts losslessly.
- **The sandbox vertical is fully removed** (follow-up commit). The UI and
  projection went in 4e; the persisted `SessionMeta.sandbox` / `SessionInfo.sandbox`,
  `POST /sessions/:id/sandbox`, `setSandbox`, `shared/sandbox.ts` + its validator,
  the `supportsSandbox` capability and both 501 guards followed. A legacy meta's
  persisted `sandbox` key is simply not read on load (pinned by a raw-disk test);
  an unknown create-body key is dropped by the route whitelist. The permission
  broker remains the honest execution gate — a DSH-style bounded confinement is
  a separate future feature, per the Phase 0 verdict.
- **The fake provider double is now `test`** (`server/__test-utils__/fake-test-provider.ts`,
  follow-up commit): the manager/broker/route suites pin an arbitrary label the
  seam never special-cases. The only remaining `'claude'` literals are the LEGACY
  ones that must stay — the persistence remap, its tests, and the adopt
  converter's provenance stamp. The CLI-JSONL readers (`readSubagentTranscript` /
  `parseSubagentLines`) survive as that double's fixture backing; no production
  path reads them.
- **The notice and the MCP provenance box were retired in a follow-up**
  (`LockedFeatureNotice`, the `.locked-feature-notice` class and
  `--locked-feature-note-*` tokens; the "CLI-discovered" box deleted because
  native's only `source` value is `'sdk'`, so `McpServerStatus.source` narrowed to
  that literal and the config-scope badge went with it).
- **The keyword model-capability classifier survives** — replacing it with
  declared per-route capabilities is open work in the removal note, not a
  deletion.
- **Environment baseline.** The worktree test family fails under git 2.53 +
  system `core.autocrlf=true` and under parallel load; proven pre-existing via
  pathspec-stash runs at HEAD, not caused by this phase.

## Related

- [Native-only provider removal](2026-11-30-native-only-provider-removal.md)
  — the parent decision: the Phase 0 verdicts and the phase sequence.
- [Lazy adopt-on-resume](../feature/2026-11-30-native-adopt-on-resume.md)
  — the converter whose gate this phase re-keys to the disk fact.
- [Tokenless setup-required](../feature/2026-11-30-tokenless-setup-required.md)
  — the credential gate a remapped tokenless session hits on resume.
- [Auth-aware native default flip](../feature/2026-11-27-native-default-flip.md)
  — the mechanism `effectiveDefaultProvider()`'s collapse supersedes.
- [Native capability gating projection](../feature/2026-11-26-native-gating-projection.md)
  — the pre-create map and sandbox projection deleted here.
- [Host vocabulary internalization](2026-11-30-host-vocabulary-internalization.md)
  — the vendored shapes that became the sole source of truth when the package left.
- [Provider seam neutralization](2026-11-18-provider-seam-neutralization.md)
  — the seam-neutrality pin that kept the manager provider-agnostic through the
  deletion.