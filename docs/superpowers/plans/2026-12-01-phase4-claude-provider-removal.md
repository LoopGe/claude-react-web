# Phase 4 plan — delete the claude provider, drop the SDK package

> 2026-12-01. Executes the Phase 4 verdict of the
> [native-only provider removal](../../../.agents/notes/implemented/architecture/2026-11-30-native-only-provider-removal.md).
> Phases 1–3c are shipped and pushed (sdk-tools de-SDK, host type
> internalization, hooks bridge, adopt-on-resume, setup-required). Phase 4
> prep (11 host fixture tests decoupled from SDK types) is pushed (`bf3c8218`).
> This plan covers the remaining destructive deletion.
>
> Rev 2 (2026-12-01): review against the code found the 4a remap/adopt
> contradiction (adopt keys on the META, not the transcript), the missing
> CLI-health/About/SetupPage surface, an incomplete test list, and the
> missing E2E-fixture stage. Folded in below.

## Verified starting facts

- **No host production file outside `server/providers/claude/**` imports the
  SDK package at runtime** (grep-verified; Phase 2 vendored the host types,
  Phase 1 the sdk-tools hosting). The native provider + adapters + sdk-tools
  are SDK-free. So once the claude provider and its infrastructure are gone,
  the package has **zero runtime consumers** and can leave `package.json`.
- The remaining SDK string matches in host files are COMMENTS or the
  claude-only infrastructure (`claude-binary.ts`, `process-monitor.ts`,
  `update-checker.ts` version probe, `health-routes.ts` CLI probe,
  `cli/args.ts` flag, build externals).
- `process-monitor` machinery in `session-manager` is **claude-subprocess
  specific**: `closingHandles` is populated only by the claude process-exit
  path; native handles close via `destroy()` and never register there, so
  with claude gone `closingHandles` is always empty and the close-wait is a
  no-op. `resumeAfterProcessExit`, `handleProcessExit`, `onProcessExit`,
  `reapRetiredJobs` likewise have no native subject.
- **Adopt-on-resume keys on the META**: `adoptClaudeMetaToNativeIfPossible`
  (`native-adopt.ts`) opens with `if (meta.provider !== 'claude') return meta`.
  A load-time remap of stored `'claude'` metas to `'native'` therefore
  DISABLES adoption unless the gate is re-keyed first (Stage 4a).
- `registry.get(name)` throws `HttpError(400, 'unknown provider')` for an
  unregistered name, and `session-manager` resolves `meta.provider ??
  defaultProvider` through it at ~15 sites (history page/entries, delete,
  rename, tasklist, composeTranscriptEntries, memory store, subagent
  transcripts, fast-mode fork/clear). Stored `'claude'` metas with no
  registered claude provider break every dormant read path — the remap is
  mandatory, not optional.
- `session-manager.test.ts` carries ~950 claude/SDK-mock references — the
  largest test rewrite. The claude directory holds **12** test files;
  `process-monitor.test.ts` is deleted with its subject. Six MORE host tests
  `vi.mock` the SDK package (list in Stage 4c) and one native test
  (`native/hooks/parity.test.ts`) imports `ClaudeProvider` directly.
- The update-info About surface carries TWO claude overlays: `claudeCli`
  (probed by `health-routes.ts` `probeClaude` via execFile `--version`,
  shared cache with `GET /health/claude`) and `agentSdk`
  (`update-checker.getAgentSdkVersion`). The wire fields in
  `shared/update-info.ts` are `claudeCli?` / `agentSdk?` (there is NO
  `agentSdkVersion` field). `SetupPage` wizard Step 0 calls
  `GET /health/claude` for CLI detection.
- E2E fixture `tests/browser/fixtures/app-panel-state-server.mjs` registers
  ONLY a fake `'claude'` provider and passes no `defaultProvider` override —
  it breaks the moment the effective default becomes native.

## Execution order (each stage typecheck-green before the next)

The dependency order is forced: nothing may import the SDK at runtime when
the package leaves. Stages are verified incrementally; the phase lands as a
small number of logical commits (recommended: 4a–4c one commit, 4d–4f one
commit — or a single Phase 4 commit once fully green). Every commit is
reviewed (`code-review` on the full diff) and pushed to main per the
standing authorization.

### Stage 4a — re-key adopt, THEN collapse the default + remap

Order inside the stage is load-bearing (the remap must not precede the
gate change):

