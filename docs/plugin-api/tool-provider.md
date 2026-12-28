# Tool Providers

A Tool Provider contributes an in-process MCP server to the agent. It is
declared in the manifest and registered from the service half; the host binds
each call to a session and enforces a lease.

## Manifest

```json
"contributes": {
  "toolServers": [
    { "id": "acme-tools", "title": "Acme tools", "defaultEnabled": true, "requiresCwd": true }
  ]
}
```

- `id` is a **global** MCP server name. Bundled plugins may keep a short name
  (`git-tools`, for FQN compatibility); third-party ids must be prefixed
  (`acme-tools`).
- `defaultEnabled` is the initial state. A per-session override
  (`ctx.session` / Settings) wins.
- `requiresCwd: true` means the server is not injected into a session without
  a workspace directory.

## Registration

> The import below is the unpublished SDK helper shape. Without the SDK
> package, write a plain `export default { activate(ctx) {…} }` and use the
> host-provided `ctx.tools.z` / raw object literals — see
> [zero-dependency.md](zero-dependency.md#translating-sdk-examples-in-the-other-docs).

```ts
import { definePlugin, defineTool, defineToolServer, ok, z } from '@claude-react-web/plugin-api'

export default definePlugin({
  activate(ctx) {
    ctx.tools.register('acme-tools', defineToolServer({
      tools: [
        defineTool({
          name: 'read_file',
          description: 'Read one workspace file.',
          input: { path: z.string() },
          annotations: { readOnlyHint: true },
          handler: async ({ path }, call) => ok(await call.workspace.read(path)),
        }),
      ],
    }))
  },
})
```

The host provides `ctx.tools.z` and `ctx.tools.defineTool`, so a bundled plugin
can be built with **no plugin-local node_modules** for the common case.
`defineToolServer` is an authoring helper exported by
`@claude-react-web/plugin-api` (import it at the top of the module, as in the
example above) — it is not part of `ctx.tools`.

## Per-call context

```ts
interface PluginToolContext {
  pluginId: string
  sessionId: string
  cwd: string | null
  toolCallId: string
  signal: AbortSignal
  git: SessionGitApi        // already bound to sessionId
  dialogs                   // host approval dialog, bound to this session + call signal
  workspace / storage / secrets / config / session / network / ai
}
```

`ctx.git` is bound; a handler must **not** construct its own cwd or call an
unscoped Git endpoint. Use `ctx.git.status()` etc. directly.

## Lease semantics (fail-closed)

- `register` returns a lease. `dispose()` releases it; deactivation releases
  every lease the plugin held.
- The registry re-checks the lease **on every call**. A disabled, uninstalled,
  or replaced plugin returns `{ isError: true }` even if a live session still
  holds the old `McpServer` object.
- A second registration of the same `serverId` throws.
- A registration for an id not declared in `contributes.toolServers` is
  rejected by the host.

## Tool result contract

Return `ok(value)` / `json(value)` / `fail(message)` from the SDK (or an MCP
`CallToolResult` directly). Handler exceptions are caught by the registry and
converted to `{ isError: true }`; they never crash the session.

### Image results (plugin API 2.4+)

A result's `content` array accepts standard MCP image blocks alongside text
blocks, in any interleaved order:

```ts
handler: async (_args, ctx) => {
  const png = await capturePng(ctx) // Buffer
  return {
    content: [
      { type: 'text', text: 'Captured the main window.' },
      { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
    ],
  }
}
```

- The host validates the bytes (JPEG, PNG, GIF or WebP; at most 5 MiB and
  8000 px per side), stores them in the content-addressed image store, and
  saves a durable reference in the session log — never the base64 payload.
- The model receives real image blocks on the following request, and the tool
  card renders the image (with a viewer) both live and on history replay.
- Limits per tool result: at most 8 image blocks and 20 MiB decoded total.
  An invalid, corrupt or oversized image fails the whole tool call with an
  actionable error and releases any images already ingested for that call.
- A repeated image (same bytes already in the conversation) is replaced with a
  short text note instead of being re-sent.
- `isError: true` results keep the text-only error path; images on an error
  result are not ingested.
- The host does not resize images: downscale or re-encode in the plugin before
  returning anything over the limits.

### Approval dialogs (plugin API 2.5+)

A plugin can ask the user to approve an action through the host's blocking
approval dialog. The manifest must declare the `ui.dialogs` permission.

```ts
handler: async (args, ctx) => {
  const result = await ctx.dialogs.approve({
    title: { en: 'Allow control of Notepad?', zh: '允许控制记事本吗？' },
    detail: 'Read, capture, and control this application.',
    warning: 'The assistant can operate this app in the background.',
    subject: {
      name: 'Notepad',
      detail: 'C:\\Windows\\notepad.exe',
      icon: 'data:image/png;base64,iVBORw0KGgo…', // optional, ≤ 96 KiB
    },
    remember: true,
  })
  if (result.outcome !== 'approved') return fail('User denied access.')
  // result.remember === true when the user picked "Always allow".
  return ok('…')
}
```

The service half calls `ctx.dialogs.approve(sessionId, request, { signal })`.

- The host renders the dialog on the session's pending-question channel: it
  appears like an AskUserQuestion overlay, counts toward pending badges, fires
  the same desktop notification, blocks the composer, and is independent of
  the session permission mode.
- `title` carries the question; `detail`, `warning`, `subject` and `remember`
  are optional. `title`, `detail` and `warning` accept plain strings or locale
  maps (`{ en, zh }`) resolved on the client; `subject` fields are plain
  strings (its optional `icon` is a small `data:image/...;base64,...` URL and
  falls back to a generic glyph when absent or unreadable). The four action
  labels are host-owned translations.
- `remember: true` offers "Always allow" / "Always deny"; the result's
  `remember` flag reports which the user chose. When `remember` is omitted or
  false only the session/request decisions are offered.
- Outcomes: `{ outcome: 'approved' | 'denied', remember }`, `cancelled`
  (dialog closed, tool call aborted, session unloaded or a malformed answer),
  and `unavailable` (the session has no live interactive surface). Free text
  and dismissed dialogs never return `approved`. The plugin owns the meaning
  and persistence of the decision; the host only renders and answers.
- Cancellation is wired to the calling tool's abort signal (combined with an
  optional `api.signal`). A session close/termination resolves `cancelled` or
  `unavailable`, never a grant.

## Diagnostics

`GET /api/tool-servers` returns every registered server with:

```json
{
  "id": "git-tools",
  "pluginId": "git-tools.claude-react-web",
  "source": "bundled",
  "title": "Git tools",
  "defaultEnabled": true,
  "requiresCwd": true,
  "active": true,
  "tools": [{ "name": "git_status", "readOnly": true, "destructive": false }]
}
```

The Plugin Center's **Tool servers** pane shows this list, grouped by source
plugin, including a server that is declared but currently unregistered
(plugin disabled / activation failed). This is the first place to look when
the model reports `mcp__acme-tools__*` missing.
