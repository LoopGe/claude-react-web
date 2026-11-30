# Agent Note: Native-only provider — removing the Claude CLI/SDK dependency

Status: proposed

## Problem

The host ships two providers, and the plan is to keep only `native`. The
`claude` provider's SDK/CLI dependency costs more than the second engine:

- **Distribution weight.** `@anthropic-ai/claude-agent-sdk` is a pinned runtime
  dependency (`package.json`, `0.3.311`); its platform optional packages carry
  the Bun-compiled CLI binary (~300 MB on win32-x64, measured in the
  [MCPB feasibility research](../../../../docs/research/2026-11-30-mcpb-plugin-bundle-feasibility.md)).
  Every `npx claude-react-web` install pays for a subprocess engine native
  sessions never use.
- **A second lifecycle surface.** `server/claude-binary.ts` (binary resolution),
  `server/process-monitor.ts` (subprocess spawn/exit monitoring), the stuck-GC
  force-unload escalation, and the CLI's own disk transcript format all exist
  only to keep a child process alive and readable.
- **Dual parity maintenance.** Every agent capability lands twice or with an
  asterisk. The parity program is largely done — the two `ProviderCapabilities`
  literals (`server/providers/native/native-provider.ts:180`,
  `server/providers/claude/claude-provider.ts:355`) agree on everything except
  `supportsAccountInfo`, `supportsSandbox`, `tasksSurviveRestart` and the
  claude-mechanism flags (`cliSidePlanSteering`, `ownsCliTranscriptJsonl`,
  `hostDrivenAutoCompact`, …) — but each future feature still owes two
  implementations until the claude provider is gone.
- **The auth split is already the product's front door.** The
  [auth-aware native default flip](../../implemented/feature/2026-11-27-native-default-flip.md)
  makes `effectiveDefaultProvider()` return `native` when `config.authToken` is
  set and `claude` otherwise. Tokenless users today are precisely the users
  riding the CLI's own stored sign-in; removing the claude provider without an
  authentication answer strands them.
- **Discovery-root tension.** The
  [shared skills roots](../../implemented/feature/2026-11-30-agents-skills-shared-root.md)
  work is native-only by construction because the CLI's discovery does not scan
  `.agents/skills`. One provider removes the divergence instead of documenting it.

The remaining work is NOT the agent engine. It is five layers: product
decisions on the real capability gaps, the first-party tool servers' runtime
SDK imports, the host's SDK-shaped vocabulary, legacy claude-session data, and
the mechanical deletion/packaging pass.

## Proposal

Ship in phases; Phase 0's gates are all decided (2026-11-30), so the
remaining phases have a fixed scope.

### Phase 0 — product decisions (ALL DECIDED 2026-11-30, user verdict)

**Authentication is API-key only.** Native's `authToken`/`baseUrl` is the
sole credential kind; no Anthropic OAuth is built. `supportsAccountInfo:
false` is permanent, and the account panel's locked note is the honest
surface. The DSH/pi-ai subscription flow below was researched and is recorded
as the rejected alternative — the research stands so a future revisit does
not redo it.

The five remaining gates were decided together, each adopting the DSH
reference recommendation (evidence in the reference subsection below):

| Decision | Verdict |
| --- | --- |
| Sandbox | **Drop the surface.** The permission broker is the honest execution gate; a DSH-style bounded file-effects confinement is a separate future feature, not a removal debt |
| Background tasks across restart | **Accept `tasksSurviveRestart: false` as a permanent documented difference.** Durable task records + an honest terminal notice on restart (the DSH jobs precedent); durable schedules are a separate future feature |
| MCPB binary bundles | **Keep the honest refusal permanently.** The feasibility note's extraction design stands only on real demand |
| Settings-file hooks | **Opt-in in-place compatibility bridge**: an explicit user-configured path into `.claude/settings.json`/`hooks.json`, read at spawn, supported-event whitelist, command handlers only, limitations surfaced in the HooksPanel (the DSH `hooks-claude-code` pattern). A Phase 3 work item |
| Legacy claude sessions + tokenless cutover | **Lazy adopt-on-resume** + credential-independent reads with a setup-required state (Phase 3) |

