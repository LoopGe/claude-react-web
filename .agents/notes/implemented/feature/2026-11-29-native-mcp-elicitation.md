# Agent Note: Native MCP elicitation (form + URL) and the Elicitation hooks

Status: implemented

## Problem

MCP elicitation — a server asking the user for structured input (`elicitation/create`, form mode)
or sending them to an OAuth/authorization page (url mode) — was wired end to end on the claude path
and absent on the native path.

The host half already existed: `ElicitationBroker.buildOnElicitation` parks the request in
`session.elicitationPending`, broadcasts it over the session channel, serves the REST snapshot,
resolves on `decideElicitation`, and resolves `{action:'cancel'}` when its signal aborts.
`SessionManager` binds that callback on every spawn path and hands it to either provider
(`CreateSessionOptions.onElicitation`). The client dialog (`src/components/ElicitationDialog.tsx`)
renders both modes, applies schema defaults, and resolves url mode on accept.

The native provider dropped `onElicitation` at the provider boundary and both MCP client
constructors (`connections.ts` local records incl. in-process `sdk` servers, `shared-record.ts`
shared stdio) used `capabilities: {}` with no `ElicitRequestSchema` handler. A server asking got
-32601 Method not found, and a well-behaved server never asked at all because the initialize
handshake did not declare the capability (`McpServer.elicitInput` throws "Client does not support
form/url elicitation"). The `Elicitation` / `ElicitationResult` hook events were listed but had no
native seam, so they never fired.

## Decision

The native MCP layer now implements the client half against the existing host chain.

### Wire mapping

`server/providers/native/mcp/elicitation.ts` owns the provider-neutral shapes and rules:

- `NativeMcpElicitationRequest` mirrors the SDK's `ElicitationRequest` (also the broker's input):
  `serverName/message/mode/url/elicitationId/requestedSchema/title/displayName/description`.
- `mapMcpElicitationRequest` binds the session-local server name, defaults an omitted `mode` to
  `form`, and lifts `params._meta['anthropic/permissionDisplay']` into the three header strings.
  A malformed params record degrades to an empty message instead of throwing.
- `normalizeMcpElicitationResult` accepts only the three MCP actions, keeps `content` for accept
  only, and turns anything malformed into `{action:'cancel'}`.
- `selectElicitationView` is the shared-connection attribution rule.

### Capability and handler

Both constructors declare `elicitation: { form: { applyDefaults: true }, url: {} }` before
`connect` (the server reads and caches client capabilities during the initialize handshake) and
register an `ElicitRequestSchema` handler:

