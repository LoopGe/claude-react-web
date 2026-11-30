# Agent Note: Host vocabulary internalized — vendored SDK type surface

Status: implemented

## Problem

The [provider seam neutralization](2026-11-18-provider-seam-neutralization.md)
deliberately chose option C: the host stays SDK-shaped while only native's
core is neutral. The residual was ~29 production files outside the claude
provider importing `@anthropic-ai/claude-agent-sdk` type-only (the
`SDKMessage` union hub `agent-message.ts`, `Options`, permissions, MCP config
shapes, elicitation/dialog callbacks, spawn types). Phase 2 (route a) of the
[native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
internalizes that surface so the package can drop out with the provider in
Phase 4 — without changing a single wire or disk shape.

## Decision

`shared/sdk-shapes/` holds the vendored transitive closure of the consumed
type surface, extracted VERBATIM (JSDoc included) by
`scripts/vendor-sdk-types.mjs`:

- `agent-sdk.ts` — 176 declarations from `sdk.d.ts`
  (`@anthropic-ai/claude-agent-sdk@0.3.311`): the full `SDKMessage` union,
  `Options`/`Settings` and their closure (hooks, sandbox, spawn), permissions,
  MCP configs, elicitation/dialogs, `SlashCommand`, `AgentDefinition`, …
- `api-messages.ts` — 150 declarations from `@anthropic-ai/sdk@0.93.0`'s
  resources type files: the API shapes the SDK union embeds (`BetaMessage`,
  `BetaRawMessageStreamEvent`, `BetaUsage`, `MessageParam` and their closure).
  Vendoring these too keeps the dependency count at ZERO added packages.
- `index.ts` — the barrel consumers import from. Type NAMES are unchanged;
  every consumer edit is an import-path swap (the codemod also normalized
  inline `type` modifiers to `import type`, and two inline
  `import('…sdk').SDKCompactBoundaryMessage` type references in
  session-manager became a named vendored import).

The extraction is a TypeScript-AST BFS over type-position references from the
enumerated host-consumed seeds, handling ambient consts (zod schemas),
declaration-space namespace merges, `export *` chains and namespace-qualified
references (rewritten to bare members in the flat bucket). External imports
are preserved as type-only: `@modelcontextprotocol/sdk`, `zod/v4`, node
builtins. The script stays in `scripts/` for provenance diffs against a future
SDK pin — not for casual re-syncs.

**The one documented normalization:** the SDK's `d.ts` was generated against
an older zod4 exposing `z.ZodPreprocess<Inner>`; the installed zod (4.3.6)
models preprocess as `ZodPipe<ZodTransform, Inner>`. A local alias reproduces
the old name with identical OUTPUT inference — the only consumer is
`SandboxSettings = z.infer<ReturnType<typeof SandboxSettingsSchema>>`, which
reads output alone.

**The claude provider is unchanged.** It keeps importing the real SDK; its
values flow into vendored-typed host slots through TypeScript's structural
typing, so `tsc` proves shape equivalence at every boundary assignment — a
drifted vendored copy fails typecheck where the provider hands values over.

`shared/sdk-shapes` is eslint-ignored (verbatim third-party declarations, the
fixtures/plugins category).

## Alternatives considered

- **Keep the SDK as a devDependency for its types.** Rejected in the removal
  plan and here: every repo install still pulls the ~300 MB platform binary,
  and the type surface keeps tracking an upstream the app no longer runs.
- **Add `@anthropic-ai/sdk` as a direct type-only dependency.** Rejected: it
  keeps an upstream tether on the LARGEST part of the surface (the API message
  shapes), and the same extraction machinery vendors it for free. Zero new
  dependencies beats one small one.
- **Hand-copy only the fields host consumers read.** Rejected: adapter
  completeness is load-bearing (the neutralization note's cost) — a trimmed
  shape is silent transcript corruption waiting for a reader of the missing
  field. The full closure plus the tsc boundary proof is the safety net.
- **Full host neutralization (route b) now.** Deferred per the removal plan:
  it rewrites the manager/pump/history-reader/client wire shape — a separate
  simplification with its own note, not bundled with the type swap.

## Consequences

The shapes are the app's own wire format now: a shape change is a wire-format
decision, and the vendored headers say so. What this knowingly carries:

- ~8.2k lines of vendored declarations are a maintenance surface until route b
  dissolves them into the neutral vocabulary.
- Test files still import SDK types as fixtures (the package is installed
  until Phase 4); they migrate with the package removal. The structural pin
  excludes tests for that reason.
- Runtime package references that are not imports — `claude-binary.ts`
  resolution, `update-checker.ts`'s version probe, `build.mjs`'s external
  marking — remain until Phase 4 deletes them.
- The vendored API shapes track the API version the SDK pinned (0.93.0), not
  whatever the app's direct API calls speak; native's wire projection already
  owns its own API vocabulary, so the two coexist until route b.

## Testing

- `server/host-vocabulary-neutrality.test.ts` — structural pin: no production
  file under `server/`, `shared/`, `src/`, `desktop/` outside
  `server/providers/claude/**` imports EITHER vendored package
  (`@anthropic-ai/claude-agent-sdk`, `@anthropic-ai/sdk`), value OR type-only,
  in any form — static import/export-from, inline `import('pkg').T`,
  import-equals, dynamic `import()`, subpath specifiers (TypeScript AST scan
  with a string pre-filter; the sdk-tools pin's idiom).
- All five typecheck projects pass — including the claude-provider boundary
  assignments that prove the vendored copies structurally equal the SDK
  originals.
- The extraction tool self-checks: after writing, it compiles the emitted
  files with a standalone `tsc` program and fails loudly on any diagnostic;
  a cross-bucket name collision (which the `export type *` barrel would
  silently drop) aborts before writing; `--dry-run` reports without writing.
  Re-runs overwrite — the git diff is the provenance review.
- The full `npm run test` suite passes.

## Related

- [Native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
  — the plan this is Phase 2 of.
- [First-party tool servers off the SDK](2026-11-30-sdk-tools-inprocess-hosting.md)
  — Phase 1, the runtime-import half.
- [Provider seam neutralization](2026-11-18-provider-seam-neutralization.md)
  — option C's host-shaped residual this internalizes (route a); route b
  remains the future full neutralization.