The per-note "Left out / Deferred" sections of the parity records
([plugin parity](../../implemented/feature/2026-11-27-native-plugin-parity.md),
slash surface, hook engine, task-panel parity) are the long-tail checklist;
freeze them into one list and walk it before deletion. Output-styles/themes
plugin contributions have no native subsystem and need a keep/drop verdict.

**DSH reference for the decided gates** (researched 2026-11-30, same pin
`841f76d3c5`; static source reading, load-bearing claims spot-checked).
All five recommendations below were adopted by user verdict (2026-11-30);
the reference is the decided rationale, kept so a revisit starts from
evidence rather than fresh research.

- **Sandbox — DSH ships a bounded, fail-closed design.** The vocabulary is
  FILE EFFECTS only (`read-only` / `workspace-write` / `danger-full-access`;
  network and process visibility explicitly out of scope,
  `packages/sandbox/sandbox/src/index.ts:35-38`). Per-platform runners:
  Linux bwrap→Landlock chosen by functional probe, macOS `sandbox-exec` SBPL,
  Windows `CreateRestrictedToken` + Low integrity (self-declared `partial`
  enforcement). No usable runner → `SANDBOX_UNAVAILABLE` fail-closed, never
  unconfined passthrough (`sandbox/src/index.ts:141-161`). The model escapes
  only through a user-approved escalation BEFORE execution
  (`sandbox/src/escalation.ts`). The in-process fs fence for file tools is
  explicitly "containment, not a security boundary"
  (`packages/fs/fs-sandbox/src/index.ts:10-18`). Recommendation: drop the
  surface from the removal milestone — the permission broker already gates
  execution honestly; a DSH-style confinement is a separate future feature
  with a proven bounded design, not a parity debt the removal must pay.
- **Background tasks across restart — DSH splits durability by kind,
  deliberately.** Schedules are fully durable (boot drive, one-shot fires
  late, recurring skips to the latest due occurrence, at-least-once,
  recovery-tested: `packages/schedule/schedule/tests/recovery.spec.ts`,
  `target-restart.spec.ts`). Jobs (background shells, monitors) are
  process-local and silently lost on restart — an accepted, documented gap
  (`.agents/notes/archived/feature/2026-08-08-web-background-job-display.md:133`);
  the transcript keeps the cards. Subagent sessions/catalogs are durable with
  on-demand cold resume, but in-flight runs are not auto-resumed — resume
  closes orphaned turns with synthetic `interrupted` closers and model-facing
  retry guidance (`packages/core/agent-loop/src/index.ts:804-812`). Shutdown
  kills every child tree; nothing detaches to survive. Recommendation: accept
  `tasksSurviveRestart: false` as a permanent documented difference (the DSH
  jobs precedent), keeping durable task records + an honest terminal notice
  on restart — CRW's `TaskResultStore` and the resume-time "didn't finish"
  notice already cover the record half. Durable schedules (CRW's are
  in-memory too) are a separate future feature with DSH's late-fire/skip
  semantics as the reference.
- **MCPB — DSH has no binary-bundle MCP format at all.** Servers arrive as
  plain commands or plugin bundles (npm/git/tarball/local dir); the trust
  gates are env sanitization (drops `KEY|PASSWORD|SECRET|TOKEN` and `DSH_*`
  names before stdio spawn, `packages/subprocess/subprocess/src/index.ts:54-77`),
  build scripts blocked pending explicit approval, and per-call user approval
  for plugin actions (`packages/boot/plugin-manager/src/tools.ts:96-111`).
  No `user_config` collection — `${credential:REF}` templates resolve from
  the credentials seam instead. Recommendation: keep the honest refusal
  permanently; the ecosystem distributes MCP servers as commands/packages,
  and CRW's git-clone marketplace already covers that path. The feasibility
  note's extraction design stands only on real demand.
