# Agent Note: Phase H closes — one tool-server registry, one Git client package

Status: implemented

## Problem

Updated 2026-12-08: the git-panel plugin itself was removed in favour of the
built-in Git page — see
[built-in Git page](2026-12-08-builtin-git-page.md). The published
`@claude-react-web/plugin-client` package and the single tool-server registry
remain.

Phase H of the Git/plugin work left three loose ends recorded in the
[Git capability spec](../../../../docs/superpowers/specs/2026-12-02-git-capability-tool-provider-design.md):

1. the git-panel plugin still carried its own HTTP types and fetch wrapper even
   though `@claude-react-web/plugin-client` shipped;
2. `FirstPartyToolRegistry` still existed beside the generic
   `ToolServerRegistry`, so session injection, the permission-broker exemption,
   the git-snapshot mutating set and the tool-server listings each had two
   sources;
3. the first-party tool switches lived in Settings' MCP tab (per session) and
   the global settings modal, not in the Plugin Center where every other
   tool-server control belongs.

## Decision

**git-panel consumes the published client.** `plugins/git-panel/src/client.ts`
now imports `createGitClient` / `watchGitSnapshots` and the wire types from
`@claude-react-web/plugin-client`; its hand-rolled `request()` and duplicated
interfaces are gone. Resolution is build-time only: the plugin's esbuild script
aliases the package to `packages/plugin-client/src/index.ts`, `vitest.config.ts`
mirrors the alias for tests that import the plugin source, and the root
`tsconfig.json` paths map it for typecheck. `dist/client.mjs` stays a
self-contained committed bundle. Rebuilding the plugin therefore requires the
host repo (the marketplace distribution ships only the built bundle).

**One registry.** `ToolServerRegistry` is the only in-process tool-server
registry. The host's built-ins (`skills-tools`, `mcp-tools`,
`marketplace-tools`, plus the dev-only `history-tools` / `appdebug`) register
through `server/tool-servers/builtin-servers.ts` under the synthetic
`HOST_TOOL_PLUGIN_ID = 'claude-react-web'` (`source: 'bundled'`), exactly like
a plugin's `ctx.tools.register`. Their tools are `PluginToolDefinition`s built
with a `pluginTool()` helper, so the calling session's cwd/session id arrives
per call in `PluginToolContext` instead of being bound at build time. The
context comes from `createHostServices` with the full permission catalog (the
host is the trusted process; `network.fetch`'s empty host list is inert —
documented in `builtin-servers.ts`, and any future built-in that needs network
access must widen it deliberately). `FirstPartyToolRegistry` is deleted;
`session-manager-mcp.ts` injects from the single registry, the
permission-broker / git-broadcast FQN sets read one registry, and the
`/first-party-tools` alias is deleted (no consumer left once the Settings
cards moved). The host-tool context assembly is one helper
(`runtime-v2/host-tool-context.ts`) shared by the plugin pool and the host
built-ins.

**The switches move to the Plugin Center.** The session Settings panel and the
global settings modal no longer render first-party tool cards. The Plugin
Center's global Tool servers pane and each plugin detail render a switch per
server, grouped by owner with host built-ins under a localized "Built-in"
heading (a server's `title`/`description` are `LocalizedText` and resolve
through `useLocalizedText`). The switch edits the GLOBAL default
(`config.firstPartyTools`), and the write is deliberately conservative: the
map is read once per open (a failed read surfaces and hides the switches — a
write never starts from an unread map), only one write is in flight at a time
(the write carries the whole map), and after a successful PUT the page
re-reads `/config` before updating the rows, then calls `onConfigChanged` so
App's `globalPrefs` refetch keeps the new-session dialog's creation-time
overrides in sync.

**Cleanup.** The dead `useGitWrite` hook is deleted, along with the retired
panel-only `useGitLog` / `useGitBranches` / `useGitStashes` /
`useGitCommitFiles` / `useGitCommitDiffFile` / `useCachedCommitFiles` hooks
(the plugin owns that UI and its own client; only the status/diff hook
families remain in `src/hooks/useGitStatus.ts`). AGENTS.md's stale "hooks
remain" and legacy `/api/git` route sentences, the `shared/first-party.ts`
readOnly/listing comments, and the Plugin Center refactor plan's status are
updated.

## Alternatives considered

**Migrate the config servers into app plugins.** The architecturally pure
answer (every tool server is a plugin contribution), but `skills-tools` /
`mcp-tools` / `marketplace-tools` need host services the public plugin API does
not expose (skill stores + reload, the MCP config store with session attach,
mp-ops). Doing it properly means designing new public plugin API surface —
a feature, not a cleanup. The host-owned registration path keeps one registry
without inventing API.

**Keep the legacy per-session switches in Settings.** Contradicts the spec and
leaves two tool-server control surfaces. The moved switch is the global default
(the surface where global defaults belong); per-session overrides remain
available at session creation and through the session API.

**Extend the generic registry with an explicit `mutatesWorktree` flag.** It
would preserve the old git-broadcast membership exactly. The conflation
(`readOnlyHint !== true` = mutating) only costs an extra debounced git-status
computation after a write tool result; the flag is real API surface for a cost
no user sees. Recorded here as the accepted difference.

## Consequences

- One registration/injection/FQN path; a plugin that declares a server id
  colliding with a host built-in now fails activation (single-registry
  duplicate guard) instead of being silently skipped at injection. No
  production collision exists.
- The mutating set now includes mcp/marketplace/appdebug non-read-only tools
  (extra debounced git-snapshot broadcasts after those tool results); the
  read-only exemption is unchanged.
- Non-JSON error bodies in the git-panel now surface the client package's
  English fallback instead of the plugin's translated string;
  `error.requestFailed` is unused (kept in the dictionaries).
- Live per-session tool toggling is no longer in Settings; creation-time
  overrides and `POST /sessions/:id/tools/:name/toggle` remain.
- `builtin-servers.ts` imports `HOST_TOOL_PLUGIN_ID` from
  `shared/first-party.ts`; the client's "Built-in" grouping reads the same
  constant.
- Gates: typecheck (six tsconfigs), lint, agent-notes, and the targeted
  suites (Plugin Center / Settings / git-panel / tool servers / session
  manager / permission broker / git broadcast / i18n copy) are green; the
  relocated switch is pinned on both the global tab and a plugin detail
  (including `onConfigChanged`). The full suite's remaining failures are the
  known Windows environment class (win32 tree-kill timing, Git Bash path
  mangling in hook commands, temp-dir EBUSY, a POSIX-vs-Windows path assertion
  in the worktree tool test) in files this change does not touch.

## Related

- [Git capability tool provider spec](../../../../docs/superpowers/specs/2026-12-02-git-capability-tool-provider-design.md) — Phase H definition and the implementation record appended here.
- [App plugin status projection](2026-11-10-app-plugin-status-projection.md) — the plugin status surface the built-ins now share.
- [Plugin Center UI refactor plan](../../../../docs/superpowers/plans/2026-12-03-plugin-center-ui-refactor.md) — now marked implemented.