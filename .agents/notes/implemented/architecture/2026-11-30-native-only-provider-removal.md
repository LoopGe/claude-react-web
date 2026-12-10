# Agent Note: Native-only provider — removing the Claude CLI/SDK dependency

Status: implemented

## Problem

The host shipped two providers, and the product direction is to keep only
`native`. The `claude` provider's SDK/CLI dependency cost more than the second
engine:

- **Distribution weight.** `@anthropic-ai/claude-agent-sdk` was a pinned runtime
  dependency whose platform optional packages carry the Bun-compiled CLI binary
  (~300 MB on win32-x64, measured in the
  [MCPB feasibility research](../../../../docs/research/2026-11-30-mcpb-plugin-bundle-feasibility.md)).
  Every `npx claude-react-web` install paid for a subprocess engine native
  sessions never use.
- **A second lifecycle surface.** `server/claude-binary.ts` (binary resolution),
  `server/process-monitor.ts` (subprocess spawn/exit monitoring), the crash
  recovery ladder, and the CLI's own disk transcript format existed only to keep
  a child process alive and readable.
- **Dual parity maintenance.** Every agent capability landed twice or with an
  asterisk. The parity program was largely done, but each future feature still
  owed two implementations until the claude provider was gone.
- **The auth split was already the product's front door.** The
  [auth-aware native default flip](../feature/2026-11-27-native-default-flip.md)
  made `effectiveDefaultProvider()` return `native` when `config.authToken` was
  set and `claude` otherwise. Tokenless users were precisely the users riding
  the CLI's own stored sign-in; removing the claude provider without an
  authentication answer would strand them.
- **Discovery-root tension.** The
  [shared skills roots](../feature/2026-11-30-agents-skills-shared-root.md)
  work is native-only by construction because the CLI's discovery does not scan
  `.agents/skills`. One provider removes the divergence instead of documenting
  it.

The work was NOT the agent engine. It was five layers: product decisions on the
real capability gaps, the first-party tool servers' runtime SDK imports, the
host's SDK-shaped vocabulary, legacy claude-session data, and the mechanical
deletion/packaging pass.

## Decision

Native is the only provider. The registry registers it alone, the SDK package is
not a dependency (runtime or dev), and the host's SDK-shaped vocabulary is the
app's own vendored wire format. The removal shipped in phases.

### Phase 0 — product decisions (user verdict, 2026-11-30)

**Authentication is API-key only.** Native's `authToken`/`baseUrl` is the sole
credential kind; no Anthropic OAuth is built. `supportsAccountInfo: false` is
permanent, and the account panel's locked note is the honest surface. The
DSH/pi-ai subscription flow was researched and is recorded as the rejected
alternative below — the research stands so a future revisit does not redo it.

The five remaining gates were decided together, each adopting the DSH reference
recommendation:

| Decision | Verdict |
| --- | --- |
| Sandbox | **Drop the surface.** The permission broker is the honest execution gate; a DSH-style bounded file-effects confinement is a separate future feature, not a removal debt |
| Background tasks across restart | **Accept `tasksSurviveRestart: false` as a permanent documented difference.** Durable task records + an honest terminal notice on restart (the DSH jobs precedent); durable schedules are a separate future feature |
| MCPB binary bundles | **Keep the honest refusal permanently.** The feasibility note's extraction design stands only on real demand |
| Settings-file hooks | **Opt-in in-place compatibility bridge**: an explicit user-configured path into `.claude/settings.json`/`hooks.json`, read at spawn, supported-event whitelist, command handlers only, limitations surfaced in the HooksPanel (the DSH `hooks-claude-code` pattern) |
| Legacy claude sessions + tokenless cutover | **Lazy adopt-on-resume** + credential-independent reads with a setup-required state |

**DSH reference for the decided gates** (researched 2026-11-30, pin
`841f76d3c5`; static source reading, load-bearing claims spot-checked). All five
recommendations were adopted by user verdict; the reference is the decided
rationale, kept so a revisit starts from evidence rather than fresh research.

- **Sandbox — DSH ships a bounded, fail-closed design.** The vocabulary is FILE
  EFFECTS only (`read-only` / `workspace-write` / `danger-full-access`; network
  and process visibility explicitly out of scope,
  `packages/sandbox/sandbox/src/index.ts:35-38`). Per-platform runners: Linux
  bwrap→Landlock chosen by functional probe, macOS `sandbox-exec` SBPL, Windows
  `CreateRestrictedToken` + Low integrity (self-declared `partial` enforcement).
  No usable runner → `SANDBOX_UNAVAILABLE` fail-closed, never unconfined
  passthrough (`sandbox/src/index.ts:141-161`). The model escapes only through a
  user-approved escalation BEFORE execution (`sandbox/src/escalation.ts`). The
  in-process fs fence for file tools is explicitly "containment, not a security
  boundary" (`packages/fs/fs-sandbox/src/index.ts:10-18`).
