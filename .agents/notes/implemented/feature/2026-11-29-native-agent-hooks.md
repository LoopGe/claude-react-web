# Agent Note: Native agent-definition hooks and nested subagent hook dispatch

Status: implemented

## Problem

Native had a complete hook engine but only two sources: the session's `flag` config and plugin
config. The `agent` source kind was reserved but never produced. Two gaps followed:

1. **Nested tool calls bypassed the engine.** `server/providers/native/subagent.ts` built the
   nested `LoopDeps` without `dispatchHook`, and `loop.ts` marked that seam as "the nested Agent
   runner until its own seam lands". Session-level `PreToolUse` / `PostToolUse` therefore never
   fired for a tool a subagent ran, and the nested loop dispatched the main-thread `Stop` if a
   seam were added naively.
2. **No per-agent hook config existed.** User agents are app JSON (`agent-definitions.json`),
   not `.claude/agents/*.md`; `AGENT_FIELDS` has no `hooks` slot and the SDK `Options.agents` /
   CLI frontmatter schemas have none either. Plugin agents are the only frontmatter source, and
   the CLI deliberately ignores their `hooks` — native already matched that, so no work there.

The Claude CLI semantics being matched: an agent's hooks are active only during that agent's run,
receive `agent_id` / `agent_type`, and an agent's `Stop` hook is its completion hook (executed as
`SubagentStop`, not as the main-thread Stop).

## Decision

### Native-only stored field

`StoredAgentDefinition.hooks?: SessionHooksConfig` is an app-only field, documented as native-only.
The SDK lockstep in `server/agent-definition-store.ts` adds an `AgentAppFields` leg so the pinned
shape covers it without claiming the SDK defines it. `BOOKKEEPING_FIELDS` includes `hooks`, so the
closed key set accepts it, and `getEnabledDefinitions()` strips it before building `Options.agents`
— the Claude CLI provider never receives it. Load (`coerceStoredAgentDefinition`) validates the
config with the same `validateSessionHooksConfig` used by session hooks and strips an invalid value
instead of dropping the agent; the REST write edge (`coerceDef`) returns 400 with the validator's
paths. A JSON `null` at the write edge clears the field on PUT (omitting it would preserve the base
value). `AgentDefinitionForm` exposes a JSON textarea under Advanced: client-side parse + the same
validator, blank submits `null`.

### Nested dispatch seam

`LoopDeps.dispatchHook` now receives the engine's full `HookDispatchContext`, and gains:

- `agent?: { id; type }` — `agent_id` / `agent_type` are stamped on nested `PreToolUse` and
  `PostToolUse` / `PostToolUseFailure` input. Absent on the main thread.
- `suppressStopHook?: boolean` — the nested loop never dispatches the main-thread Stop.

In `subagent.ts` the nested `turnDeps` wires a wrapper that supplies the spawning `toolUseId` as
`parentToolUseId`, the live nested history as `transcript` (prompt/agent evaluators judge the
subagent's own conversation), and the definition's `hooks` as the dispatch's agent scope.
`SubagentStop` passes the same scope.

### Per-dispatch agent scope

`HookDispatchContext.agentHooks` is consumed by `HookEngine.sourcesFor(ctx)`, which appends a
transient `agent` source (lowest precedence, after flag → plugin) for that one dispatch. Nothing
is stored on the engine, so concurrent subagents cannot see each other's hooks; a sibling run with
no agent scope collects only session sources. Inside the source, `SubagentStop` collects the
agent's `SubagentStop` groups plus its `Stop` groups — the CLI's Stop→SubagentStop mapping.
`hasConfiguredHooks(event, ctx)` uses the same merged view so transcript materialization reflects
agent hooks.

Hooks in the JSON definition are runtime scope, not durable descriptor data: the profile cloned
into `subagent/descriptor` drops `hooks`, keeping the session-log parser's fixed profile key set
unchanged.

### Deliberately out of scope

- Main-thread persona (`applyFlagSettings({ agent })`) does not activate the definition's hooks;
  only subagent runs do. The CLI documents no clear `--agent` main-thread behavior for this field.
- Plugin agents still ignore `hooks` (CLI parity).
- `SubagentStart` dispatches before the agent scope exists and does not include the agent's own
  hooks.

## Alternatives considered

- **Extend the SDK `AgentDefinition`/frontmatter payload** — rejected: the SDK and CLI schemas have
  no `hooks` slot (verified in `sdk.d.ts` and the CLI schema), so the field cannot travel through
  `Options.agents` without being dropped.
- **Store the agent config on the engine before/after each run** — rejected: concurrent subagents
  would race a shared mutable source, leaking one agent's hooks into another's run and failing to
  remove them on abort.
- **Dispatch an event named `Stop` inside the subagent** — rejected: `Stop` is session-scoped in
  native and would double-run the main-thread hook; the agent's Stop is mapped into the
  `SubagentStop` dispatch instead.

## Consequences

- Session-level hooks now apply inside subagents, including blocking tool calls.
- Agent definitions can carry hooks without affecting the Claude CLI provider or plugin agents.
- The hook activity frames for nested runs carry the sidechain `parentToolUseId`; Stop frames stay
  on the main thread.
- Agent hook config is validated both on disk load and at the REST edge; malformed values are
  stripped on load and 400 at the write edge.

## Verification

- `server/providers/native/hooks/subagent-hooks.test.ts`: session PreToolUse fires inside a
  subagent with `agent_id` / `agent_type`; no nested Stop dispatch; definition hooks fire only in
  their own subagent; a sibling subagent does not inherit them; the definition's `Stop` runs as
  `SubagentStop`.
- `server/agent-definition-store.test.ts` / `server/agent-definition-routes.test.ts`:
  round-trip, SDK-payload stripping, invalid-value stripping, 400 on invalid hooks, null clears.
- `src/components/agent-definitions/AgentDefinitionForm.test.tsx`: JSON submit, malformed JSON
  blocked client-side, blank clears via null.
