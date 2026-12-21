# Connectors

A **connector** is an ordinary App Plugin (manifest v2, pre-built ESM, no install script) that
declares `contributes.connector` and registers one host-managed integration at activation:

- `ctx.mcpServers` — a host-managed global MCP server with OAuth (Linear, Notion, Tencent Docs).
- `ctx.cliAccounts` — a vendor CLI and its account operations (Feishu, DingTalk, …).
- `ctx.upstreamSkills` — a pinned upstream skill set downloaded and verified by the host.

The plugin supplies only the service declaration and its vendor-specific command/status
mapping. The host owns OAuth, connection status, account operations, authorization page
validation, the Plugin Center account UI, and the model-visible context. Connector plugins do
not write the user's `mcp-config.json` and do not render browser code (an optional
settingsPage is fine).

## Manifest

```json
{
  "engines": { "pluginApi": "^2.5.0" },
  "runtime": { "service": "dist/service.mjs" },
  "permissions": [
    { "permission": "mcp.register", "params": { "servers": ["linear"], "purpose": "Connect Linear" } }
  ],
  "contributes": {
    "connector": {
      "kind": "mcp",
      "title": { "en": "Linear", "zh": "Linear" },
      "description": { "en": "Connect Linear issues and projects.", "zh": "连接 Linear 的议题与项目。" },
      "icon": "icon.svg"
    }
  }
}
```

- `kind`: `mcp` or `cli`. `mcp` requires `mcp.register`; `cli` requires `process.execute`.
  A plugin may declare at most one connector (and therefore at most one account).
- `title` / `description` are optional `LocalizedText`; omitted values fall back to the
  manifest's `name` / `description`.
- `icon` is a relative path under the plugin directory (served by the plugin asset route; the
  catalog serves it through the marketplace asset route before installation). The Connectors
  pane falls back to the manifest's top-level `icon` when this field is omitted.
- `title` / `description` / `icon` are static metadata: they are readable from the marketplace
  catalog before installation.

### Permissions

| Permission | Params | Meaning |
| --- | --- | --- |
| `mcp.register` | `{ servers?: string[], purpose?: string }` | Register a host-managed MCP server and start its OAuth flow |
| `process.execute` | `{ programs?: string[]; purpose?: string }` | Run a vendor CLI through the host-managed runner |
| `skills.upstream` | `{ repositories?: string[]; purpose?: string }` | Download and publish a pinned upstream skill set |

Omitting the list is a broad grant. Giving a list restricts registration to those entries;
`servers` names must match `/^[a-z][a-z0-9-]{0,31}$/`, `programs` are bare program names, and
`repositories` are `owner/repo`. Registration outside the granted list is refused. Like every
App Plugin permission, these are consent UX + Host API gates, not a sandbox.

## `ctx.mcpServers` — managed MCP servers

```ts
export function activate(ctx: PluginCtx) {
  ctx.mcpServers.register({
    server: 'linear',
    transport: { type: 'http', url: 'https://mcp.linear.app/mcp' },
    oauth: { credentialKey: 'mcp-client/linear' },
    title: { en: 'Linear', zh: 'Linear' },
  })
}
```

```ts
interface ManagedMcpServerEntry {
  server: string                         // /^[a-z][a-z0-9-]{0,31}$/ — stable tool prefix & credential key seed
  transport: { type: 'http' | 'sse'; url: string }
  oauth?: {
    credentialKey?: string               // default `mcp-client/<server>`; survives reinstall
    scopes?: string[]                    // space-joined fallback when the server advertises none
    clientId?: string                    // fixed client id; skips dynamic client registration
  }
  headers?: Record<string, string>       // static headers (never long-lived tokens)
  title?: LocalizedText
}
```

- Only remote transports are accepted (`http` / `sse`); local processes belong to the CLI route
  or the user's own MCP configuration.
- `server` may not collide with a user server in `mcp-config.json`, another managed server, or
  an in-process tool server; a reused credential key is refused too.
- **OAuth**: the host runs discovery, PKCE, dynamic client registration (unless `clientId` is
  fixed), token exchange and refresh, and persists state in
  `<stateDir>/mcp-connectors.json` (0600, shared cross-host lock). The callback is
  `/api/connectors/oauth/callback?server=<name>`. Tokens never reach the browser, session logs
  or `mcp-config.json`.
- **Status**: `pending | connected | needs-auth | failed | disabled`. The account section shows
  `needs-auth` as disconnected, `connected` with Reconnect / Sign out, and `failed` as
  unavailable with Retry. Status is host-level and separate from each session's MCP connection.