- **Background tasks across restart — DSH splits durability by kind,
  deliberately.** Schedules are fully durable (boot drive, one-shot fires late,
  recurring skips to the latest due occurrence, at-least-once, recovery-tested:
  `packages/schedule/schedule/tests/recovery.spec.ts`, `target-restart.spec.ts`).
  Jobs (background shells, monitors) are process-local and silently lost on
  restart — an accepted, documented gap
  (`.agents/notes/archived/feature/2026-08-08-web-background-job-display.md:133`);
  the transcript keeps the cards. Subagent sessions/catalogs are durable with
  on-demand cold resume, but in-flight runs are not auto-resumed — resume closes
  orphaned turns with synthetic `interrupted` closers and model-facing retry
  guidance (`packages/core/agent-loop/src/index.ts:804-812`). Shutdown kills every
  child tree; nothing detaches to survive.
- **MCPB — DSH has no binary-bundle MCP format at all.** Servers arrive as plain
  commands or plugin bundles (npm/git/tarball/local dir); the trust gates are env
  sanitization (drops `KEY|PASSWORD|SECRET|TOKEN` and `DSH_*` names before stdio
  spawn, `packages/subprocess/subprocess/src/index.ts:54-77`), build scripts
  blocked pending explicit approval, and per-call user approval for plugin
  actions (`packages/boot/plugin-manager/src/tools.ts:96-111`). No `user_config`
  collection — `${credential:REF}` templates resolve from the credentials seam.
- **Settings-file hooks — DSH ships an opt-in in-place compatibility bridge, not
  adoption.** There is no native settings-file hook concept (hooks are Cordis
  code plugins), but `packages/experimental/hooks-claude-code` runs existing
  Claude Code hook configs: an EXPLICIT required `configPath`, read once at
  process load (`src/index.ts:82,113`), no `~/.claude/settings.json` discovery, no
  user/project merge, no live reload; a 7-event whitelist, `type:'command'`
  handlers only, one invalid matcher regex rejects the whole config, unreadable
  file → warn and start without hooks.
- **Legacy sessions + tokenless cutover — DSH's read/write split and
  credential-independent reads.** Session formats are versioned with adjacent
  migration packages; READ open migrates in memory and never writes, WRITE open
  publishes a successor (temp → worker verification → source-revision recheck →
  non-overwrite publish) leaving the source byte-identical; unknown events THROW
  rather than drop
  (`packages/session/session-persistence-jsonl/src/index.ts:153-161,519-538`;
  `session-format-v3-to-v4/src/migration.ts:97-100`). Onboarding: a dismissible
  auto-open setup modal; requests without a credential fail loudly naming the
  settings page; HISTORY READS ARE CREDENTIAL-INDEPENDENT
  (`packages/api/session-controller/src/history/controller.ts:69-91`).

### Phases 1–3 — the enabling layers (shipped 2026-11-30)

- **Phase 1** — [local in-process MCP hosting](2026-11-30-sdk-tools-inprocess-hosting.md):
  the first-party tool servers run on `@modelcontextprotocol/sdk` directly, so
  the SDK package had no runtime consumer outside `server/providers/claude/`.
- **Phase 2 (route a)** — [host vocabulary internalization](2026-11-30-host-vocabulary-internalization.md):
  the consumed SDK type surface is vendored into `shared/sdk-shapes/` verbatim.
  Wire and disk shapes did not change; the client never imported the SDK. The
  shapes are the app's own wire format now. Route b (full host neutralization,
  deleting `native-host-frame-adapter.ts`) stays a separate simplification.
- **Phase 3a** — [settings-file hooks opt-in bridge](../feature/2026-11-30-settings-file-hooks-bridge.md).
- **Phase 3b** — [lazy adopt-on-resume](../feature/2026-11-30-native-adopt-on-resume.md):
  the first resume/fork publishes a native v3 successor non-overwriting; the CLI
  JSONL stays byte-identical; an unknown CLI line refuses the conversion loudly.
- **Phase 3c** — [tokenless setup-required](../feature/2026-11-30-tokenless-setup-required.md):
  history reads stay credential-independent; a resume/send without `authToken`
  surfaces a setup-required state pointing at the wizard.

