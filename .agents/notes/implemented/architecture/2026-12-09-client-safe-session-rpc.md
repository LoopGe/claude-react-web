# Agent Note: Client-safe session RPC for App Plugins

Status: implemented

## Problem

A runtime-v2 client panel often needs to read data owned by its own service
half (analysis state, caches, session-scoped registries). The only existing
client-to-server path was `host.executeCommand()`, but a command's result is a
host-rendered UI contract — notification, popover, dialog. A panel polling for
data through it would fire toasts or popovers as a side effect, and there was
no client-safe way to name a session-scoped command invocation. Calling
arbitrary session endpoints was explicitly not client-safe.

The first consumer is the Android Trace panel, which reads the same
`TraceService` the agent's tools use.

## Decision

A command may opt into the client-safe bridge with `clientData: true` in its
manifest contribution (plugin API 2.3.0). The host adds one route:

```
POST /api/app-plugins/:pluginId/sessions/:sessionId/rpc
body: { op: string, params?: unknown }
```

The route resolves the plugin record, requires it enabled and not in a terminal
runtime state, requires a declared `<pluginId>.rpc` command with
`clientData: true`, and resolves a real session with a non-empty cwd through
`AppPluginManager.getSessionContext()`. It builds a `SessionCommandContext`
plus `op`/`params` and calls the normal `executeCommand` path.

The handler must return a notification whose content is
`{ kind: 'text', text }` holding JSON. The route parses that text and answers
`{ ok: true, data }`; it never routes the result through the host's
toast/popover/dialog renderer. Failures use the shared shape
`{ ok: false, error: { code, message } }` with a typed status: 404 unknown
plugin/session, 409 plugin not active, 403 no `clientData` command, 400/415
invalid request, 413 request over 64 KiB, 422 handler failure, 502 non-text or
non-JSON result or a response over 2 MiB.

The client host API gains
`sessionRpc(sessionId, op, params): Promise<unknown>`, which throws a
`SessionRpcError` carrying the server's `code` and HTTP `status`.

An enabled but lazily inactive plugin is routable: the invocation activates
the in-process runtime like any command. Only disabled/quarantined/
permission-required/incompatible/corrupted states are 409.

## Contract boundaries

- This is a DATA path, not a UI path. A panel that needs a toast or dialog
  still uses `executeCommand`.
- The route is plugin-scoped by path and session-scoped by cwd; it is not a
  general session proxy. A plugin that wants broader session access needs a
  separate documented client-safe endpoint.
- Plugins remain trusted local code. The route narrows reach and caps sizes;
  it is not a sandbox.
- The JSON-in-text unwrapping is the one contract quirk: if the host ever
  renders client-initiated command results or changes the result shape,
  migrate the bridge to a typed `data` result rather than teaching the host to
  ignore its own UI.

## Alternatives considered

**JSON in an `executeCommand` result, no new route.** Less host code, but it
abuses a host-rendered result contract and has no official client-safe status;
a future renderer change would turn every poll into a toast. Rejected.

**A trace-specific host route with a host-owned trace service.** A cleaner
path name, but the engine and state live in the plugin; the host would either
duplicate trace state or need the same plugin bridge anyway. Rejected in favor
of a plugin-scoped route that names no specific plugin.

**Let panels call session endpoints directly.** Simplest on paper, but there
is no client-safe authorization story for arbitrary session reads, and the
existing endpoints are shaped for the app's own UI. Rejected.

## Consequences

A plugin panel can now read its own session-scoped data without a host UI side
effect, and the agent's tools and the panel share one service instance. The
host gains a route that widens what a trusted plugin client can reach; the
`clientData` opt-in, session/cwd binding, size caps, and tests keep that reach
explicit. The Android Trace plugin is the first consumer; its M1 validation
exercises the route over real HTTP and a real browser panel.

## Related

- [Android Trace plugin plan](../../../../docs/superpowers/plans/2026-12-08-android-trace-plugin.md)
- [Android Trace M1 validation](../../../../local-plugins/android-trace/M1-VALIDATION.md)