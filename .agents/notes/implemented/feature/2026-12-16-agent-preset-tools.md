# Agent Note: Agent preset management tools (`agent-tools`)

Status: implemented

## Problem

Custom agents are YAML presets under `<stateDir>/presets/` ([declarative agent
presets](../architecture/2026-12-14-declarative-agent-presets.md)). Users edit
them in Global Settings → Agents or through `/api/presets`, while the model can
already configure its own skill catalog and global MCP servers through the
in-process `skills-tools` and `mcp-tools` servers ([first-party config
tools](../architecture/2026-11-06-first-party-config-tools.md)). Without an
equivalent tool server, asking the agent to "create a reviewer agent" or "add
an agent that only reads files" forces the user to leave the conversation and
edit YAML by hand.

Writing preset files directly with Read/Write is not an acceptable substitute:
it skips the preset store's file lease and occupied-target guard, bypasses the
built-in-preset read-only rule, loses the resolver's composition diagnostics,
and never publishes `settings-changed('agents')` to open settings panels and
the agent picker.

## Decision

`agent-tools` is a third default-enabled host built-in registered by
`registerConfigToolServers` alongside `skills-tools` and `mcp-tools`. It has
`requiresCwd: false` (presets are state-dir global, like MCP config) and its
tools surface as `mcp__agent-tools__*`:

- **`list`** (read-only) — one summary per preset name: active winner, source
  (`builtin` / `custom`), description and merged diagnostics (shadowed/duplicate
  warnings plus unresolved composition references).
- **`get`** (read-only) — summary, raw YAML and merged diagnostics for one
  preset. Broken files with no active winner are returned too so the model can
  repair them in place.
- **`validate`** (read-only) — parse-only schema validation of candidate YAML
  (never touches disk), returning `{ ok, diagnostics }` plus the parsed name and
  description. It mirrors `POST /api/presets/validate`; composition references
  are checked by the resolver diagnostics carried on `list` / `get` /
  `create` / `update` results.
- **`create`** (mutating) — accepts either a full YAML document or the minimal
  `name` / `description` / `prompt` shape, mirroring `POST /api/presets`.
  Duplicate names (built-ins included) fail.
- **`update`** (mutating) — replaces an existing custom preset's YAML; the
  YAML's `name` must match because names are immutable, and built-ins are
  rejected as read-only.
- **`delete`** (mutating) — removes the custom file; built-ins are rejected.

The read/create/update/delete semantics are extracted from `server/routes/presets.ts`
into `server/preset-ops.ts` and called by both the REST routes and the tool
host in `server/sdk-tools/config-tools.ts`. A successful write invokes
`onAgentsChange`, which publishes the existing `settings-changed('agents')`
frame so open settings and picker views refetch — the same notification the
REST routes emit. Reads carry `readOnlyHint: true` (the permission-broker
exemption); writes join the registry's mutating-tool set for git broadcasts.

Preset writes remain catalog changes, not session mutations: there is no
"attach" or live persona switch. Existing sessions keep their snapshotted
persona/composition; newly created sessions and the `/sessions/:id/agents`
picker see the change on refresh. The current session's prompt roster is built
at spawn and does not hot-reload, matching the existing preset-edit behavior.

## Alternatives considered

**Let the model edit `<stateDir>/presets/*.yml` with the file tools.** Rejected:
it bypasses the store's write lease, occupied-target guard, built-in read-only
rule, shadow/duplicate diagnostics and the `settings-changed('agents')`
notification.

**Keep the write logic inside the REST route handlers.** Rejected: the agent
and the UI would hold two copies of the name-collision, built-in-guard and
validation semantics. `server/preset-ops.ts` is the same split `mcp-ops.ts`
already uses for MCP config.

**Accept a structured JSON object instead of YAML.** Rejected: YAML is the
catalog's writable truth and the editor artifact. Accepting a full YAML
document plus the existing minimal create shape covers both exact edits and
quick creates without a second schema.

**Add a `resolve` preview tool.** Rejected for now: `validate` plus the
resolver diagnostics folded into `list` / `get` / write results already tell
the model whether composition references resolve; the compiled definition
preview remains in the Settings editor (`GET /api/presets/:name/resolved`).

**Switch the calling session to the new/updated persona as part of a write.**
Rejected: sessions snapshot their persona at spawn/switch and restarting or
re-stamping a live session from a catalog tool would make a CRUD call mutate
conversation state. The user picks the agent (or starts a new session) as
before.

## Consequences

- The model can list, inspect, validate, create, update and delete custom
  agent presets in-conversation, and the Settings editor sees the same results
  immediately through `settings-changed('agents')`.
- Built-in presets stay read-only through every path; a model can still copy
  one by reading it with `get` and creating a renamed custom preset.
- YAML-valid presets with unknown composition references can be saved (same as
  the REST routes) and surface as error diagnostics in the tool results until
  the referenced tool server or MCP server exists.
- Any future preset field or validation rule lands in `shared/agent-preset.ts` /
  `server/preset-ops.ts` once and is automatically available to both the UI and
  `agent-tools`.