### Phase 4 — deletion and packaging (shipped 2026-12-01)

The [Phase 4 deletion record](2026-12-01-phase4-claude-provider-deletion.md)
carries the per-stage decisions, the review findings and the known consequences.
In summary:

- `server/providers/claude/`, `claude-binary.ts`, `process-monitor.ts` and the
  CLI health route are deleted; the registry registers native only;
  `effectiveDefaultProvider()` returns `native` unconditionally.
- The load coercion remaps a stored `claude` (or provider-less) meta to `native`,
  and adopt-on-resume keys on the DISK FACT (a CLI transcript with no complete
  native successor), so the remap never strands a transcript.
- The process-monitor lifecycle, the crash-recovery ladder, the provider picker,
  the pre-create capability map, the sandbox UI + projection, the CLI-environment
  setup step and the per-provider subagent-transcript router are gone.
- `@anthropic-ai/claude-agent-sdk` and its platform optionals left `package.json`
  and the lockfile; the build/desktop externals and packaging globs went with
  them. `scripts/vendor-sdk-types.mjs` survives as the provenance tool (it needs
  a temporary `npm i --no-save` to re-extract).

### Capability classification without the Claude family (decided direction)

`shared/model-capability.ts` classifies effort / fast-mode / thinking support by
Claude-family KEYWORDS in the model id (`opus` / `sonnet`). That is a
claude-provider artifact: it exists because the SDK's `supportedModels()` report
is untrustworthy on gateways, and the Claude family was the only thinking-capable
family the host served. A `tongyi/qwen4-max` route that DOES reason is
classified `thinkingSupported: false`, the thinking chip is hidden, and the
request-side gate (`anthropic-stream.ts`) strips the thinking field even if
configured.

**User verdict (2026-11-30): drop the keyword-classification pattern; adopt the
DSH declared-capability model.** DSH never guesses from the id
(`packages/llm/llm-pi-ai/src/catalog.ts` + `llm-deepseek/src/model-info.ts`):
capability is DECLARED per exact model route — a profile's `models` entry /
`modelOverrides` dict carries `reasoningEfforts` (absent = inherit the installed
catalog entry; `false` = explicitly non-reasoning; a dict = the offered levels
and their wire spellings), plus a `compat` profile for wire-format facts
(`thinkingFormat`, `supportsThinkingTokenBudget`, `forceAdaptiveThinking`, ...).
Resolution is override → catalog → route default, the same shape as
`NativeModelContextResolver`. This is still open work — the keyword tables
survive the provider deletion because replacing them is a capability-model
change, not a deletion.

## Alternatives considered

- **Keep both providers indefinitely.** Rejected by the product direction: the
  dual-parity tax and the ~300 MB distribution weight are permanent, and the
  auth-aware default already treated native as the front door. The claude
  provider's remaining unique value (subscription login, sandbox,
  restart-surviving tasks) is a finite list, not a moving target.
- **Full host neutralization (option A) bundled with the removal.** Rejected for
  sequencing: it rewrites the manager/pump/history-reader/client wire shape in
  the same change that deletes a provider and migrates data — three blast radii
  stacked. Route a (vendor types) achieves "package removed" with zero
  wire/disk/client change; route b stays available as a later simplification.
- **Keep the SDK as a devDependency for its types.** Rejected: npx consumers
  would not install it (dev-only), but every repo install still pulls the platform
  binary, the "dependency removed" goal is only half met, and the type surface
  would keep tracking an upstream the app no longer runs.
- **Build Anthropic subscription OAuth into native (the pi-ai flow).** Rejected by
  user verdict (2026-11-30): API-key only. The flow is fully recovered below and
  implementable (~250 lines + PKCE + callback + refresh lifecycle + wire headers),
  but it identifies as Claude Code — client id, `claude-cli` user-agent,
  `x-app: cli` — and Anthropic's tolerance for third-party clients on subscription
  credentials has shifted before (the opencode episode). The verdict trades the
  tokenless user base for zero policy exposure and a smaller auth surface.
- **Depend on pi-ai for the OAuth flow.** Rejected with the flow itself: one
  ~250-line file plus PKCE/callback helpers would not justify a multi-provider LLM
  library in the dependency tree even if the verdict flipped.
- **Keep the claude provider solely as the subscription-login fallback.** Rejected
  by the same verdict: it preserves the ~300 MB binary, the subprocess lifecycle
  surface and the dual-parity tax for one credential kind.
- **CLI-delegated login (spawn the CLI once to sign in, then run native).**
  Rejected: keeps the binary in the distribution for a one-time flow, and the
  CLI's token storage is its own private format.
