# Plugin Center design — trust model B (full-trust plugins, gated entry)

> 2026-12-01, proposed. Outcome of a three-round planning discussion:
> (1) near-term architecture plan (CLI/SDK dependency status, plugin center,
> two pilot plugins), (2) what a trust tier actually restricts, (3) a study
> of DSH's plugin subsystem (`D:\codes\deepseek-harness`, read-only reference).
> The user decided: **adopt model B — third-party plugin code is full-trust,
> "open everything that can be opened" — with DSH-style entry gates.**
> A decision record lands in `.agents/notes/` when implementation starts.

## Context calibration (what is already done)

- Runtime CLI/SDK dependencies are **already zero**: no `@anthropic-ai`
  package anywhere; `native` is the only provider (native-only removal,
  2026-11-30). `shared/sdk-shapes/` is the app's own vendored wire vocabulary,
  not a dependency — renaming it is explicitly out of scope.
- Claude transcript conversion **already exists**: `server/providers/native-adopt.ts`
  (adopt-on-resume, lossless-by-refusal, source byte-identical). The pilot
  plugin work is an EXTRACTION of existing capability, not new implementation.
- What remains of "Claude dependency" is format compatibility (CLI JSONL
  readers, `.claude` discovery, claude memory compat read). These are
  features; Phase 0 consolidates them behind an explicit compat boundary.

## Decision: trust model B

