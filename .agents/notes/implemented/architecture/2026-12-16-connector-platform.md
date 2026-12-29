# Agent Note: Connector platform (host services + thin connector plugins)

Status: implemented

## Problem

CRW's MCP stack already supported global stdio/SSE/HTTP servers, OAuth, shared stdio
subprocesses, elicitation and per-session mounting, and App Plugins had an in-process service
half with storage, secrets, tools, network and session contributions. Neither could connect a
third-party service the way DSH's connector plugins do: a plugin could not register a
host-managed OAuth MCP server, the host had no shared account registry or account UI driven by
plugins, vendor CLIs had no bounded execution path or account model, and pinned upstream skill
files had no validated download/cache pipeline. Adding those capabilities independently in
each plugin (or in host vendor-specific code) would duplicate OAuth, leak credentials into
configs/logs, and fragment the user experience.

## Decision

Adopt route C: a **connector platform** made of host services, with connectors staying ordinary
App Plugins (manifest v2, pre-built ESM, no install script, trust model B). The host adds four
services and one account registry; plugins only declare their integration and map vendor CLI
or status details.

### Plugin contract and permissions

- `contributes.connector` (`kind: 'mcp' | 'cli'`, optional localized title/description, optional
  relative icon) marks a plugin as a connector and lets the marketplace catalog describe it
  before installation. A plugin declares at most one connector.
- Plugin API rises to **2.5.0**; `PluginCtx` gains `ctx.mcpServers`, `ctx.cliAccounts` and
  `ctx.upstreamSkills`. New permissions `mcp.register` and `skills.upstream` join the existing
  `process.execute`; each accepts an optional allowlist (`servers` / `programs` / `repositories`)
  with the same narrow-only escalation rule as `network.fetch`. These are consent UX and Host
  API gates, not a security boundary.
- All registrations are activation-scoped: disabling or uninstalling the plugin withdraws its
  MCP server, account, CLI context and upstream skill supply. Persistent data follows the
  retention rules below.

### Managed MCP

`server/mcp/managed-registry.ts` sits beside the user's `McpConfigStore` and never edits
`mcp-config.json`. A plugin registers one remote (`http`/`sse`) server whose name matches
`^[a-z][a-z0-9-]{0,31}$` and may not collide with a user server, another managed server, an
in-process tool server, or a reused credential key. The registry reuses
`server/mcp-config.ts`'s discovery/DCR/PKCE/refresh helpers (extended with static `clientId`
and `scopes` options), persists OAuth state in shared `mcp-connectors.json`
(`ManagedMcpStore`, 0600, lock/merge), and keeps host-level status
(`pending | connected | needs-auth | failed | disabled`) through lightweight probes.

A hidden core session-contribution source publishes usable managed servers into every native
session, so sessions neither select them in `enabledMcpServers` nor omit them from
`session.mcpServerNames`; a same-named user server still wins composition. Connection
ownership reuses the session-scoped native MCP sharing described in
[native MCP sharing](2026-11-18-native-mcp-sharing.md). OAuth tokens stay
out of the contribution snapshot and auth uses `authFor(server)`, which falls back to the
managed registry after the user store. On authorization/status changes live sessions reconnect;
on remote sign-out or plugin withdrawal the server leaves composition. A 2 s settings poll
adopts grants the other host wrote and re-probes them.