- **One-shot eager migration of all claude sessions.** Rejected by the Phase 0
  verdict: a big-bang conversion pays the full projector cost up front for
  sessions the user may never reopen, and one lossy line becomes a lossy migration
  at scale.
- **Permanent read-only retention.** Rejected by the verdict: history-reader's CLI
  JSONL path, the claude subagent-transcript reader and the search/reconcile
  branches would stay alive forever with no shrinking path.
- **Sunset window.** Rejected by the verdict: it strands transcripts that lazy
  adoption keeps readable at near-zero marginal cost, and tokenless users would
  lose history AND credential in one upgrade.

### The rejected subscription-auth build (DSH reference, researched 2026-11-30)

Researched against the DSH checkout HEAD
**`841f76d3c51966375ebed9b25512ebce4ac02079`** (2026-11-28, master, 0.2.3-alpha.3),
plus its installed dependency `@earendil-works/pi-ai@1.3.0`. Static source reading
only; DSH tests/build were not run.

1. **Two provider-neutral seams.** `ctx.credentials`
   (`packages/credentials/credentials`) stores scoped records — kinds `api-key`
   and `grant` (an OAuth payload kept as OPAQUE JSON, refresh fields included) —
   plus env-style refs. `ctx.authorization`
   (`packages/credentials/authorization`) owns sign-in flows:
   `registerFlow({ key, label, methods, run })`. The pi-ai adapter
   (`packages/llm/llm-pi-ai/src/auth.ts:74-100`) translates records ↔ pi-ai
   credentials and nothing above it names pi-ai.
2. **Storage.** `credentials-local` writes `$DSH_HOME/.credentials.yaml` at
   `0600` (a world-readable file is REFUSED before read), under a cross-process
   writer lock with a 30 s wait — sized because **OAuth refresh runs inside
   `store.modify()`**, a network round trip under the lock (`auth.ts:124-140`).
   Atomic writes, chokidar hot reload, precedence: managed store > process env >
   cwd `.env` > home `.env`.