- **Settings-file hooks — DSH ships an opt-in in-place compatibility bridge,
  not adoption.** There is no native settings-file hook concept (hooks are
  Cordis code plugins), but `packages/experimental/hooks-claude-code` runs
  existing Claude Code hook configs: an EXPLICIT required `configPath`, read
  once at process load (`src/index.ts:82,113`), no `~/.claude/settings.json`
  discovery, no user/project merge, no live reload; a 7-event whitelist,
  `type:'command'` handlers only, one invalid matcher regex rejects the whole
  config, unreadable file → warn and start without hooks. Recommendation: the
  same opt-in bridge — a native hook source fed by an explicit user-configured
  path into `.claude/settings.json`/`hooks.json`, read at spawn,
  supported-event whitelist, command handlers only, limitations surfaced in
  the HooksPanel. Existing users' hooks keep working without adopting the
  CLI's layered config surface, and no migration tool is needed.
- **Legacy sessions + tokenless cutover — DSH's read/write split and
  credential-independent reads.** Session formats are versioned with adjacent
  migration packages; READ open migrates in memory and never writes, WRITE
  open publishes a successor (temp → worker verification → source-revision
  recheck → non-overwrite publish) leaving the source byte-identical; unknown
  events THROW rather than drop
  (`packages/session/session-persistence-jsonl/src/index.ts:153-161,519-538`;
  `session-format-v3-to-v4/src/migration.ts:97-100`). Foreign import has
  precedent (DeepSeek chat-export ZIP → native sessions). Onboarding: a
  dismissible auto-open setup modal; requests without a credential fail
  loudly naming the settings page; HISTORY READS ARE CREDENTIAL-INDEPENDENT
  (`packages/api/session-controller/src/history/controller.ts:69-91`).
  Recommendation: lazy adopt-on-resume (Phase 3) plus the DSH onboarding
  shape — reads work, a resume/send without `authToken` surfaces a
  setup-required state pointing at the wizard, never a dead-session wall.

### Phase 1 — de-SDK the first-party tool servers (SHIPPED 2026-11-30)

Shipped as [local in-process MCP hosting](../../implemented/architecture/2026-11-30-sdk-tools-inprocess-hosting.md);
the account below is the original plan, kept for the phase sequence.

The ONLY runtime SDK imports outside the claude provider are in
`server/sdk-tools/` (`tool()` in seven files, `createSdkMcpServer()` in
`registry.ts:8` and `app-tools.ts:16`); every other host import is `import
type` (verified by grep across `server/`). Native's MCP layer already consumes
a STRUCTURAL in-process server interface —
`NativeMcpServerInstance { connect(transport), close() }`
(`server/providers/native/mcp/connections.ts:85`) — over
`@modelcontextprotocol/sdk`, which is a direct dependency. Replace
`createSdkMcpServer` with the MCP SDK's `McpServer` and `tool()` with a small
zod→JSON-schema definition helper; the registry's FQN/permission/readOnly
machinery is SDK-free and stays. After this phase the SDK package has no
runtime consumer outside `server/providers/claude/`.

### Phase 2 — host vocabulary: internalize the SDK types (route a, SHIPPED 2026-11-30)

Shipped as [host vocabulary internalization](../../implemented/architecture/2026-11-30-host-vocabulary-internalization.md);
the account below is the original plan, kept for the phase sequence.

The [provider seam neutralization](../../implemented/architecture/2026-11-18-provider-seam-neutralization.md)
deliberately chose option C: the host stays SDK-shaped (`AgentMessage =
SDKMessage`, ~12 consumer modules — session-manager, pump, history-reader,
permission-broker, the sidecar stores, ws-protocol). With only native left,
the host adapter's neutral→SDK translation is a pure tax, but removing it is
two separable steps:

1. **This proposal (route a): vendor the consumed type surface** into
   `shared/` (the `SDKMessage`/`SDKUserMessage` union, `Options`,
   `PermissionResult`/`PermissionUpdate`/`PermissionMode`/`CanUseTool`,
   `EffortLevel`, the MCP server-config shapes, `SpawnOptions`/`SpawnedProcess`
   if process-monitor survives in any form). Wire and disk shapes do not
   change; the client (which never imported the SDK) does not change; the
   package drops out of `package.json`. The shapes stop being "the SDK's
   types" and become the app's own wire format, owned and versioned here.