The callback route is `/api/connectors/oauth/callback?server=<name>`. Sign-out deletes tokens,
verifier and state while keeping dynamic client registration and discovery state. The host
generates stable model guidance ("tools named `mcp__<server>__*` come from the `<Name>` plugin;
ask the user to connect it if absent") instead of accepting arbitrary plugin system prompts.

### Connector accounts and host UI

`ConnectorAccountRegistry` (`server/connector-accounts/registry.ts`) owns the account view,
one running operation per account, Host-held operation lifetime, cancellation, validated
authorization URLs (`https:` or loopback `http:`, never credentials), REST routes
`/api/connector-accounts/*`, and WS snapshot/changed frames outside session history. The MCP
adapter (`mcp-account.ts`) maps managed-server state and the OAuth operation; the CLI adapter
(`server/connector-cli/service.ts`) lets the plugin `present(account)` its vendor state.

The browser store (`src/app-plugins/connector-accounts.tsx`) hydrates from REST/WS, tracks only
operations this browser started, opens the authorization page once after re-validating the URL,
and shows browser-local success/failure toasts. Plugin Center renders the status badge on cards,
the account section and activation banner on the detail page, and a Connectors pane listing
installed connectors plus uninstalled catalog connectors. Shared wording lives in the `en`/`zh`
dictionaries; plugin copy is `LocalizedText`.

### CLI accounts and runtime context

`server/connector-cli/process-runner.ts` runs the registered vendor CLI without a shell from a
validated absolute path (`windowsHide`, no PATH lookup), enforcing at most one operation per
registration, a 30 s default timeout (`connectorCliTimeoutMs`) or fixed 10 min for `awaitsUser`,
1 MiB stdout cap, last-4 KiB UTF-8-safe stderr tail, line streaming, process-tree teardown and
post-exit pipe drain. Failures exposed to UI/logs are only the diagnostic command label and exit
code; raw output and exception text never leave the plugin's `perform`.

`authorizationHosts` is normalized to lowercase ASCII/punycode and matched exactly or by
subdomain. `prepare` runs before `check` when the CLI is not ready and its phase can be declared
cancellable. `process.execute` is re-checked before each run. Once ready, the host adds a stable
runtime-context entry with the CLI's absolute path (and, with `scripts: true`, the
`PATH="<dir>:$PATH"` hint). CRW does not store vendor CLI credentials; the vendor CLI's own
login is shared with the user's terminal.

### Upstream skills

`server/upstream-skills/` downloads a pinned commit archive from configured safe-DNS HTTPS
prefixes, validates it entirely in memory (single top-level directory, safe paths, regular
files only, no duplicates, kept byte budget, required license), verifies the DSH-compatible
sorted `path\0length\0content` SHA-256 digest, and publishes atomically to
`<stateDir>/app-plugins/data/<pluginId>/upstream-skills/<name>/skills-<digest16>/`. Old
`skills-*` siblings are pruned in the background once the current pin is present. The entry
`SKILL.md` stays in the plugin package; `entrySkill()` returns a `baseDir` that
`renderNativeSkillBody` uses instead of `dirname(path)`. Plugins list the entry through a
`contributes.contributionSources` source and refresh it after `install()`.

### Model runtime context

`server/connector-context/registry.ts` collects host-generated entries. The native provider
reads them through `NativeHostPorts.runtimeContext` each round and reconciles a durable sourced
`user/message` (`source.kind: 'connector-context'`) — initial snapshot, replacement snapshot, or
retirement — following the same pattern as the
[skill catalog as a durable message](2026-12-16-skill-catalog-as-durable-message.md) and
workspace instructions. Transcript projection
and resumable previews hide it, `eventRequiresV3` pins it as v3-only, and the text never changes
with login state so it does not churn the KV-cache prefix.

### First-party surface

`plugins/linear`, `plugins/notion` and `plugins/tencent-docs` are bundled MCP connectors.
`plugins/wecom`, `plugins/feishu`, `plugins/dingtalk` and `plugins/tencent-meeting` are bundled
CLI connectors: WeCom pins the `@wecom/cli` platform package and installs upstream guides
through `ctx.upstreamSkills`; Feishu pins `@larksuite/cli` and runs its checksum-verified binary
installer; DingTalk pins the `dws` release archive and guide archive with exact size/SHA-256
checks and a ZIP/tar.gz extractor; Tencent Meeting pins `@tencentcloud/tmeet` and the upstream
`tmeet-skill` guide. Each maps its vendor auth commands to the host account operations and
contributes its packaged entry skill over embedded or downloaded guides. All are listed in
`BUNDLED_PLUGIN_IDS`; the catalog reads `contributes.connector` for uninstalled entries. The
Plugin Center renders plugin-provided activation copy, serves connector icons from the plugin
asset route (installed) or the marketplace catalog asset route
(`/api/app-plugins/marketplaces/:id/plugins/:name/assets/*`, uninstalled, same containment and
MIME rules via `server/app-plugins/plugin-assets.ts`), and shows plugin confirm messages in the
confirmation dialog body.
`CONFIG.md` documents `connectorCliTimeoutMs`, `connectorUpstreamSkillUrls` and
`connectorUpstreamSkillTimeoutMs`; the authoring contract is `docs/plugin-api/connectors.md`.

## Alternatives considered