- **Local records** advertise only when `NativeMcpConnectionsOptions.onElicitation` is present.
  The handler binds the record's server name and composes `AbortSignal.any([request.signal,
  rec.abort.signal])`.
- **Shared stdio records** advertise when the record was created by a session that supplied
  the callback (`SharedRegistry.acquire(config, { elicitation })`). The flag is fixed for the
  record's life; a handler-less later view inherits it and answers `cancel`. In production this
  is always on because the manager binds the callback on every spawn path.
- `notifications/elicitation/complete` is registered on the shared client and logged at debug
  level only.

### Shared routing

`SharedRecord` keeps a set of live `NativeMcpElicitationView`s, one per session view holding a
ref (`name`, the view's `AbortSignal`, an `inFlight()` counter, and `handle`).
`NativeMcpConnections.registerSharedView` registers on acquire / re-acquire and unregisters before
release; `call()` increments the view's counter around `record.callTool`.

`selectElicitationView` routes only when unambiguous: the sole view, or the sole view with an
in-flight call. Zero views, several idle views and several busy views all return `cancel` and log
`ambiguous attribution` — handing one session's auth prompt to another would be a security
failure, so ambiguity fails closed. `handleElicitation` composes
`AbortSignal.any([request, record generation abort, view abort])`, maps the target view's name,
and normalizes its answer.

### Session seam

`NativeProvider.createSession` creates the connections layer before `NativeSession`; a mutable
`core` closure bridges the cycle (a request can arrive only after a tool call). `NativeSession.handleMcpElicitation`:

1. Composes the turn / session abort signals and refuses an already-aborted request before asking
   (an aborted signal never fires its listener, so the broker would park an unanswerable dialog).
2. Dispatches `Elicitation` (`mcp_server_name`, `message`, `mode`, `url`, `elicitation_id`,
   `requested_schema`, `cwd = workingCwd`). A hook `action` short-circuits the dialog; a block
   result maps to `decline`.
3. Without a host callback, returns `cancel`; otherwise awaits `onElicitation(request, {signal,
   requestId})`. `null` (the SDK's out-of-band escape) becomes `cancel`; host values are
   normalized.
4. Dispatches `ElicitationResult` with the final action/content (no message/url/schema, matching
   the CLI input shape) and lets its `action`/`content` override the answer.

`HookDecision` carries the new neutral `elicitation?: { action?, content? }` field; the hook
engine folds it for both events, and `HooksPanel` no longer lists `Elicitation` /
`ElicitationResult` as events without a trigger (the stale `Notification` / `InstructionsLoaded`
entries, which do fire, were dropped in the same edit). `NativeSessionOptions.onElicitation` is
re-applied by the manager's respawn path, which already re-bound the callback for the claude
provider.

## Alternatives considered

- **Per-session stdio connections whenever elicitation is in play.** Removes the routing question,
  but reintroduces N×M child processes and duplicate OAuth state — the cost
  [shared MCP connections](../architecture/2026-11-18-native-mcp-sharing.md) removed.
- **Route ambiguity to the most recently active view.** Cheap and usually right, but under two
  concurrent calls it can hand one session's auth prompt to another; a wrong accept there is a
  real security bug, so ambiguity fails closed instead.
- **Reconnect a shared record when a handler-bearing view joins so it can upgrade its capability.**
  Correct on paper, but a reconnect tears down in-flight calls and the production path always has
  a handler; the declaration is fixed at handshake and a handler-less view answers `cancel`.
- **Decline all elicitations.** Honest but leaves OAuth-gated servers unusable on native.
- **Build a native-only elicitation UI path instead of reusing the broker.** Duplicates the pending
  map, WS frames, REST snapshot and decide route for no behavioral gain.

## Consequences

- Form and URL elicitation now work on native for local and shared MCP servers, including
  in-process `sdk` servers; hooks can answer programmatically or override the user's decision.
- Shared routing is a heuristic, not attribution: a server can see `cancel` where no user was
  asked when several sessions share one stdio child. It is logged and recoverable; cancel is
  already a legal server-side outcome.
- The capability is fixed at handshake. A record first acquired by a handler-less caller never
  advertises elicitation; no attempt is made to upgrade it mid-life.
- `cancel` replaces the CLI's "leave unanswered" escape for a host `null`; a tool that treats
  cancel as failure may surface an error the CLI would not have.
- URL completion is not surfaced: the dialog resolves on accept, and the completion notification
  only logs. A server that expects the client to wait for completion sees the accept early.
- Server-controlled `message` / header text / URL reach the UI through the existing dialog, the
  same as on the claude path; no URL scheme validation was added here.
- When the `Elicitation` hook answers or blocks the request, the dialog is skipped and
  `ElicitationResult` is NOT dispatched for that request. The current behavior is recorded here but
  not yet checked against the CLI's ordering for that path.
- The MCP call's own timeout aborts the call, not the pending prompt; the dialog stays until the
  user answers or the session/turn aborts. Binding each request to one call's signal is only
  unambiguous when that call is the sole in-flight one, so it is deliberately out of scope.

## Verification

- `mcp/elicitation.test.ts` pins the wire mapping (omitted mode, url + `_meta` header, malformed
  params), result normalization (content dropped for non-accept), and every routing case (sole
  view, sole busy view, several idle, several busy, no views).
- `mcp/connections.test.ts` drives a real in-memory `McpServer` whose tool calls `elicitInput`
  across form accept / url accept / decline, asserts the initialize capability gate rejects a
  handler-less client, and proves `closeAll` aborts a pending handler signal.
- `e2e-mcp.test.ts` goes through `SessionManager`: the host dialog appears in `listPendingElicitation`, `decideElicitation` returns the form content to the tool; a shared stdio record (fixture
  `--elicit`) routes to the calling session only; an `Elicitation` command hook answers with no
  dialog; an `ElicitationResult` hook overrides a user decline.
- `network` suites: `server/providers/native/mcp` + `hooks` (31 files, 562 tests) and the
  manager-level MCP suites are green; `npm run typecheck` and lint pass.

## Related

Sharing and its refcount/reconnect semantics: [native MCP sharing](../architecture/2026-11-18-native-mcp-sharing.md).
Server instructions already ride the system prompt: [native MCP server instructions](2026-11-29-native-mcp-server-instructions.md).
Hook event plumbing: [native hook remaining events](2026-11-29-native-hook-remaining-events.md).