2. **Deferred (route b): full option A** — the host consumes the neutral
   vocabulary directly and `native-host-frame-adapter.ts` disappears, including
   history-reader's `projectNativeEventToSdkLine` projection and the client's
   `SdkMessage` rendering. Larger blast radius; a separate simplification
   project, not bundled with the removal.

### Phase 3 — legacy compatibility (sessions, hooks, tokenless cutover)

Three work items, all decided in Phase 0:

**Lazy adopt-on-resume (SHIPPED 2026-11-30 — [record](../../implemented/feature/2026-11-30-native-adopt-on-resume.md); the DSH read/write-split precedent).** Unconverted
claude sessions stay browsable/searchable through the existing history-reader
projection (read-only, source untouched); the first resume/fork publishes a
native v3 successor log non-overwriting (the CLI JSONL stays byte-identical),
lossless-by-refusal on unknown lines; thereafter the session is native. The
CLI projector stays alive for unconverted sessions only — a bounded,
shrinking reader, not a permanent dual format. The successor publisher
follows the DSH write-open discipline: temp → verify → source-revision
recheck → non-overwrite publish; an unknown CLI line refuses the conversion
loudly rather than dropping content. The v1/v2→v3 migration machinery in
`native/session-log/` is the structural pattern, but the CLI line format is a
different source shape — this is a new projector, not a reuse.

**Settings-file hooks bridge (SHIPPED 2026-11-30 — [record](../../implemented/feature/2026-11-30-settings-file-hooks-bridge.md)).**
A new native hook source (beside the existing
flag/plugin/agent sources) fed by an EXPLICIT user-configured path into
`.claude/settings.json`/`hooks.json` (the config surface lands with
implementation), read at spawn: no auto-discovery of `~/.claude/settings.json`,
no user/project merge, no live reload. A supported-event whitelist maps onto
the native hook engine's layer-1 events; `type:'command'` handlers only; one
invalid matcher refuses the whole file loudly; an unreadable file warns and
starts without hooks. The HooksPanel surfaces the limitations — the DSH
`hooks-claude-code` contract, so existing users' hooks keep working without
adopting the CLI's layered config surface.

**Tokenless cutover (SHIPPED 2026-11-30 — [record](../../implemented/feature/2026-11-30-tokenless-setup-required.md)).** History reads stay credential-independent (they
already are). A resume/send without `authToken` surfaces a setup-required
state pointing at the wizard (dismissible, the DSH onboarding shape) — never
a dead-session wall. The persistence load-coercion (missing provider →
`claude`, per the default-flip note) is updated so a stale meta resolves to
the adopt-on-resume path, never a missing provider.

The [native resumable discovery](../../implemented/feature/2026-11-25-native-resumable-discovery.md)
already verified a native-only host (claude unregistered) has a working
picker — the deletion does not break native resume/fork.

### Capability classification without the Claude family (decided direction 2026-11-30)

`shared/model-capability.ts` classifies effort / fast-mode / thinking support
by Claude-family KEYWORDS in the model id (`opus` / `sonnet`). That is a
claude-provider artifact: it exists because the SDK's `supportedModels()`
report is untrustworthy on gateways, and the Claude family was the only
thinking-capable family the host served. With the claude provider removed it
must go — a `tongyi/qwen4-max` route that DOES reason is classified
`thinkingSupported: false`, the thinking chip is hidden, and the request-side
gate (`anthropic-stream.ts`) strips the thinking field even if configured.