**A dedicated connector runtime or distribution channel.** Rejected: connectors are ordinary
App Plugins, so install/rollback, permission consent, EffectScope teardown, marketplace
distribution and cross-host desired state already apply. A second runtime would duplicate all of
that and split trust decisions.

**Letting plugins own OAuth, `mcp-config.json`, CLI spawning and account UI.** Rejected: each
plugin would reimplement token storage, refresh, callback validation and account rendering,
producing inconsistent UI and a real risk of tokens entering config, logs or session history.
The host services keep one credential path and one UI.

**Putting vendor-specific connector logic in the host.** Rejected: vendor endpoints, CLI
commands, authorization hosts and status mapping belong to the connector package. The host only
provides mechanisms (managed MCP, bounded process runner, pinned skill cache, account UI).

**On-demand MCP tool loading for large connector tool sets.** Deferred: it would change the
native tool-list architecture and is not required to ship connectors. CRW still exposes all
tools of connected servers; large servers keep their prompt cost.

## Consequences

- Third-party services can ship as thin, pre-built App Plugins: an MCP connector is a manifest
  plus a few lines registering a hosted server; a CLI connector gets bounded execution, account
  operations, UI and runtime guidance from the host.
- Credentials stay in one place: OAuth grants in `mcp-connectors.json` (never sent to browsers,
  session logs or exports), CLI credentials in the vendor CLI. The host does not implement token
  revocation and sign-out deletes only local state.
- Connector servers are host-wide (every session) rather than a per-session selection; user
  servers with the same name still win. Failed/needs-auth managed servers are not injected into
  sessions until they hold a token, avoiding repeated failed connection attempts.
- OAuth callbacks use the Host loopback address, so remote web-host access cannot complete
  authorization (same limit as user MCP OAuth). Disabling a connector keeps its grant and removes
  its account UI; signing out requires enabling it again or deleting the record.
- Session MCP contribution changes and cross-host grant adoption are polled (250 ms batch /
  2 s settings sync), so the other host and live sessions react within those windows rather than
  instantly.
- The CLI route ships with four bundled connectors. `plugins/wecom` downloads a pinned,
  integrity-checked `@wecom/cli` platform package into the shared plugin data dir, installs
  the pinned upstream guide set through `ctx.upstreamSkills`, refreshes the skill contribution,
  and maps `wecom-cli auth show/init` to the host account operations. `plugins/feishu` downloads
  the pinned, integrity-checked `@larksuite/cli` package, runs its checksum-verified binary
  installer, contributes the packaged skill that indexes lark-cli's embedded guides, and maps
  `lark-cli config/auth` to app linking, sign-in, verification and sign-out. `plugins/dingtalk`
  downloads the pinned `dws` release archive and `dws-skills.zip` with exact size and SHA-256
  checks, extracts ZIP/tar.gz archives in-process, maps `dws auth` to sign-in/out, and lists
  its packaged entry skill over the extracted guides. `plugins/tencent-meeting` downloads the
  pinned `@tencentcloud/tmeet` package and the upstream `tmeet-skill` guide, then maps `tmeet
  auth` status/login/logout to account operations.
- The bundled CLI connector pins a vendor npm package and checks its SHA-512 integrity; a
  download failure leaves the account `unavailable` with a retry action, and the CLI itself
  still holds the login state shared with the user's terminal.
- Verification: targeted suites cover registry collisions/naming, OAuth options and cross-host
  sync, loopback account operations, process-runner limits and cancellation, archive
  rejection/digest vectors, runtime-context reconciliation and client account UX; the plugin API
  and manifest validators are part of the normal typecheck/test gates.

## Addendum (2026-12-29): bundled connectors are removable

The Plugin Center no longer treats `bundled` as remove-only-invisible: `PluginCard` keeps the `⋯` row menu and its Remove item, `PluginDetail` always renders the Remove button, and the Connectors pane's installed rows carry the same menu. The Host already allowed `DELETE /api/app-plugins/:id` for any record; only the client hid the affordance. Removal drops the plugin record and its shared desired entry. Bundled connectors are not default-installed, so they stay removed across restarts and reappear in the Connectors pane as an installable built-in catalog entry; the two default-installed plugins (`claude-plugins`, `memory`) are equally removable because the handled-once default marker suppresses reinstallation. `deleteData` removes the plugin's data and secrets, while OAuth grants in `mcp-connectors.json` and vendor CLI logins are kept (sign out first to drop a grant).