- **Session injection**: a core session-contribution source publishes every usable managed
  server to every native session (`mcp__<server>__*` tools); sessions do not need to select it
  and `session.mcpServerNames` is unchanged. A user server with the same name wins. Disabling
  the plugin removes the server from live sessions.
- **Model guidance**: the host adds a durable runtime-context entry naming the connector and
  reminding the model to call it the `<Name>` plugin rather than MCP.
- **Lifecycle**: the registration is bound to plugin activation. Disabling/uninstalling removes
  the server and its account, while the stored grant is kept so reinstalling reuses it. Sign out
  removes tokens/verifier/state but keeps the dynamic client registration and discovery state.
- **Cross-host**: the shared credential file is polled every 2 s; a grant written by the other
  host is adopted, re-probed, and live sessions reconnect. A remote sign-out withdraws the
  server.

The returned handle exposes `serverName`, `snapshot()`, `observe(listener)`, `check()`,
`retry()`, and `dispose()`. The Plugin Center account UI drives connect/sign-out/retry through
the same host registry.

## `ctx.cliAccounts` — vendor CLI accounts

```ts
const handle = ctx.cliAccounts.register<AccountState, 'check' | 'sign-in'>({
  name: 'acme',
  cli: { product: 'Acme', program: 'acme-cli', executable: () => executablePath, scripts: true },
  prepare: {
    phase: 'downloading',
    unprepared: { state: 'not-installed' },
    ready: () => existsSync(executablePath),
    run: async (signal) => { /* download the pinned vendor CLI */ },
  },
  account: { state: 'unchecked' },
  check: 'check',
  cancellable: ['downloading', 'sign-in'],
  authorizationHosts: ['auth.acme.example'],
  operations: () => ['check', 'sign-in'] as const,
  copy: { title: { en: 'Acme account', zh: 'Acme 账号' } },
  present: (account) => /* ConnectorAccountDisplay */,
  async perform(kind, control, signal) { /* run + parse CLI output */ },
})
```

- `cli.executable` must resolve to an absolute path; the host never searches `PATH` and runs
  without a shell. At most one operation runs per registration; the Host owns it across page
  navigation.
- `prepare` runs before `check` while `ready()` is false and is cancellable when its `phase` is
  listed in `cancellable`. A failed prepare marks the account `unprepared`.
- `control.run(command, args, { awaitsUser?, onLine? })` runs once through the bounded runner
  and returns `{ exitCode, stdout, stderr }` to `perform` only. `command` is the diagnostic
  label. Default timeout is `connectorCliTimeoutMs` (30 s); `awaitsUser` commands get the fixed
  10-minute deadline. stdout is capped at 1 MiB, stderr keeps the last 4 KiB, and timeout /
  abort / overflow kill the process tree and report `exit null`. Lines end on `\n`, `\r\n`, or
  `\r`.
- `control.stage(phase)` updates the operation phase; `control.offer(url)` accepts only HTTPS
  URLs on `authorizationHosts` (or their subdomains; hosts are normalised to lowercase ASCII /
  punycode); `control.publish(account)` replaces the account state.
- Failures shown to the UI contain only plugin copy plus diagnostics such as
  `['auth-status', 'exit 3']`. Raw CLI output and thrown exception messages are never logged or
  forwarded (they may contain credentials).
- When the CLI is ready, the host adds a runtime-context entry telling the model its absolute
  path (and, with `cli.scripts`, the `PATH="<dir>:$PATH"` prefix for skill scripts). Set
  `scripts: true` only when scripts in the skill invoke the CLI by name. The text is stable and
  does not change with login state.
- CRW stores only the account state the plugin publishes; vendor credentials stay with the
  vendor CLI (`~/.lark-cli`, `~/.dws`, the OS keychain, …) and are shared with the user's
  terminal.
- The handle exposes `snapshot()`, `publish(account)`, `refresh()` (one background check), and
  `dispose()`. A background check starts at registration.

## `ctx.upstreamSkills` — pinned upstream skills

```ts
const handle = ctx.upstreamSkills.register({
  name: 'acme',
  entry: fileURLToPath(new URL('../skills/acme/SKILL.md', import.meta.url)),
  set: {
    repository: 'vendor/acme',
    commit: '40-or-64-char-lowercase-sha',
    directory: 'skills',
    exclude: ['skills/acme/private.md'], // relative to the directory or repository root
    license: 'LICENSE',
    bytes: 2_000_000,
    sha256: '<digest>',
  },
})
```