**User verdict (2026-11-30): drop the keyword-classification pattern; adopt
the DSH declared-capability model.** DSH never guesses from the id
(`deepseek-harness` `packages/llm/llm-pi-ai/src/catalog.ts` +
`llm-deepseek/src/model-info.ts`): capability is DECLARED per exact model
route — a profile's `models` entry / `modelOverrides` dict carries
`reasoningEfforts` (absent = inherit the installed catalog entry; `false` =
explicitly non-reasoning; a dict = the offered levels and their wire
spellings), plus a `compat` profile for wire-format facts
(`thinkingFormat`, `supportsThinkingTokenBudget`, `forceAdaptiveThinking`,
...). Resolution is override → catalog → route default,
the same shape as our `NativeModelContextResolver`
(`modelContextWindows` override → endpoint discovery →
config fallback). Nothing interrogates a gateway for what it accepts; a
wrong declaration is refused by the provider mid-turn, loudly.

Target shape for this host (a Phase 3/4 work item, design open):

- Per-profile declared model capabilities beside `modelContextWindows`
  (exact request model id keyed, no cross-profile inheritance): thinking
  support + budget/adaptive form, effort levels, fast mode. The three
  keyword functions become resolvers over declared facts; the id-keyword
  tables delete with the claude provider.
- The request-side gates read the SAME resolved facts as the UI chips
  (today they re-classify independently — one decision point, not two).
- Un-declared route default is the open question: fail-soft hide (today's
  posture, but it hides real reasoning models) vs DSH's
  catalog-inherit-then-default. A thinking-capable default with an explicit
  `false` opt-out matches the user's direction; the exact default and the
  config surface are decided at implementation.

### Phase 4 — deletion and packaging

- Delete `server/providers/claude/*`, `server/claude-binary.ts`,
  `server/process-monitor.ts`, the `--claude-binary` flag, the claude
  registration in `server/providers/default-providers.ts:35`, the provider
  picker UI, and the sandbox surface (the `supportsSandbox` capability row
  and its Settings control — dropped by verdict). The manager is
  provider-agnostic by pin (`seam-neutrality.test.ts`: zero provider-name
  comparisons), so the switch point is the registry, not the manager.
- `effectiveDefaultProvider()` collapses to `native`; the auth-aware branch
  and its tests retire (supersedes the default-flip mechanism, not its
  zero-migration decision for surviving sessions).
- `server/update-checker.ts`'s `getAgentSdkVersion` and the health panel's
  SDK/CLI version rows.
- `build.mjs`'s SDK `external` + the `createRequire` banner rationale;
  `desktop/electron-builder.yml` / `desktop/build.mjs` SDK packaging;
  `package.json` dependency, keywords, description.
- The claude-provider test suites and SDK-typed fixtures across host tests
  (route a keeps them compiling against vendored types; deletion removes the
  provider-specific ones).
- CLAUDE.md / README / CONFIG.md rewrite: the provider layer becomes native's
  architecture, not a two-provider comparison.

### Subscription authentication without the CLI — the DSH reference (researched; building it rejected)

Researched 2026-11-30 against the DSH checkout `D:\codes\deepseek-harness`,
HEAD **`841f76d3c51966375ebed9b25512ebce4ac02079`** (2026-11-28, master,
0.2.3-alpha.3), plus its installed dependency `@earendil-works/pi-ai@1.3.0`.
Static source reading only; DSH tests/build were not run. DSH paths below are
relative to that checkout; pi-ai paths relative to the installed package.

**DSH facts (code-verified):**

1. **Two provider-neutral seams.** `ctx.credentials`
   (`packages/credentials/credentials`) stores scoped records — kinds
   `api-key` and `grant` (an OAuth payload kept as OPAQUE JSON, refresh fields
   included, because the library that owns the token format keeps owning it) —
   plus env-style refs. `ctx.authorization`
   (`packages/credentials/authorization`) owns sign-in flows:
   `registerFlow({ key, label, methods, run })` where a session exposes a
   neutral `notify`/`prompt` vocabulary. The pi-ai adapter
   (`packages/llm/llm-pi-ai/src/auth.ts:74-100`) translates records ↔ pi-ai
   credentials and nothing above it names pi-ai.