1. **Re-key `adoptClaudeMetaToNativeIfPossible`** (`server/providers/
   native-adopt.ts`) from `meta.provider === 'claude'` to the DISK FACT:
   a CLI transcript exists for `(id, cwd)` AND no native successor log is
   published yet. The converter already reads the CLI JSONL and publishes
   non-overwriting, so the gate is a probe, not a new read path. Keep the
   credential gate (the session's OWN profile) and the
   `defaultProvider === 'native'` gate. Policy stays provider-side; the
   manager still never compares provider names (seam-neutrality pin).
   Idempotence: a published successor short-circuits the conversion.
2. `server/config.ts`: `effectiveDefaultProvider()` returns `'native'`
   unconditionally (the auth-aware branch retires; the function stays as the
   single source so callers need no change). Update its doc comment.
3. `server/persistence.ts`: the load coercion of a missing/`'claude'`
   provider remaps to `'native'` (the comment at the coercion site already
   assigns this to Phase 4). Keep the coercion loud about unknown providers
   other than the legacy claude fact.
4. `server/session-manager.ts`: `defaultProvider` getter still honors an
   explicit override (tests/embedded hosts); the effective default is now
   native. `adoptToNativeIfPossible` now fires for remapped metas whose log
   is still CLI — the resume/fork call sites are unchanged.

**Known consequence (decide + record):** a tokenless legacy session remaps
to native; resume hits the setup-required gate (3c semantics), and BEFORE
adoption its history reads are empty (the native reader cannot read CLI
JSONL; the claude reader is gone). The CLI JSONL stays byte-identical, so a
later resume WITH credentials still converts losslessly. Accept
"empty history until setup + first resume" and write it into the Phase 4
decision record; the alternative (convert-on-read) is a larger change and
is rejected for this phase.

Verify: `config.test.ts`, `persistence.test.ts` (legacy claude meta →
native pin), `native-adopt` tests (disk-fact gate converts a remapped meta;
refuses tokenless; idempotent on a published successor), manager
resume/fork tests for a legacy CLI transcript under a remapped meta,
manager auth-aware suite (rewrite token→native / tokenless→claude
expectations to native-only + setup-required).

### Stage 4b — delete the claude provider + infrastructure + references

Delete files:
- `server/providers/claude/` (whole directory: provider, session, steering,
  inprocess-hooks + all 12 test files).
- `server/claude-binary.ts` (+ `claude-binary.test.ts`).
- `server/process-monitor.ts` (+ `process-monitor.test.ts`).

Remove references (compile-driven; typecheck after each cluster):
- `server/providers/default-providers.ts`: drop the `ClaudeProvider` import +
  registration + `claudeBinary`/`logsDir` claude-only options + the
  `ProcessExitInfo` type import; register native only.
- `server/bootstrap.ts`: drop `resolveClaudeBinary` import + the
  `claudeBinary` option + the resolution block + the `ProcessMonitor`
  construction + `onProcessExit` wiring + the `claudeBinary` arguments to
  `buildHealthRouter`/`buildUpdateRouter` + the user-visible
  "pass --claude-binary" warning string.
- `server/session-manager.ts`: remove the process-monitor integration —
  `import { reapRetiredJobs, ProcessExitInfo }`, `closingHandles`,
  `resumeAfterProcessExit`, `handleProcessExit`, the `onProcessExit`/
  `reapRetiredJobs` GC-tick wiring, the resume close-wait (`doResume`
  `closing` block), the unload/delete close-wait blocks, `exitSafetyTimeout`
  handling. Native `destroy()` is the only close path. **This is the riskiest
  surgery** — enumerate every reference (grep list in the appendix), remove
  the claude-only branches, keep the provider-agnostic lifecycle. The
  seam-neutrality pin (zero provider-name comparisons) must stay green.
- `server/routes/health-routes.ts`: delete `probeClaude` /
  `getClaudeHealth` / `GET /health/claude` + the `claudeBinary` router
  parameter; keep the remaining health routes.
- `server/routes/update-routes.ts`: `withVersionOverlays` drops the
  `claudeCli` + `agentSdk` overlays (and the `getClaudeHealth` /
  `getAgentSdkVersion` imports); `buildUpdateRouter` drops the
  `claudeBinary` parameter.
- `server/cli/args.ts`: drop `--claude-binary` flag + `claudeBinary` field +
  HELP text; update the tagline (no longer "powered by claude-agent-sdk").
- `server/cli/doctor.ts`, `server/cmd-shim.ts`: drop claude-binary checks
  (cmd-shim keeps `resolveNpm`; only the claude consumer goes).
- `server/providers/types.ts`, `server/providers/steering-format.ts`,
  `server/routes/sessions.ts`: remove claude-specific comments/branches
  (mostly doc comments referencing the claude path; the contract stays
  provider-agnostic). `steering-format.ts` outcome types are shared with the
  deleted claude hook path — verify native still consumes them; keep the
  types, drop the claude reference.
- `server/providers/native/native-provider.ts`: drop any claude-parity
  comments referencing the deleted provider (no runtime dependency).
- `server/host-vocabulary-neutrality.test.ts`: the sole allowlist is
  `server/providers/claude/**` — shrink it to empty (the pin becomes
  "no host file imports the SDK package"), update the header comment.

Decisions to make at implementation (record in the Phase 4 note):
- **`win32-job.ts` job-object API**: `createJobForProcess` / `Win32Job` /
  `Win32JobError` are consumed only by process-monitor (+ its test).
  `captureBirthTime` / `killTreeWin32` / `processIdentity` stay (exec,
  terminal, native hooks/mcp/bash). Recommendation: trim the dead
  job-object API + its `win32-job.test.ts` coverage in this stage.
- **`deleteProviderTranscript` claude fallback** (`session-manager.ts` →
  `history-reader.ts` `deleteTranscriptFile`/`deleteTranscriptFiles`):
  with claude gone the fallback is the only deleter of legacy
  `~/.claude/projects` JSONL. Recommendation: KEEP the fallback (deleting a
  legacy session should still clean its CLI file; the helpers are
  host-side fs, SDK-free) and drop only the claude-provider branch naming.

Verify: typecheck (the deletion surfaces every dangling reference),
`seam-neutrality.test.ts`, `provider-capabilities-pin.test.ts` (update the
roster to native-only), `host-vocabulary-neutrality.test.ts`, native suite.

### Stage 4c — rewrite the claude-coupled tests + E2E fixtures

Unit/integration tests:
- Delete the 12 claude-provider tests + `process-monitor.test.ts` (done in
  4b file deletion).
- `server/session-manager.test.ts`: the ~950-reference rewrite. The SDK
  `query` mock (`mockHandles`/`mockGetSessionInfo`/`mockExecCommand`/
  `vi.mock('@anthropic-ai/claude-agent-sdk')`) is replaced by the native
  scripted-stream seam (`_testStream` / `captureNativeRequests`, already used
  by the native tests). Claude-specific describes (process-exit, close-wait,
  SDK transcript probe, claude spawn) are deleted or ported to native
  equivalents. Provider-agnostic describes (permissions, scheduled sends,
  groups, delete, adopt, setup-required) stay, retargeted to native.
- **Complete SDK-mock list** (each `vi.mock('@anthropic-ai/claude-agent-sdk')`
  must go before or with the package removal — a bare-specifier mock fails
  to resolve once the package leaves node_modules):
  `server/ws.test.ts`, `server/cli/sessions.test.ts`,
  `server/cli/app-plugin.test.ts`, `server/session-manager.terminal.test.ts`,
  `server/routes/mp-marketplace.test.ts`,
  `server/providers/native/hooks/parity.test.ts`. Most mock the SDK only
  because bootstrap transitively imported the claude provider — the mock
  simply deletes. Two are structural:
  - `native/hooks/parity.test.ts` imports `ClaudeProvider` from the deleted
    directory (claude↔native hook parity): delete it or convert the surviving
    assertions into a self-contained native pin.
  - `structured-provider.test.ts` constructs `ClaudeProvider` directly:
    rewrite against `NativeProvider.runStructured` (or delete the
    claude-only cases).
- `server/cli/args.test.ts` (`--claude-binary` case) and
  `server/cli/doctor.test.ts` (claude-binary check aggregation): update with
  their subjects.
- `server/session-manager-mcp` tests, `server/routes/*` tests: retarget any
  claude-default assumptions to native.

E2E fixtures + browser suite (NOT covered by `npm run test`):
- `tests/browser/fixtures/app-panel-state-server.mjs`: registers only a fake
  `'claude'`. Rename the fixture provider to `'native'` (capabilities object
  unchanged — it is a fixture handle, not the real provider) or pass an
  explicit `defaultProvider` override; renaming is preferred so the fixture
  exercises the shipped default path.
- `tests/browser/fixtures/native-suggestion-server.mjs`: drop the dead
  fake-claude registration (the real native provider is already registered).
- Run the affected browser specs (at minimum the app-panel-state and
  native-suggestion suites) under `playwright.app.config.ts`; full browser
  suite before the phase commit.

This is the largest single effort; budget it as its own verified commit.

Verify: full `npm run test` green (the rewritten manager suite + native) +
the browser suites above.

### Stage 4d — drop the SDK package + build/desktop externals

- `package.json`: remove `@anthropic-ai/claude-agent-sdk` dependency; update
  `description` + `keywords` (no SDK). `npm install` to refresh the lockfile
  (the ~300 MB platform optional packages leave the tree).
- `build.mjs`: remove the SDK from both `external` arrays + the comment; the
  `createRequire` banner stays (other deps use require).
- `desktop/build.mjs`: remove SDK external.
- `desktop/electron-builder.yml`: remove the SDK platform-package
  `asarUnpack`/expansion comments + config.
- `desktop/main.ts`: remove the SDK platform-package resolution comment/logic.
- `server/update-checker.ts`: remove `getAgentSdkVersion` + the cache.
- `shared/update-info.ts`: remove the `claudeCli` + `agentSdk` overlay
  fields (the actual field names; there is no `agentSdkVersion`).
- `scripts/vendor-sdk-types.mjs`: the extractor reads the SDK from
  node_modules and cannot run after the removal. Decision: keep the script
  as the provenance tool with a header note ("requires a temporary
  `npm i --no-save @anthropic-ai/claude-agent-sdk@<pin>` to re-extract"),
  or delete it. Recommendation: keep + note; the vendored
  `shared/sdk-shapes/` types are the source of truth going forward.
- `shared/sdk-shapes/agent-sdk.ts` / `api-messages.ts` header comments
  ("stays a dependency of server/providers/claude/** … until its removal"):
  rewrite to the post-removal fact.
- Verify: `npm run build` (client + server bundle), desktop build, typecheck,
  `update-checker` tests, the health/settings UI tests.

### Stage 4e — remove the dead UI surfaces

- Provider picker (`src/components/session-list/NewSessionDialog.tsx`):
  remove the provider selection (native is the only provider); the
  `providerSupports`/`GATED_FEATURES` pre-create roster collapses to native
  capabilities. Keep the plugin-skill picker (native supports it).
- About tab (`src/components/GlobalSettingsModal.tsx`): remove BOTH the
  `claudeCli` row and the `agentSdk` row.
- `src/utils/update-info-merge.ts`: drop the `claudeCli`/`agentSdk` overlay
  merge; update `update-info-merge.test.ts` + `useUpdateInfo.test.tsx`.
- **SetupPage wizard Step 0** (`src/components/SetupPage.tsx`): the
  `GET /health/claude` CLI-detection step retires — Step 0 becomes
  credentials-only (the API-key setup the wizard already drives). Update
  `SetupPage.test.tsx` + `SetupPage.desktop.test.tsx` (their
  `/health/claude` mocks delete). The desktop web-import pre-screen is
  unaffected.
- Sandbox surface (`src/components/SettingsPanel.tsx` sandbox section +
  `sandboxSupported` projection): remove per the Phase 0 verdict (drop the
  surface). `shared/sandbox.ts` `SandboxSetting` persisted field: keep the
  type dormant on `SessionMeta` (harmless legacy) OR remove it through
  persistence/providers-types/routes/session-manager/session-types — decide
  at implementation; removing is cleaner but touches the spawn contract.
  Recommendation: remove the UI + capability projection now; leave the
  dormant persisted field (a wire-format change is a separate decision).
- `src/ws-types.ts` SDK comments: clean.
- Verify: client tests (NewSessionDialog, SettingsPanel, SetupPage,
  update-info), typecheck.

### Stage 4f — docs + decision record

- `CLAUDE.md`: rewrite the provider architecture (native is the only
  provider; the "default claude provider wraps a live SDK Query" framing
  goes); update Commands (drop `--claude-binary`), the build section (no SDK
  external), the first-party/sdk-tools naming note, the SDK-dependency
  sentences, the `/health/claude` + About-overlay mentions. Keep the native
  vocabulary/adapter architecture (still accurate).
- `README.md` / `README.zh-CN.md`: update the "powered by SDK" framing +
  install size note.
- `CONFIG.md`: drop `--claude-binary`-adjacent fields if any; the auth section
  reflects API-key-only.
- Move the removal plan note `proposed/` → `implemented/` (rewrite Proposal →
  Decision, fold Acceptance/Risks → Consequences, present tense), cross-link
  the Phase 1–3c records. Write a Phase 4 implemented record (the deletion
  decisions: adopt gate re-keyed to the disk fact + stale-meta remap +
  tokenless empty-history consequence, process-monitor removal, win32-job
  trim, deleteTranscript fallback kept, CLI-health/About/SetupPage surface
  drop, sandbox surface drop, package removal, vendor-script disposition).
- Verify: `npm run verify:agent-notes`.

## Verification strategy

- Typecheck after EVERY stage (the deletion is compile-driven; dangling
  references surface immediately).
- `seam-neutrality.test.ts` + `provider-capabilities-pin.test.ts` +
  `host-vocabulary-neutrality.test.ts` green throughout (the manager stays
  provider-agnostic; the roster/allowlist update).
- Full `npm run test` green before each commit; `npm run build` + desktop
  build green at 4d; the affected browser E2E suites green at 4c and the
  full browser suite before the phase commit.
- `code-review` on the full phase diff before commit; fix confirmed findings;
  re-review non-trivial fixes.
- Push to main per the standing authorization; verify the staged set contains
  ONLY phase files (the shared tree carries other sessions' work — the
  swept-file lesson).

## Risks

- **Remap/adopt ordering (4a)** is the correctness-critical step: remapping
  stored metas BEFORE re-keying the adopt gate strands every legacy CLI
  transcript (adopt short-circuits, the native probe finds no log, resume
  marks the session terminated). Mitigation: the stage order is gate-first,
  pinned by an adopt test that converts a REMAPPED meta and a manager
  resume test over a legacy CLI transcript.
- **process-monitor surgery (4b)** is the highest mechanical risk: a missed
  reference breaks the build or leaves dead lifecycle code. Mitigation:
  compile-driven removal, the grep appendix, the seam-neutrality pin, full
  suite.
- **session-manager.test.ts rewrite (4c)** is the largest effort; a ported
  test that silently weakens coverage is the danger. Mitigation: keep the
  provider-agnostic assertions intact, port claude-specific ones to native
  equivalents deliberately, review the diff.
- **E2E fixtures (4c)**: the fake-claude-only fixture breaks on the default
  flip; `npm run test` does not catch it. Mitigation: the fixture rename is
  part of the stage and the browser suites run before the commit.
- **Shared tree**: other sessions commit concurrently; stage only phase
  files, fetch before push, fast-forward or rebase carefully (temp worktree
  for any merge per the memory convention).
- **Sandbox dormant field**: leaving `SandboxSetting` on the meta is a
  knowing half-measure; documented, not silent.

## Execution status (live)

- **4a–4c SHIPPED** — commit `d836a538`, pushed to main (67 files, +912/−8901).
  Full suite green except the attributed git-environment baseline. Code-review
  (medium) findings disposition:
  - **#2 torn-successor recovery (FIXED)**: the adopt policy gate now checks
    successor COMPLETENESS (loadNativeSessionLog totalBytes===completeBytes),
    not bare existence — a torn successor falls through to re-conversion from
    the intact CLI source. native-adopt.test 32 green.
  - **#1 remap strands dormant reads (ACCEPTED)**: the documented consequence
    of the Phase 0 lazy-adopt-on-resume verdict — a remapped legacy session's
    dormant history/tasklist/outline/search render empty until first resume/
    fork converts the transcript (tokenless waits for setup). CLI JSONL stays
    byte-identical. Record broadly in the 4f decision record.
  - **#3 dead claude special-cases (DEFER to 4e)**: shared/skills.ts:62
    (providerDiscoversScope), server/subagent-transcript-source.ts:26,
    src/utils/provider-display.ts:26, NewSessionDialog picker — intertwined
    with the fake-'claude' test double naming + the provider-picker removal;
    clean in 4e when the picker + double retire.
- **4d SHIPPED** — commit `1cbf4824`, pushed. SDK package + platform optionals
  removed from lockfile; build.mjs/desktop externals + electron-builder
  @anthropic-ai globs dropped; vendor-script note + sdk-shapes headers updated;
  vestigial vi.mock(SDK) retired in cli/sessions, cli/app-plugin,
  routes/mp-marketplace; manager SDK type import → vendored barrel. build /
  build:desktop / typecheck / full suite green (baseline only). code-review low:
  no findings.
- **4e KEY CONSTRAINT (finding #3)**: the dead `provider === 'claude'` branches
  (subagent-transcript-source.ts:26 hub claude source wired from cli.ts:277
  SubagentTranscriptHub; shared/skills.ts:62 providerDiscoversScope;
  src/utils/provider-display.ts; shared/provider-capabilities.ts claude entry)
  are kept ALIVE in tests by the fake provider double named 'claude'
  (server/__test-utils__/fake-claude-provider.ts). Removing the claude branches
  breaks every manager/cascade test that drives the fake (hub returns null →
  501; skills scope changes; etc.). The clean fix is to RENAME the fake double
  to a neutral name (e.g. 'test') and retarget the ~31 'claude' string
  assertions + the defaultProvider:'claude' pins, THEN remove the dead claude
  branches + the cli.ts SubagentTranscriptHub claude source. This is a
  coordinated refactor — do it as one verified unit, not piecemeal. The
  NewSessionDialog picker / SettingsPanel sandbox / SetupPage Step 0 UI removals
  are independent of the double and can proceed first.
- **4e SHIPPED (3 commits, each reviewed + pushed)**:
  - `2fe5ce25` — core UI surfaces: NewSessionDialog provider picker removed
    (create omits `provider`; `NewSessionForm.provider` STAYS for New-like-this/
    Restart which carry the source provider); `shared/provider-capabilities.ts`
    + its behavioral test + the server agreement pin DELETED (the picker was the
    only production consumer); SettingsPanel sandbox section + commit drafts +
    `sandboxSupported` projection (SessionInfo + manager) removed — the server
    sandbox vertical kept dormant; SetupPage Step 0 retired (`/health/claude` was
    deleted in 4b; wizard starts at Auth Token, web 7 / desktop 6 steps) +
    orphaned `.setup-health-row-ok`/`.setup-code-block` CSS removed;
    provider-display native-only; RequiresCliNotice text → "not supported by the
    native provider"; owning gating-projection/default-flip notes cross-linked
    (Related) to the proposed removal note. code-review (medium ×2) findings
    fixed; sandbox-vertical half-measure documented.
  - `197e92cb` — sweep gaps (re-review findings): persistence drops a legacy
    claude meta's sandbox intent on the native remap (else resume/fork 501s —
    native `createSession` rejects sandbox-enabled; coerceSandbox round-trip
    re-pinned through a pass-through provider); StructuredPanel provider
    preselect + budget field + dead `error_max_budget_usd` case removed (native
    has no USD cost model; the 'claude' fetch-failure fallback re-enabled the
    budget field native 501s on); NewSessionDialog "Max budget (USD)" field
    removed (native regular sessions validate but never enforce `maxBudgetUsd`;
    the API field stays); PluginContributionSlot Host API fallback → 'native';
    SetupWebImport comment no longer cites deleted probeClaudeHealth.
  - `cf8d7e05` — `shared/skills.ts` `providerDiscoversScope` DELETED (always true
    for any valid `SkillScope` = writable|plugin on native) + its 2 dead
    SettingsPanel filters (loaded-rows resolver + policy allowlist) + the
    `LoadedSkillsRows` provider prop; claude-restriction tests → native-behavior
    pins (shared-root skills offered + win same-name resolution by precedence).
- **4e COMPLETED (2 more commits)**:
  - `68ba2f03` — dead crash-recovery ladder removed end to end (server ladder +
    WeakMap + options + `Session.lastCrash`/`recovering` + pump branches +
    setCwd/send 409 guards + health skip + `SessionInfo.recovering`; client
    session-status / SessionErrorCard folds; `releaseWriterQueuedLeases` and
    native `destroy()`'s inert `'crash-recovery'` reason). The user-facing
    "Fork from last completed turn" recovery fork is a SEPARATE live feature and
    was left untouched.
  - `710e2244` — subagent-transcript router collapsed to native.
    `subagent-transcript-hub.ts` keeps only the host wire vocabulary (the
    neutrality pin bans core imports of that path); `createSubagentTranscriptHub`
    is a resolve-then-delegate factory preserving the subscribe-time 404/501
    (unit-tested); the deleted hub's two metrics series are re-emitted from the
    native source.
- **4f SHIPPED** — `88623f0d`. CLAUDE.md / README(.zh-CN) / CONFIG.md rewritten
  for native-only; the removal note moved proposed→implemented and a Phase 4
  deletion record added (`2026-12-01-phase4-claude-provider-deletion.md`); all
  inbound links repointed; verify:agent-notes green (136).
- **PHASE 4 COMPLETE** — 8 commits: d836a538 (4a–4c), 1cbf4824 (4d), 2fe5ce25 /
  197e92cb / cf8d7e05 / 68ba2f03 / 710e2244 (4e), 88623f0d (4f). The Phase 4
  deletion note counts the seven deletion commits (4a–4e); 4f is the docs pass.
  Remaining follow-ups, all recorded in the Phase 4 note's Consequences:
  (i) the fake provider test double is still NAMED `claude` and is the last
    consumer of the CLI-disk readers (`readSubagentTranscript` /
    `parseSubagentLines`) — retiring both is one coordinated test-side refactor;
  (ii) `RequiresCliNotice` component/CSS-class/token rename (text already fixed);
  (iii) SettingsPanel "CLI-discovered" MCP group wording (verify the native MCP
    `source` producer first);
  (iv) the sandbox server vertical (wire-format decision);
  (v) the keyword model-capability classifier → declared per-route capabilities.
- **Shared-tree note**: `src/components/Chat.tsx` (the recovering-409 retry-loop
  removal) and one CLAUDE.md bullet are MIXED files — another session's in-flight
  quote work shares them. The Chat.tsx hunk stays in the working tree and rides
  that session's commit; CLAUDE.md was staged mine-only by temporarily swapping
  the other session's line for HEAD's, staging, then restoring it.
- **4b production DONE** (uncommitted): deleted server/providers/claude/ (16
  files), claude-binary.ts(+test), process-monitor.ts(+test),
  routes/health-routes.ts (whole file = CLI probe). Removed every reference:
  default-providers (native only), bootstrap/cli/args/doctor/session-types
  (claudeBinary threading), routes/index+update-routes (claudeCli/agentSdk
  overlays + buildUpdateRouter param), update-checker getAgentSdkVersion,
  shared/update-info claudeCli/agentSdk fields. session-manager surgery:
  handleProcessExit/settleBackgroundWatchersOnProcessExit/unloadSpawnFailed
  deleted; closingHandles/resumeAfterProcessExit/RESUME_CLOSE_WAIT_MS removed;
  permanent-delete process-wait block removed; destroyProviderHandle simplified
  to `handle.destroy(reason)` (id param dropped, 6 call sites updated);
  shutdown close-wait removed; `exiting` field removed from
  session-types/session-health/session-pump/manager; `processRealExit` removed
  from types/core-contract/adapter; subagent-watcher settleAllOnProcessExit
  deleted; win32-job job-object API trimmed (processIdentity/captureBirthTime/
  killTreeWin32 stay). `settleTasksOnProcessExit` STAYS (pump tail).
  `'spawn_failed'` union/frame-bridge guard/setCwd heal STAY (legacy metas).
  deleteProviderTranscript JSONL fallback STAYS (legacy cleanup).
- **4c test files DONE**: structured-provider.test.ts DELETED (native coverage
  in e2e-structured.test.ts); parity.test.ts claude side removed (native+RS
  stays); e2e-subagent-transcript.test.ts claude fixture/test removed;
  provider-capabilities-pin (native only); subagent-watcher.test process-exit
  tests removed; win32-job.test job tests removed; update-routes.test param
  fixed.
- **4c REMAINING (the long pole)**: session-manager.test.ts (~18k lines, 755
  mockHandles uses, 31 'claude' strings / 17 provider-name assertions) +
  cascade suites ws.test / session-manager.terminal.test /
  session-manager-tasklist.test / transcript-incident.test + cli/args.test +
  cli/doctor.test + default-providers.test + host-vocabulary-neutrality.test.
  **Fake-provider design DECIDED**: replace `vi.mock(SDK)` with a test-local
  fake provider named 'claude' (a TEST DOUBLE — the name is a historical label,
  the real provider is gone; documented loudly). Recover the deleted
  `claude-session.ts` handle shape via `git show HEAD:server/providers/claude/
  claude-session.ts` (304 lines) as the basis; the fake provider's host reads
  (hasTranscript/getSessionInfo/listResumable/renameSession/readHistory*/
  subagentTranscripts) delegate to the SAME host-side history-reader functions
  the claude provider used (SDK-free), backed by the existing hoisted
  mockGetSessionInfo/mockListSessions/mockListSubagents/mockRenameSession.
  capabilities = claude-equivalent (shared/provider-capabilities map: all six
  gated features true). Inject via `vi.mock('./providers/default-providers.js')`
  returning fake('claude') + REAL NativeProvider, so the native-specific
  describes (captureNativeRequests / smNativeDefault) keep real native. The
  mock query factory (pacing/emit/finish) stays almost verbatim as the fake
  handle's stream source; assertions stay (provider name 'claude' = the double).
- **Then 4d** (package.json SDK dep + build.mjs/desktop externals + vendor
  script note + sdk-shapes comments), **4e** (NewSessionDialog picker +
  SettingsPanel sandbox + GlobalSettingsModal About rows + update-info-merge +
  SetupPage Step 0 + shared/provider-capabilities claude entry), **4f** (docs +
  note move + Phase 4 record).
- **CURRENT EDGE (4c in progress)**: fake helper BUILT at
  `server/__test-utils__/fake-claude-provider.ts`. Manager suite re-wired from
  HEAD (the first strip scripts were NOT indent-aware and ate nested-describe
  closing braces + collateral tests → file restored via `git checkout HEAD --`
  and re-applied with `.phase4-ref/strip-correct.py`, which matches each block's
  OWN indent for its close). Applied: wire.py (SDK mock → default-providers
  fake+native), pin-managers.py (content-aware: skips live/reloaded/registry
  constructions), beforeEach resetFakeSdkMocks, effective-default runStructured/
  adoption rewritten native-only, adopt helper uses a native-default manager.
  Deleted (indent-aware): 7 claude-derivation tests (env tiers / highlights /
  perTaskStopAffordance / single-model), ~15 process-exit/close-wait tests, the
  whole `crash recovery` describe. Server typecheck GREEN.
- **DEAD CRASH LADDER (corrects the earlier "keep ladder" note)**: the
  crash-recovery ladder's trigger `session.lastCrash` was set ONLY by the
  deleted `handleProcessExit`; `session-pump.ts:2117` (`if (session.lastCrash
  && deps.crashRecovery && deps.attemptCrashRecovery)`) is now unreachable.
  `attemptCrashRecovery` / `crashRecoveryStep1` / `crashRecoveryGiveUp` /
  `lastCrash` field / `recovering` flag / `maxCrashRecovery` option are DEAD
  code → remove in a follow-up surgery (session-manager + session-pump +
  session-types + pump deps). The ~25 crash-recovery tests deleted with it.
  Native crash handling rides the pump-error → cleanupPump termination path.
- **Manager suite progress: 177 → 33 → 4 failures** (runs tmp-sm-test{3,4,5}.log).
  Fixes applied: fake merges `providerExtras.sdkOptions` into options (unlocked
  guidance/toolProfile/settings/additionalDirectories ~21); fake deletes
  app-level fields (enabledPlugins/memory/providerExtras) + re-applies memory
  via applyFlagSettings + maps interrupt receipt cancelled→cancelledQueued;
  effective-default 3-test rewrite + describe rename; setProfile restart env
  assertions retargeted to options.profile.id; deleted claude-derivation tests
  (env tiers/highlights/perTaskStopAffordance/single-model), process-exit/
  close-wait tests, crash-recovery describe, 'undefined provider exit payload',
  'setCwd clean-exit window', 'leaves hydrated Claude task records'.
- **REMAP-RESTART fix technique** (the last 4: seq-store crash-corrupt + torn,
  auto-compact C2 + crash-after-compact): these plant CLI JSONL + reload store
  (coerceMeta remaps claude→native) → real native reads empty native log. Fix:
  after `store2.load()`, re-pin the meta to the double:
  `store2.upsert({ ...store2.get(info.id)!, provider: 'claude' })` before
  constructing sm2 — the test chooses the fake as its provider-log source; the
  manager reconcile machinery is provider-agnostic. Applied to seq-store sm2
  sites + the 4 auto-compact-pressure sm2 sites (3090/3122/3170/3230). Run 6
  (tmp-sm-test6.log) verifies.
- **Then**: cascade suites ws/terminal/tasklist/transcript-incident runtime
  verify (wired, typecheck green); dead crash-ladder removal surgery
  (attemptCrashRecovery/crashRecoveryStep1/crashRecoveryGiveUp/lastCrash/
  recovering/maxCrashRecovery — trigger handleProcessExit deleted); 4d/4e/4f;
  full suite + code-review + commit (4a–4c) + push.
- **SCRIPTS in `.phase4-ref/`** (delete before commit): wire.py, pin-managers.py,
  strip-correct.py (indent-aware), wire-terminal.py, brace-check.cjs (UNRELIABLE
  on template literals — use tsc TS1005 instead), claude-provider/session.ts
  references. Run vitest under PowerShell. Gate: failures ⊆ attributed baseline.
- **Commit granularity**: 4a+4b+4c ONE commit (remap breaks claude-restart
  tests beyond override pins); then 4d, 4e, 4f separate. Gate: typecheck green
  + full suite failures ⊆ attributed baseline (git-env worktree family +
  e2e-mcp/remaining-events/shared-registry pre-existing; load-flaky
  posttooluse/pretooluse/task-manager/task-output-store/terminal.test).
- **Environment**: vitest under PowerShell only. git 2.53 + system
  core.autocrlf=true break the worktree family at HEAD (proven via
  pathspec-stash) — not Phase 4's to fix.

## Appendix — process-monitor reference list (session-manager.ts)

`import` (17); `closingHandles` (1040, 2198, 11338–11344, 11480–11495);
`resumeAfterProcessExit` (1050, 2209, 11186–11200, 11350, 11495);
`onProcessExit` (1347); `reapRetiredJobs` (1362); `handleProcessExit` (1468,
1721 comment); `ProcessExitInfo` (2200, 11344, 11490); `exitSafetyTimeout`
(11490); close-wait comment (12012). `bootstrap.ts` constructs the
`ProcessMonitor` and wires `onProcessExit`. Every site is claude-subprocess
specific; native `destroy()` is the sole remaining close path.