# Agent Note: First-party tool servers off the SDK — local in-process MCP hosting

Status: implemented

## Problem

The first-party tool servers (`server/sdk-tools/`) were the LAST runtime
imports of `@anthropic-ai/claude-agent-sdk` outside the claude provider:
`tool()` in seven server files and `createSdkMcpServer()` in the registry and
`app-tools.ts`. Every other host import of the package is type-only. Phase 1
of the [native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
removes these so the SDK package has no runtime consumer left once the claude
provider is deleted.

## Decision

`server/sdk-tools/inprocess-server.ts` hosts the servers on the repo's own
`@modelcontextprotocol/sdk` dependency (1.29, whose `zod-compat` accepts zod4
raw shapes natively — the SDK's zod4→zod3 conversion shim is unnecessary):

- `tool(name, description, inputSchema, handler, opts?)` — a pure data
  builder mirroring the SDK helper's shape (annotations included; the
  unused `searchHint`/`alwaysLoad` options are not reproduced).
- `createInProcessMcpServer({ name, version?, tools })` — constructs an
  `McpServer` (`capabilities: { tools: {} }`) and `registerTool`s each
  definition; a duplicate name throws registerTool's own guard, which the
  registry's `injectAll` already reports as a per-server build failure.
- The returned config keeps the **`type: 'sdk'` discriminator both consumers
  already read**: the claude SDK's `connectSdkMcpServer` checks
  `type === 'sdk' && 'instance' in config` structurally (no `instanceof`)
  and calls `instance.connect(transport)` — standard MCP, so a foreign-copy
  `McpServer` instance is accepted unchanged; native's connection manager
  consumes the same structural `NativeMcpServerInstance` interface. Neither
  provider needed a change.
- `InProcessToolDefinition<Schema>` in `types.ts` replaces
  `SdkMcpToolDefinition` (zod v4 raw shape; the handler receives the PARSED
  output, `extra: unknown`). The seven server files and the registry swap
  imports only — tool names, descriptions, schemas, annotations and handlers
  are byte-identical.

The `sdk-tools` directory name stays until the removal's Phase 4 (renaming
it now would churn every importer for no behavior).

## Alternatives considered

- **Keep the SDK pair until the provider deletion (Phase 4).** Rejected: it
  is the last runtime dependency and nothing about it needs the provider
  gone first; removing it early shrinks the Phase 4 diff and lets the
  neutrality pin guard the surface from here on.
- **Reproduce the SDK's zod4→zod3 conversion and schema gate.** Rejected:
  the repo's MCP SDK version handles zod4 natively; the conversion shim
  exists only because the SDK bundles an older zod3-based MCP copy.
- **Rename `sdk-tools/` to a SDK-free name now.** Deferred to Phase 4: the
  rename touches bootstrap, routes, permission-broker, git-broadcast and
  session-manager-mcp imports — bounded churn that belongs with the deletion
  pass, not this behavior-preserving swap.

## Consequences

The SDK package is now a runtime dependency of the claude provider alone.
What the swap knowingly gives up:

- **The SDK's per-tool schema grace.** `createSdkMcpServer` wrapped each
  registered tool's `enabled` getter with a lazy JSON-schema conversion
  check: an unconvertible schema excluded THAT tool from `tools/list` with a
  `process.emitWarning` (`CLAUDE_SDK_MCP_TOOL_SCHEMA_UNCONVERTIBLE`), others
  unaffected. MCP 1.29 converts inline in the list handler, so an
  unconvertible schema fails the whole `tools/list` loudly. Accepted: the
  registry's schemas are code-registered and reviewed (all simple zod), and
  a loud failure fits the repo's no-silent-absorption rule better than a
  silently missing tool.
- **Unused hosting options.** The SDK's per-server `timeout`,
  `alwaysLoad` and `instructions` options are not reproduced — the registry
  passes none of them.

The `type: 'sdk'` literal is now app-owned vocabulary (both consumers read
it structurally); Phase 2's type internalization owns the rest of the shape.

## Testing

- `server/sdk-tools/neutrality.test.ts` — structural pin: no production file
  in the directory imports the agent SDK, value OR type-only (TypeScript AST
  scan, the native vocabulary pin's idiom).
- `server/sdk-tools/inprocess-server.test.ts` — behavior through a REAL MCP
  client over `InMemoryTransport`: the sdk-discriminated config shape;
  `tools/list` metadata (description, `readOnlyHint`, JSON input schema);
  zod defaults applied before the handler runs; invalid arguments rejected
  as an `isError` result without invoking the handler; duplicate tool names
  throw.
- `registry.test.ts` keeps pinning the registry behavior (FQN sets,
  injection gating, per-server failure containment, static listing) against
  the swapped types; the full `npm run test` suite and all five typecheck
  projects pass.

## Related

- [Native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
  — the plan this is Phase 1 of.
- [Provider seam neutralization](2026-11-18-provider-seam-neutralization.md)
  — the neutrality-pin discipline this directory's pin mirrors.