2. **Storage.** `credentials-local`
   (`packages/credentials/credentials-local/src/index.ts`) writes
   `$DSH_HOME/.credentials.yaml` at `0600` (a world-readable file is REFUSED
   before read), under a cross-process writer lock with a 30 s wait — sized
   because **OAuth refresh runs inside `store.modify()`**, a network round
   trip under the lock (`auth.ts:124-140`). Atomic writes, chokidar hot
   reload, precedence: managed store > process env > cwd `.env` > home `.env`.
3. **Anthropic subscription OAuth is fully implemented in pi-ai**
   (`dist/auth/oauth/anthropic.js`, 256 lines, header "Anthropic OAuth flow
   (Claude Pro/Max)", `isSubscription: true`):
   - `client_id` = base64-obfuscated `9d1c250a-e61b-44d9-88ed-5944d1962f5e`
     (the Claude Code CLI's client id); authorize
     `https://claude.ai/oauth/authorize`, token
     `https://platform.claude.com/v1/oauth/token`.
   - PKCE S256, `state = verifier`; scopes `org:create_api_key user:profile
     user:inference user:sessions:claude_code user:mcp_servers
     user:file_upload`.
   - Two login methods: **browser** (loopback callback server
     `127.0.0.1:53692/callback`, falls back to a free port, then to manual
     paste of the final redirect URL) and **copy-code headless**
     (`redirect_uri = https://platform.claude.com/oauth/code/callback`, user
     pastes `code#state`).
   - Refresh: `grant_type: refresh_token`; expiry stored as
     `now + expires_in − 5 min` margin.
   - Request side: `Authorization: Bearer <access>` with
     `anthropic-beta: claude-code-20250219,oauth-2025-04-20` and Claude Code
     identity headers (`user-agent: claude-cli/<version>`, `x-app: cli`) —
     `dist/api/anthropic*.js`.
   - DSH offers this login for its `anthropic` route: `login.ts` registers a
     flow for every installed catalog provider shipping one; the only
     exclusion is `openai` (needs a stable installation UUID DSH refuses to
     keep). `anthropic: true` is in the installed catalog
     (`provider-data.generated.ts`).
4. **The DeepSeek account route is a separate authorization service**
   (`packages/account/deepseek-auth`): `authorize({ consumer, accepts,
   billing, destination, connections })` releases the first available
   credential kind's headers; a 401 calls `credential.reject()`
   (`ACCOUNT_TOKEN_INVALID`), and sign-out aborts in-flight requests through a
   `revoked` signal (`llm-deepseek-account/src/index.ts:48-72`). The pattern
   worth borrowing is the credential lifecycle (reject-on-401, revoke-on-
   signout), not the DeepSeek-specific deployment binding.

**What building it would have entailed (analysis; rejected by the Phase 0
verdict):** an `oauth` credential kind beside `authToken` (`{ access, refresh,
expires }`, single-writer refresh-under-lock per the DSH `modify()` pattern);
a callback route on the existing loopback listener plus the copy-code method
for `--host` deployments; Bearer + beta + identity headers in
`native/wire/wire-projection.ts` and `server/anthropic-api.ts`; and a separate
probe of the subscription usage endpoints before `supportsAccountInfo` could
flip. Roughly the pi-ai file's ~250 lines plus PKCE, callback handling, the
refresh lifecycle and the wire change — real surface area, and it identifies
as Claude Code (see Risks).

The tokenless-user cutover is decided with the legacy-session gate:
credential-independent reads + a setup-required state (Phase 3).

## Alternatives considered

- **Keep both providers indefinitely.** Rejected by the product direction:
  the dual-parity tax and the ~300 MB distribution weight are permanent, and
  the auth-aware default already treats native as the front door. The claude
  provider's remaining unique value (subscription login, sandbox,
  restart-surviving tasks) is a finite list, not a moving target.
- **Full host neutralization (option A) bundled with the removal.** Rejected
  for sequencing: it rewrites the manager/pump/history-reader/client wire
  shape in the same change that deletes a provider and migrates data — three
  blast radii stacked. Route a (vendor types) achieves "package removed" with
  zero wire/disk/client change; route b stays available as a later
  simplification with its own note.
- **Keep the SDK as a devDependency for its types.** Rejected: npx consumers
  would not install it (dev-only), but every repo install still pulls the
  platform binary, the "dependency removed" goal is only half met, and the
  type surface would keep tracking an upstream the app no longer runs —
  drift pressure with no consumer. Vendoring makes the shapes explicitly ours.
- **Build Anthropic subscription OAuth into native (the pi-ai flow).**
  Rejected by user verdict (2026-11-30): API-key only. The flow is fully
  recovered above and implementable (~250 lines + PKCE + callback + refresh
  lifecycle + wire headers), but it identifies as Claude Code — client id,
  `claude-cli` user-agent, `x-app: cli` — and Anthropic's tolerance for
  third-party clients on subscription credentials has shifted before (the
  opencode episode). The verdict trades the tokenless user base for zero
  policy exposure and a smaller auth surface; the cutover cost lands in
  Phase 3. A future revisit starts from the DSH reference, not fresh research.
- **Depend on pi-ai for the OAuth flow.** Rejected with the flow itself: one
  ~250-line file plus PKCE/callback helpers would not justify a multi-provider
  LLM library in the dependency tree even if the verdict flipped.
- **Keep the claude provider solely as the subscription-login fallback.**
  Rejected by the same verdict: it preserves the ~300 MB binary, the
  subprocess lifecycle surface and the dual-parity tax for one credential
  kind — the exact costs the removal exists to delete.
- **CLI-delegated login (spawn the CLI once to sign in, then run native).**
  Rejected: keeps the binary in the distribution for a one-time flow, and the
  CLI's token storage is its own private format — the same extraction problem
  with an extra subprocess.
- **One-shot eager migration of all claude sessions.** Rejected by the Phase 0
  verdict: a big-bang conversion pays the full projector cost up front for
  sessions the user may never reopen, and one lossy line becomes a lossy
  migration at scale. Lazy adopt-on-resume converts only what is used, when
  it is used, with the source intact.
- **Permanent read-only retention.** Rejected by the verdict: history-reader's
  CLI JSONL path, the claude subagent-transcript reader and the
  search/reconcile branches would stay alive forever with no shrinking path —
  the removal permanently partial. Adopt-on-resume bounds the reader to
  unconverted sessions.
- **Sunset window.** Rejected by the verdict: it strands transcripts that
  lazy adoption keeps readable at near-zero marginal cost (the projection
  already exists), and tokenless users would lose history AND credential in
  one upgrade.

## Acceptance criteria

- `package.json` carries no `@anthropic-ai/claude-agent-sdk` (runtime or dev);
  a fresh install tree contains no CLI platform binary; `dist/cli.mjs` builds
  without the SDK external.
- Zero imports of the SDK package anywhere in `server/`, `shared/`, `src/`,
  `desktop/` (vendored types live under `shared/` with provenance noted).
- The registry registers native only; the provider picker and the auth-aware
  default branch are gone; every capability-gated UI surface renders its
  native state; `seam-neutrality.test.ts` and the capability pins stay green.
- Existing NATIVE sessions resume, fork, search and page history unchanged
  (`npm run verify` green, including the browser E2E suites).
- Legacy claude sessions: unconverted sessions browse/search with the source
  JSONL byte-identical; the first resume/fork publishes a native v3 successor
  (non-overwrite, lossless-by-refusal) and opens on native; the load-coercion
  never resolves a missing provider.
- The settings-file hooks bridge runs an explicit-path config's whitelisted
  command hooks on the native engine; no auto-discovery, no live reload; the
  limitations are visible in the HooksPanel.
- The sandbox surface is gone; `tasksSurviveRestart: false` is documented and
  a restart leaves an honest terminal notice on running task records; MCPB
  entries keep the honest per-plugin refusal.
- Authentication is API-key only: no OAuth surface exists; setup states the
  API-key requirement for tokenless users; the account panel's locked note is
  the permanent honest surface; existing tokenless users get the Phase 3
  cutover path (their claude sessions never resolve a missing provider).
- First-party tool servers work identically on the MCP-SDK hosting (the
  `e2e-mcp` first-party toggle suite stays green).

## Risks

- **Subscription OAuth policy risk — avoided by the verdict, recorded for
  revisit.** The recovered flow identifies as Claude Code — its client id,
  `claude-cli` user-agent, `x-app: cli`, and the `claude-code-20250219` beta
  feature. pi-ai ships this openly, but Anthropic's tolerance for third-party
  clients on subscription credentials has shifted before (the opencode
  episode). The API-key-only verdict carries zero exposure here; any future
  revisit inherits this risk explicitly, not by accident.
- **Vendored-type drift.** Route a freezes the SDK shapes as the app's wire
  format. That is the intent (native already owns its log vocabulary), but
  any future Anthropic API change now lands on our types directly — the
  adapter-completeness discipline of the neutralization note transfers to the
  vendored surface.
- **Legacy conversion refusal.** Lossless-by-refusal means an unknown CLI
  line blocks adopt-on-resume for that session — loudly, source intact —
  rather than corrupting it; an exotic transcript could stay unconvertible.
  The read-only browse path remains its honest fallback, and the CLI JSONL
  is never the only copy at risk (it is never overwritten).
- **MCPB extraction is new untrusted-input surface** (zip-bomb / path
  traversal / env inheritance / SSRF decisions enumerated in the feasibility
  research) — it must stay opt-in and port-gated if built.
- **Decided capability gaps are permanent.** Sandbox, restart-surviving
  tasks, MCPB extraction and output-styles are dropped by verdict, not
  deferred — each needs its honest surface (the restart notice, the MCPB
  refusal, HooksPanel-style notes) and a release-note line, or users
  experience them as regressions rather than decisions.
- **Auth cutover implementation.** The decided shape (credential-independent
  reads + setup-required state + adopt-on-resume) removes the dead-session
  wall by design; the remaining risk is implementation — a resume path that
  spawns before checking the credential, or a load-coercion still resolving
  `claude`, reintroduces the wall. The acceptance criteria pin both.

## Related

- [First-party tool servers off the SDK](../../implemented/architecture/2026-11-30-sdk-tools-inprocess-hosting.md)
  — Phase 1, shipped.
- [Host vocabulary internalization](../../implemented/architecture/2026-11-30-host-vocabulary-internalization.md)
  — Phase 2 (route a), shipped.
- [Settings-file hooks opt-in bridge](../../implemented/feature/2026-11-30-settings-file-hooks-bridge.md)
  — Phase 3a, shipped.
- [Lazy adopt-on-resume](../../implemented/feature/2026-11-30-native-adopt-on-resume.md)
  — Phase 3b, shipped (known gaps documented in the record).
- [Tokenless setup-required](../../implemented/feature/2026-11-30-tokenless-setup-required.md)
  — Phase 3c, shipped.
- [Provider seam neutralization](../../implemented/architecture/2026-11-18-provider-seam-neutralization.md)
  — option C's "host stays SDK-shaped" consequence is what Phase 2 unwinds
  (route a now, route b later); the neutral core and its pins are unchanged.
- [Native host service ports](../../implemented/architecture/2026-11-19-native-host-service-ports.md)
  — the six-port discipline the remaining host wiring keeps.
- [Auth-aware native default flip](../../implemented/feature/2026-11-27-native-default-flip.md)
  — the auth-aware default mechanism retires with the claude provider; its
  zero-migration stance for surviving sessions is the Phase 3 baseline.
- [Native plugin parity](../../implemented/feature/2026-11-27-native-plugin-parity.md)
  — the five-contribution parity and its "Left out" list (MCPB,
  output-styles/themes, the shared persona gate).
- [Native resumable discovery](../../implemented/feature/2026-11-25-native-resumable-discovery.md)
  — native-only picker parity, already verified with claude unregistered.
- [Shared skills roots](../../implemented/feature/2026-11-30-agents-skills-shared-root.md)
  — the discovery divergence a single provider removes.
- [MCPB feasibility research](../../../../docs/research/2026-11-30-mcpb-plugin-bundle-feasibility.md)
  — the recovered bundle format and the extraction cost/trust analysis.