3. **Anthropic subscription OAuth is fully implemented in pi-ai**
   (`dist/auth/oauth/anthropic.js`, 256 lines, `isSubscription: true`):
   `client_id` = base64-obfuscated `9d1c250a-e61b-44d9-88ed-5944d1962f5e` (the
   Claude Code CLI's client id); authorize `https://claude.ai/oauth/authorize`,
   token `https://platform.claude.com/v1/oauth/token`. PKCE S256,
   `state = verifier`; scopes `org:create_api_key user:profile user:inference
   user:sessions:claude_code user:mcp_servers user:file_upload`. Two login
   methods: **browser** (loopback callback `127.0.0.1:53692/callback`, free-port
   fallback, then manual paste of the final redirect URL) and **copy-code
   headless** (`redirect_uri = https://platform.claude.com/oauth/code/callback`,
   user pastes `code#state`). Refresh: `grant_type: refresh_token`; expiry stored
   as `now + expires_in − 5 min`. Request side: `Authorization: Bearer <access>`
   with `anthropic-beta: claude-code-20250219,oauth-2025-04-20` and Claude Code
   identity headers (`user-agent: claude-cli/<version>`, `x-app: cli`).
4. **The DeepSeek account route is a separate authorization service**
   (`packages/account/deepseek-auth`): a 401 calls `credential.reject()`
   (`ACCOUNT_TOKEN_INVALID`), and sign-out aborts in-flight requests through a
   `revoked` signal. The pattern worth borrowing is the credential lifecycle
   (reject-on-401, revoke-on-signout), not the deployment binding.

Building it would have entailed an `oauth` credential kind beside `authToken`
(`{ access, refresh, expires }`, single-writer refresh-under-lock), a callback
route on the loopback listener plus the copy-code method for `--host`
deployments, Bearer + beta + identity headers in `native/wire/wire-projection.ts`
and `server/anthropic-api.ts`, and a probe of the subscription usage endpoints
before `supportsAccountInfo` could flip.

## Consequences

The package is gone: `package.json` carries no `@anthropic-ai/claude-agent-sdk`
(runtime or dev), a fresh install tree contains no CLI platform binary, and
`dist/cli.mjs` builds without the SDK external. No file in `server/`, `shared/`,
`src/` or `desktop/` imports the package; the vendored shapes under
`shared/sdk-shapes/` carry their provenance. The registry registers native only,
the provider picker and the auth-aware default branch are gone, and
`seam-neutrality.test.ts` plus the capability pins stay green. Existing native
sessions resume, fork, search and page history unchanged.

What it costs / discloses:

- **Legacy dormant reads are empty until first resume.** A remapped legacy
  session's history/tasklist/outline/search render empty until the first
  resume/fork converts the transcript (tokenless waits for setup). This is the
  accepted consequence of the lazy-adopt verdict; the CLI JSONL stays
  byte-identical, so a later resume with credentials still converts losslessly.
  Convert-on-read was rejected as a larger change.
- **The sandbox vertical is gone.** UI, projection, persisted field, REST route,
  `setSandbox`, the shared validator and the `supportsSandbox` capability were
  all removed (the last of it in a Phase 4 follow-up). A legacy meta's persisted
  `sandbox` key is not read on load, so an old sandbox-enabled session resumes
  normally instead of 501-ing. The permission broker is the execution gate.
- **The SDK flag-settings surface is gone.** The session Settings panel's
  Permissions / Env / Raw-JSON editor (`FlagSettingsEditor`) predated the native
  provider: its `permissions` and `env` keys only ever reached the CLI
  subprocess, and the native `applyFlagSettings` rejects both (502). The card,
  the generic `POST /sessions/:id/settings` route and
  `SessionManager.applySettings` were removed rather than re-interpreted;
  permission mode stays on the session's Ask/Auto/Bypass picker, and
  hooks/skills/plugins/memory keep their dedicated tabs.
- **Decided capability gaps are permanent.** Sandbox, restart-surviving tasks,
  MCPB extraction and output-styles are dropped by verdict, not deferred — each
  needs its honest surface (the restart notice, the MCPB refusal, HooksPanel-style
  notes) and a release-note line, or users experience them as regressions.
- **Vendored-type drift.** Route a freezes the SDK shapes as the app's wire
  format. Any future Anthropic API change now lands on our types directly — the
  adapter-completeness discipline of the neutralization note transfers to the
  vendored surface.
- **Legacy conversion refusal.** Lossless-by-refusal means an unknown CLI line
  blocks adopt-on-resume for that session — loudly, source intact. The read-only
  browse path remains its honest fallback, and the CLI JSONL is never overwritten.
- **Subscription OAuth policy risk — avoided by the verdict, recorded for
  revisit.** The recovered flow identifies as Claude Code. The API-key-only
  verdict carries zero exposure here; any future revisit inherits this risk
  explicitly.
- **The keyword capability classifier survives.** Replacing it with declared
  per-route capabilities is open work (see Decision), so a reasoning non-Claude
  route is still mis-classified today.

## Related

- [Phase 4 claude provider deletion](2026-12-01-phase4-claude-provider-deletion.md)
  — the deletion stage record: per-commit decisions, review findings, known gaps.
- [First-party tool servers off the SDK](2026-11-30-sdk-tools-inprocess-hosting.md)
  — Phase 1.
- [Host vocabulary internalization](2026-11-30-host-vocabulary-internalization.md)
  — Phase 2 (route a).
- [Settings-file hooks opt-in bridge](../feature/2026-11-30-settings-file-hooks-bridge.md)
  — Phase 3a.
- [Lazy adopt-on-resume](../feature/2026-11-30-native-adopt-on-resume.md)
  — Phase 3b (known gaps documented in the record).
- [Tokenless setup-required](../feature/2026-11-30-tokenless-setup-required.md)
  — Phase 3c.
- [Provider seam neutralization](2026-11-18-provider-seam-neutralization.md)
  — option C's "host stays SDK-shaped" consequence is what Phase 2 unwinds
  (route a now, route b later); the neutral core and its pins are unchanged.
- [Native host service ports](2026-11-19-native-host-service-ports.md)
  — the six-port discipline the remaining host wiring keeps.
- [Auth-aware native default flip](../feature/2026-11-27-native-default-flip.md)
  — the auth-aware default mechanism retired with the claude provider.
- [Native capability gating projection](../feature/2026-11-26-native-gating-projection.md)
  — the pre-create map and sandbox projection this removal deletes.
- [Native plugin parity](../feature/2026-11-27-native-plugin-parity.md)
  — the five-contribution parity and its "Left out" list.
- [Native resumable discovery](../feature/2026-11-25-native-resumable-discovery.md)
  — native-only picker parity, verified with claude unregistered.
- [Shared skills roots](../feature/2026-11-30-agents-skills-shared-root.md)
  — the discovery divergence a single provider removes.
- [MCPB feasibility research](../../../../docs/research/2026-11-30-mcpb-plugin-bundle-feasibility.md)
  — the recovered bundle format and the extraction cost/trust analysis.