- The entry `SKILL.md` stays in the plugin package; its frontmatter must declare `name` and
  `description`. Once the upstream files are installed, `handle.entrySkill()` returns a
  `scope: 'plugin'` record with `baseDir` set to the published directory (the host renders
  `Base directory for this skill: <baseDir>` instead of `dirname(path)`).
- The host downloads `<prefix>/<repository>/tar.gz/<commit>` from the configured
  `connectorUpstreamSkillUrls` prefixes (HTTPS, safe DNS, no credentials/query, per-prefix
  timeout), verifies the archive in memory, and atomically publishes it under
  `<stateDir>/app-plugins/data/<pluginId>/upstream-skills/<name>/skills-<digest16>/`.
  Old `skills-*` siblings are pruned once the current pin is in place.
- The digest is computed over the kept files sorted by path: `path`, NUL, byte length, NUL,
  content bytes (no trailing NUL), SHA-256 hex. Structural violations are rejected, never
  degraded: unsafe paths, entries outside one top-level directory, links, duplicate kept
  paths, kept bytes over `bytes`, a missing license file, or a digest mismatch.
- `skillsDir` overrides the cache with a prepared local directory (no download); it must be a
  directory when registering and when `install()` runs.
- `handle.install(signal?)` shares one in-flight download among callers; aborting any caller
  stops that download. `handle.installed()` / `entrySkill()` are how a contribution source
  lists the skill once ready. Declare `contributes.contributionSources` with `kinds: ['skill']`
  and return the entry skill from that source; call `ctx.contributions.refresh()` after
  `install()` publishes the directory so session skill catalogs update.

## Host-rendered account UI and transport

The host renders the connector's account from the shared `ConnectorAccountView` contract:

- Plugin Center card badge while the plugin is enabled.
- A `ConnectorAccountSection` at the top of the plugin detail page (status, detail, buttons,
  confirm dialog, failed operation copy + diagnostics).
- An activation banner when an enabled connector is disconnected and the view supplies
  `activation`. `copy.activation` can override the banner title, body and connect label.
- A confirmation dialog when a button supplies `confirm` (shown as the dialog body) or starts
  `sign-out` (which always asks first).
- The **Connectors** tab (installed connector plugins + uninstalled marketplace connectors);
  rows show `contributes.connector.icon` (or the manifest's top-level `icon`) when present,
  served from the plugin asset route for installed plugins and from
  `/api/app-plugins/marketplaces/:id/plugins/:name/assets/*` for uninstalled catalog entries.
- Browser-local success/failure toasts for an operation started in this browser; the
  authorization page opens once per operation, after the host validates it and the client
  re-checks HTTPS or loopback HTTP without credentials.

REST (mounted under `/api/connector-accounts`, behind the same request guard as every API):

- `GET /` → `{ accounts: ConnectorAccountClientEntry[] }`
- `POST /:key/operations` `{ operation }` → `{ operationId }`
- `POST /:key/operations/:operationId/cancel` → `{ cancelled: boolean }`

WS frames (snapshot on connect + per-account changes; never in session history):

- `connector-accounts-snapshot { accounts }`
- `connector-account-changed { account }`

`ConnectorAccountClientEntry` carries `key` (`mcp:<server>` / `cli:<name>`), `pluginId`,
`phase`, optional `title` / `hint`, `buttons`, optional `activation`, latest `operation`, and
`updatedAt`. All plugin copy is `LocalizedText`; shared lifecycle wording comes from the
client dictionaries (`en` / `zh`).

## Reference implementations

- `plugins/linear`, `plugins/notion`, `plugins/tencent-docs` — minimal MCP connectors using
  `ctx.mcpServers.register`.
- `plugins/wecom` — CLI connector using `ctx.cliAccounts`, `ctx.upstreamSkills`, a packaged
  skill contribution source, and a pinned integrity-checked vendor CLI download.
- `plugins/feishu` — CLI connector using `ctx.cliAccounts`, a packaged skill contribution
  source, and a pinned `@larksuite/cli` package whose checksum-verified installer fetches the
  platform binary.
- `plugins/dingtalk` — CLI connector with a pinned `dws` release + guide archive download,
  in-process ZIP/tar.gz extraction, and sign-in/sign-out operations.
- `plugins/tencent-meeting` — CLI connector using `ctx.cliAccounts`, `ctx.upstreamSkills`, and
  a pinned `@tencentcloud/tmeet` package.
- Fixture connector tests: `server/mcp/managed-registry.test.ts`,
  `server/connector-accounts/mcp-account.test.ts`, `server/connector-cli/service.test.ts`,
  `server/upstream-skills/service.test.ts`, and
  `server/app-plugins/runtime-v2/manager-integration.test.ts`.