Third-party plugins run **trusted code inside the host trust boundary**:
server halves in-process, client halves as real React components in the host
page. No sandbox, no declarative-only UI ceiling, no subprocess mediation for
plugins that opt into the v2 runtime. This matches DSH ("installed Host code
executes in-process outside the workspace sandbox") and VS Code.

**What B knowingly gives up** (accepted by the user after explicit warning):

- A malicious plugin = full host takeover. In-process code can read
  `config.json` (authToken), all session transcripts, and the state dir.
  The cleaned-env / network-broker / workspace-adapter boundaries of the v1
  subprocess runtime are NOT security boundaries for v2 plugins; they survive
  only as advisory Host API conveniences.
- Mitigation is entry control, not runtime confinement: consent UX,
  provenance pinning, prebuilt-only artifacts, version gates, rollback,
  and permission-gated agent operations (below).

**What DSH gates we adopt** (from `packages/boot/plugin-manager`):

1. **Inspect before install** — read what a spec names (manifest, version,
   contributions, permissions) and show it BEFORE anything lands.
2. **Consent at install/enable** — a persistent trust notice in the install
   dialog stating full-trust semantics in plain language.
3. **Prebuilt-only** — keep the existing v1 rule: plugins ship built ESM
   artifacts; the host never runs install/build steps. This removes the
   entire dependency-build-script supply-chain class (DSH needs pnpm
   script approval because it installs npm dependency graphs; we don't).
   Plugins with dependencies bundle them at build time.

   **Supply-chain posture** (the artifact/source-mismatch question): a
   committed bundle may not match its repo's source. Install-time source
   builds do NOT fix this — nobody audits source before installing, and
   pnpm-style installs execute prepare scripts plus the whole transitive
   dependency graph's install scripts BEFORE any consent to load.
   Prebuilt-only narrows install-time code execution to zero (the VSIX /
   Obsidian `main.js` industry model); the residual risk is answered by
   provenance, not by building on the user's machine:
   - official bundled plugins are CI-built from this repo's tagged source
     (the trust anchor is our release pipeline);
   - third-party installs pin a full commit; the marketplace index records
     artifact digests, verified at install and surfaced in the consent UI;
   - optional later: a reproducible-build verifier (rebuild from source,
     compare digests, badge verified plugins) — an audit tool, never an
     install path.
4. **Version compatibility** — `engines.claudeReactWeb` + `engines.pluginApi`
   checked before enable; incompatible plugins are listed with the reason
   and cannot load. (DSH's exact-pair exemption mechanism is deferred —
   open question below.)
5. **Rollback on failure** — a failed/cancelled install restores the prior
   state (the existing marketplace staging-dir + rename discipline extends
   to the plugin store).
6. **Agent operations are permission-gated** — any agent-facing tool that
   installs/enables/removes a plugin routes through the permission broker
   (never the read-only exemption). The model can propose; only the user
   consents. Mirrors DSH's `plugin_manager` requiring danger-full-access
   or per-call approval.

## Goals

- One **Plugin Center** with a standalone entry (sidebar), managing app
  plugins end-to-end: discover, inspect, install, enable/disable, configure,
  update, remove.
- A plugin runtime v2 that can express **GitPanel-class UI** and
  **transcript-importer-class server capability**, open to third parties.
- Two bundled pilot plugins, enabled by default, disableable:
  **Git panel** and **Claude transcript adoption**.
- A developer path: typed plugin API, local-directory install, scaffold,
  docs, hot reload.

## Non-goals

- Sandboxing third-party code (decided against — model B).
- npm/pnpm distribution. Install sources stay **git-repo marketplace +
  local directory** (the existing paths). npm registry support can be added
  later without changing the trust model.
- Unifying the three extension RUNTIMES (app plugins / Claude plugin
  marketplace / MCP). The Plugin Center unifies the UI entry only; agent
  plugins and MCP servers keep their own models and get read/manage sections.
- Removing `shared/sdk-shapes/` (internal vocabulary, not a dependency).
- Agent-generated dynamic plugins (DSH's vm-façade tier). If a Creator-style
  feature lands later, it needs its own design — B's consent gates assume a
  human chose the artifact.

## Architecture

### 1. Plugin format — manifest v2

`crw-plugin.json` evolves (v1 fields keep their meaning):

- `runtime.service` — server entry, now loaded **in-process** (ESM, default
  export `activate(ctx)` / optional `deactivate()`). The v1 subprocess
  JSON-RPC runtime is retired after the translator migrates (one runtime,
  not two).
- `runtime.client` — NEW: prebuilt client ESM bundle entry. The host serves
  it; the page loads it via dynamic `import()` with shared scope (React,
  ReactDOM, and the typed host-API module are provided by the host, never
  bundled by the plugin). Client activation is lazy per contribution.
- `contributes` — existing points stay (commands, contextMenus, actions,
  configuration, statusIndicators, widgets; declarative remains the fast
  path for chrome). NEW points:
  - `panels` + `headerChips` — a session-panel overlay (GitPanel-class) and
    its always-visible header chip. The host's overlay mutual-exclusion
    union (`useAppOverlays`) and shortcut registry become registration-based
    so a plugin panel needs zero core edits.
  - `transcriptImporters` — a resumable-source provider: list external
    sessions (label, e.g. "Claude CLI") + convert-to-v3-events. The core
    VALIDATES every returned event and owns the write (data crosses the
    boundary; the plugin never writes session logs directly — this is a
    correctness invariant, not a trust restriction).
  - `settingsPages` — a plugin-contributed configuration page rendered in
    the Plugin Center (DSH's per-plugin settings page).
- `engines.pluginApi` becomes required once the typed API package exists.
- Bundled plugins declare nothing special — the launcher owns the bundled
  list in code (DSH's `OPTIONAL_BUNDLES` lesson: a published manifest must
  never be able to claim a place in the installation).

### 2. Server runtime v2

In-process module loader with a Cordis-shaped but minimal `ctx`: service
registry (logger, storage, config read, session read APIs, event bus,
contribution registration), lifecycle (`activate`/`deactivate`), and crash
isolation by error boundary + auto-disable on activation failure (a broken
plugin is listed with its error, never takes the host down). HMR for
local-directory dev installs: watch + deactivate/activate.

### 3. Client runtime v2

Prebuilt ESM per plugin, dynamic-imported into the page. Shared scope pins
React/host-API versions (manifest `engines` gates mismatches). Each plugin
surface renders inside a React error boundary keyed by plugin id; a client
crash disables that plugin's surfaces with a visible notice, not the app.
Plugin CSS uses the host theme variables; the host does not police styles
(B), but the theme contract is documented.

### 4. Bundled pilots — "default installed, uninstallable" semantics

Bundled plugin files ship with the app; **uninstall = disable** (files
remain; true removal happens at app upgrade). Same as DSH's
installation-carried bundles having no uninstall action. Per-plugin
degradation is defined explicitly:

- **Git panel plugin** owns ONLY the UI (header chip + overlay). Server git
  capability (`/api/git/*`, `git-snapshot` broadcast, `git-tools` MCP)
  stays in core — disabling the panel never changes what the model can do.
- **Claude adoption plugin** owns the CLI-format compat boundary from
  Phase 0 (CLI JSONL reading for the picker + `native-adopt` conversion),
  registered as a `transcriptImporters` contribution. Disabled ⇒ CLI
  sessions stop appearing in the resume picker; **already-converted
  sessions are standard v3 logs and keep working forever** (no orphaning).
  The extraction must carry the resume-picker delete-recovery parity chain
  (`listResumable` / `native-resumable-listing`), not just the converter.

### 5. Plugin Center UI (reference: DSH `ui-plugin-manager` / `ui-plugin-market`)

Standalone sidebar entry → full page:

- **Installed** tab: bundled group (default-on, disable-only) then
  third-party group; per-plugin card (icon, title, description, version,
  source, enable switch, update badge, configure, remove-with-confirm);
  per-plugin settings pages; error cards for broken plugins.
- **Discover** tab: catalog from configured marketplace sources (existing
  git-repo marketplaces; DSH's user-configurable index format is the
  evolution path). Entry detail shows long description + inspect facts +
  the exact install action.
- **Add plugin** dialog: git URL / local path; inspect-first flow, trust
  notice, install log, rollback on failure, "Enable now".
- Claude-plugin-marketplace and MCP sections reuse the same row/card
  language (the shared `MarketplaceUpdateButton` "Update = sync upstream"
  semantics already established) but keep their own operations.

### 6. Developer experience

- `@claude-react-web/plugin-api` typed package (ctx services, contribution
  types, client shared-scope types); `engines.pluginApi` asserts against it.
- Scaffold (`npm create crw-plugin`), local-directory install + HMR, docs
  with one worked example per contribution point.
- The two pilots are the reference implementations, developed against the
  same public API third parties use (no private built-in fast path beyond
  bundling).

## Phases

0. **Compat boundary** — consolidate CLI-format code (history-reader CLI
   branch, native-adopt, `.claude` discovery) behind one module boundary.
   Prerequisite for the adoption extraction; small, independent.
1. **Runtime v2 + manifest v2** — in-process server loader, client ESM
   loading, consent/inspect/rollback gates, permission-gated agent ops;
   migrate the translator plugin; retire the subprocess runtime.
2. **Plugin Center page** — standalone entry, Installed/Discover, add
   dialog; existing marketplaces surface here.
3. **Pilot: Git panel** — panels/headerChips contribution points; overlay
   and shortcut registries become registration-based. Client-only blast
   radius; goes first to shake down the contribution mechanism.
4. **Pilot: Claude adoption** — transcriptImporters contribution point;
   extract the Phase-0 boundary + picker chain. Touches resume/persistence;
   goes second, after the mechanism is proven.
5. **Dev experience** — plugin-api package, scaffold, HMR polish, docs,
   Discover index format.

Phases 3 and 4 are deliberately serial.

## Open questions

- Version-incompatibility exemptions: adopt DSH's exact
  `package@version × runtime-version` + accept-risk grants, or start with
  hard refusal only? (Leaning: hard refusal first, exemptions on demand.)
- Client shared-scope mechanism: import map vs host-provided module
  federation-style registry — decide in Phase 1 against Vite build
  constraints (the single-file server bundle is unaffected; the client
  build gains a stable shared-scope export).
- Whether `configuration` (declarative) and `settingsPages` (code) merge
  into one point or stay two tiers.
- Discover index format: keep the current git-clone catalog vs adopt DSH's
  JSON-index + detail-document format. Phase 5 decision.
