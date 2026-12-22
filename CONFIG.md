# Configuration

claude-react-web reads its server-side configuration from a JSON file at startup. A complete example is provided in [`config.example.json`](./config.example.json).

## Location

| Path                              | Purpose                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `~/.claude-react-web/config.json` | Default config location                                                                                                              |
| `--state-dir <path>` CLI flag     | Override the entire state directory; `config.json` is read from there                                                                |
| `--config <path>` CLI flag        | Read/write `config.json` at an explicit path (leading `~` expands to the home dir); wins over `--state-dir` for the config file only |

The file is optional — if missing or malformed, built-in defaults are used silently.

## Fields

### `modelList`

|         |                                                                                                 |
| ------- | ----------------------------------------------------------------------------------------------- |
| Type    | `string[]`                                                                                      |
| Default | `[]`                                                                                            |

Available models for new sessions, shown as a dropdown in the UI. The **first entry** becomes the default model for new sessions.

```json
{
  "modelList": []
}
```

The CLI `--model` flag takes priority over the first entry when launching.

---

### `modelContextWindows`

|         |                                  |
| ------- | -------------------------------- |
| Type    | `Record<string, number>`         |
| Default | unset (no per-model overrides)     |

Optional native-provider context-window overrides on each entry of `profiles[]`. Keys must exactly match the full model id sent by that profile, including any vendor prefix; values must be positive safe integers. Overrides never leak into another profile, even when both use the same model id.

```json
{
  "profiles": [{
    "id": "gateway-a",
    "name": "Gateway A",
    "baseUrl": "https://gateway.example",
    "modelList": ["vendor/model-x"],
    "modelContextWindows": {
      "vendor/model-x": 512000
    }
  }]
}
```

For an exact `{profile, baseUrl, model}` route, an override wins. Otherwise native queries the Anthropic Messages-compatible model endpoint for a positive `max_input_tokens`; confirmed values may be larger or smaller than the fallback. Missing, unsupported, invalid, or failed discovery falls back to `nativeDefaultContextWindow` (1M by default) without blocking message sends. The same response's `max_tokens` (or a listing's `max_output_tokens`) is decoded independently as the route's **output** fact; neither field is ever substituted for the other, and a non-context field is never read as context capacity.

Web import treats this mapping as route configuration. A source mapping replaces the target mapping wholesale. If the source imports `modelList` or `baseUrl` without a mapping, the target's old mapping is cleared so it cannot apply to the new route; importing neither routing field leaves it unchanged. A legacy top-level `modelContextWindows` migrates into `profiles[0]` on first load.

**Editing from Settings.** Each model row in Settings → Providers has a **Context** field. It accepts `1M`, `128K` or a plain token count; the card stores the parsed integer. A blank field means "no override" — the resolver tries endpoint discovery, then `nativeDefaultContextWindow` (1M). A model added to an existing profile starts with an explicit `1000000`; deleting the row deletes its entry and renaming migrates it. `PUT /profiles/:id` writes the whole map (`null` or `{}` clears it), refuses non-objects or non-positive/non-integer values with 400, and preserves entries for ids outside `modelList`. Template copies keep only the entries whose ids survive into the new `modelList`. The map is projected on `GET /profiles` alongside `modelCapabilities`.

---

### `modelCapabilities`

|         |                                                    |
| ------- | -------------------------------------------------- |
| Type    | `Record<string, {thinking?, reasoningEfforts?, defaultEffort?, fastMode?}>` |
| Default | unset (shipped catalog, then the fail-soft default) |

Optional per-route capability declarations on each entry of `profiles[]`. Keys must exactly match the full model id sent by that profile — a gateway prefix makes it a **different route** (`ppio/pa/claude-opus-4-8` is not `claude-opus-4-8`), because only the operator knows what that endpoint actually serves. Declarations never leak into another profile.

```json
{
  "profiles": [{
    "id": "gateway-a",
    "name": "Gateway A",
    "baseUrl": "https://gateway.example",
    "modelList": ["tongyi/qwen4-max"],
    "modelCapabilities": {
      "tongyi/qwen4-max": {
        "thinking": true,
        "reasoningEfforts": { "off": null, "low": "low", "high": "high", "max": "ultra" },
        "defaultEffort": "high"
      }
    }
  }]
}
```

Resolution for one route is, in order:

1. the profile declaration above (field by field — a declaration that only sets `thinking` inherits the rest from step 2);
2. the shipped catalog (`shared/model-capability.ts`): a static, exact-id table of the Claude routes this app ships and documents, so the default `modelList` keeps its thinking/effort/fast-mode chips without any config;
3. the route default: `thinking: false`, no reasoning levels, `fastMode: false`.

The fail-soft default is deliberate: an undeclared route on a gateway is far more likely to reject an unexpected `thinking` field (400, which kills the turn) than to ignore it, while a hidden chip is a one-line config fix. Declaring `"thinking": true` is what makes a non-Claude reasoning route reachable.

Fields: `thinking` (boolean — `true` accepts a thinking config, `false` is an explicit opt-out), `reasoningEfforts` (DSH shape: `false` declares no reasoning levels, or an object whose keys are opaque level ids (`off`, `minimal`, `low`, `high`, `max`, `turbo`, …) in display order, and whose values are the API value sent for that level — Anthropic `output_config.effort`, OpenAI-compatible `reasoning_effort`. A `null` or blank value means "send no effort field" for that level (e.g. `off: null` or `off: "none"` depending on the endpoint). Omitted inherits the shipped catalog), `defaultEffort` (one of the offered level ids; materialized when a session has not picked one), `fastMode` (boolean; Anthropic-specific). An empty `{}` is a valid "supports nothing" declaration. The legacy `effort: ["low", ...]` array is still accepted and normalized to an identity `reasoningEfforts` map in array order (`[]` → `false`) on load and save; it is never written back.

Coercion is load-time and never blocks startup: a malformed entry (non-object, unknown field such as a misspelled `thinkingg`, wrong type, invalid effort level) is dropped with a warning and the rest of the mapping survives — the same discipline as `modelContextWindows`. Extra model ids that are not in `modelList` are legal (declare before you add).

Web import does **not** transfer this mapping: a declaration describes one route's wire behavior on one endpoint, and the importing machine's gateway is not that endpoint. (Context windows are a model fact and do travel; capabilities are a route fact and do not.)

#### Editing from Settings

Settings → Providers edits this map through the profile routes, so the file contract above holds for hand-edited `config.json` too:

- **Read.** `GET /profiles` projects `modelCapabilities` on each profile (a copy, not the live object). The key is absent when nothing is declared — the wire never synthesizes `{}`. The editor derives per-field display values from it at render time (`declared` / `catalog` / `default`), so an inherited field shows what it inherits (`Inherit (on)`), not a blank.
- **Write is whole-map.** `PUT /profiles/:id` replaces the entire mapping; there is no per-key patch. `"modelCapabilities": null` deletes it ("Restore defaults"). Fields the user leaves on `Inherit` are omitted from the payload, and deleting a model from `modelList` deletes its declaration with it (renaming migrates it, and a collision keeps the new id with a notice).
- **Semantic errors are refused, not dropped.** A payload that fails validation returns `400 {error, issues: [{model, field?, reason, detail?}]}` with `reason` one of `not-an-object`, `empty-model-id`, `unknown-field`, `thinking-not-boolean`, `fastMode-not-boolean`, `effort-not-array`, `invalid-effort`, `effort-conflict`, `reasoning-efforts-not-object`, `reasoning-efforts-empty`, `invalid-reasoning-level`, `invalid-reasoning-wire`, `default-effort-invalid`, `default-effort-not-offered`. Nothing is written: the profile write throws before the atomic write, so a refused save leaves the file byte-identical. (Load-time coercion stays warn-and-drop — a hand-edited file must still boot.) The rules live once, in `shared/model-capability.ts` (`declarationIssues`), so the editor can mark the offending field from its draft without waiting for the round trip; the `PUT` refusal is still what decides whether anything was stored, and the mark disappears as soon as the offending control is corrected.
- **Success receipt separates "saved" from "in effect".** `PUT` answers `{ok, profile?, apply: {changed, pending}}`. `changed` is true when either the stored declaration map or the context-window map actually differs; `pending` lists the sessions that would still resolve the *old* model settings — capabilities are compared per session between `resolveModelCapabilities(spawnProfile, model)` and the new profile on the same model, and a context-window override is compared for the route the session actually sends. A session that never uses the edited route is not "behind", a declaration that repeats the catalog's own values is not a change, and an absent-vs-absent window is not one either. Managing to save is not the same as having applied: a session takes capability and context-window snapshots at spawn and keeps them, because its chips, its wire request and its context bar must agree. `POST /profiles/:id/restart-sessions` with `{sessionIds}` answers `{ok, restarted, busy, skipped, pending}`: a session mid-turn goes to `busy` (the restart returns without respawning it, so it is not counted as applied), an unknown or unloaded id goes to `skipped`, and `pending` is recomputed afterwards — a busy session is still in it, so the same action can be retried after the turn instead of quietly claiming success.
- **Template copies are filtered.** Creating a profile from another profile or from the stock template copies declarations and context-window overrides only for models that survived into the new `modelList`; an entry for a route the new profile does not serve is not carried over.
- **Orphans survive.** Keys outside `modelList` are legal and preserved across load and save ("declare before you add"). The editor lists them separately with *Add to model list* / *Remove*, keeps the block visible even when the profile serves no models, and prints a refusal reason under the row (an orphan has no editor controls to mark).

A declaration tells the app how to shape the request; it does not promise the endpoint accepts it. A gateway that rejects an unexpected field answers 400 at request time, which is why the fail-soft default above exists.

---

### Profile output caps (`profiles[].maxOutputTokens` / `modelMaxOutputTokens`)

|         |                                                              |
| ------- | ------------------------------------------------------------ |
| Type    | `number` / `Record<string, number>` (tokens)                  |
| Default | unset (the profile follows the global `maxOutputTokens`)      |

Per-profile declaration of the native provider's per-request output cap (`max_tokens`). `maxOutputTokens` is the profile's ceiling/default; `modelMaxOutputTokens` maps an exact request model id to its own cap. Keys are exact route ids, never prefix-stripped. Absent/`0` means "follow the next tier".

The main-turn cap resolves per request, highest specificity first:

1. `modelMaxOutputTokens[<exact model>]` — explicit user intent; still clamped to the context window;
2. an endpoint model fact (discovery `max_tokens` / `max_output_tokens`) or the shipped catalog fact (`shared/model-output.ts`), clamped by the profile/global ceiling;
3. this profile's `maxOutputTokens`, else the global `maxOutputTokens`;
4. the hard fallback `16384`.

Auxiliary calls keep their own explicit caps (title/memory 1024, suggestions 1024, forked profiles 1024, subagent progress 64, structured output 16384). Discovery can only lower the result; a listing-less gateway (Mify returns 400 for `/v1/models`) simply uses the declared tiers — declare the cap in the profile and no special code path is involved.

**Editing from Settings.** The provider card has a profile-wide **Default output cap** field above the model list (blank = follow the global value) and, inside each model's expanded editor, an **Output cap** field (blank = follow the profile). Both accept `64K` / `128K` / a token count. `PUT /profiles/:id` replaces the whole map (`null`/`{}` clears), refuses invalid values with 400, preserves orphan ids, and filters template copies to the served model list; the success receipt's `changed`/`pending` covers these fields exactly like declarations and context windows. The cap is an upper bound, not a reservation. Global edits are live; profile/per-model edits need the existing restart-sessions action.

---

### `recapModel`

|         |                                                |
| ------- | ---------------------------------------------- |
| Type    | `string`                                       |
| Default | `""` (unset — the session's aux model is used) |

Model used to generate AI session summaries (recaps). **Empty means "use the session's aux
model"**: a session with an active Model Group uses that group's **haiku** slot (the same cheap
tier the CLI routes its own internal queries to; a group that leaves the haiku slot empty collapses
all tiers to its `Main` model), and a session without a group uses its own model. Set it to a
specific model to override that for every session — the value must be one the profile's provider
actually serves, because a third-party gateway rejects an unknown model id at request time (a 401,
not a config error).

Per-profile, and the credentials follow the model: recaps, compact summaries, commit messages and
the classifier all authenticate against the **session's** profile — the one that session is pinned
to, or the active profile when it has no pin — never a different one. A session pinned elsewhere
therefore spends its own credential, exactly like its agent turns do. (Switching the active
profile therefore changes where an _unpinned_ session's aux calls authenticate, matching the fact
that a running unpinned session keeps its spawn-time credentials until it is restarted.)

Per-profile: this field lives on each entry of `profiles[]` (a top-level `recapModel` is migrated
into `profiles[0]` on first load and is no longer written).

```json
{
  "recapModel": ""
}
```

---

### `maxUploadBytes`

|         |                    |
| ------- | ------------------ |
| Type    | `number` (bytes)   |
| Default | `26214400` (25 MB) |

Maximum file upload size. Files larger than this are rejected before upload. Must be a positive integer.

```json
{
  "maxUploadBytes": 26214400
}
```

---

### `commitMessageModel`

|         |                                                |
| ------- | ---------------------------------------------- |
| Type    | `string`                                       |
| Default | `""` (unset — the session's aux model is used) |

Model used by the AI commit-message generator in the Git panel (the `commit-message` route). Empty means
"use the session's aux model" — the session's Model Group haiku slot when it has an active group
(see `recapModel` for the empty-haiku-slot caveat), else the session's own model. Point it at a
stronger model (e.g. an Opus build) if you want higher-quality messages at higher cost.
Per-profile, like `recapModel`; an empty value plus a session that has no model at all falls back
to a locally-derived `chore:` message rather than an error.

```json
{
  "commitMessageModel": ""
}
```

---

### `autoClassifierModel`

|         |                                                |
| ------- | ---------------------------------------------- |
| Type    | `string`                                       |
| Default | `""` (unset — the session's aux model is used) |

Model used by the `auto` permission-mode security classifier, which judges each tool call that
isn't on the safe-allowlist. Empty means "use the session's aux model" — the session's Model Group
haiku slot when it has an active group (see `recapModel` for the empty-haiku-slot caveat), else the
session's own model. Unlike `recapModel` / `commitMessageModel` this one is **global, not
per-profile** (no profile carries it). The classifier must answer within `autoClassifierTimeout` ms
or it fails closed to the human permission prompt, so pin this to a small fast model when the
session's model is a large/slow one. There is no UI for it; set it via `config.json` or
`npx claude-react-web config set autoClassifierModel <id>` (use `null` to clear it back to unset).

```json
{
  "autoClassifierModel": ""
}
```

---

### `smallFastModel`

|         |                                                        |
| ------- | ------------------------------------------------------ |
| Type    | `string`                                               |
| Default | `""` (unset — the hook resolver's Haiku-class default) |

Model used by the native provider's `prompt` and `agent` hook evaluators — the single no-tool
verdict round that judges a hook condition. Empty means "unset": the resolver falls back to its
Haiku-class default (`claude-haiku-5-5`), except an `agent` hook on a gateway transport with no
small-fast configured falls back to the session's own model. A per-hook `model` field always wins
over this value. Like `autoClassifierModel` it is **global, not per-profile**, and it is never the
session main model by default. There is no UI for it; set it via `config.json` or
`npx claude-react-web config set smallFastModel <id>` (use `null` to clear it back to unset).

```json
{
  "smallFastModel": ""
}
```

---

### `claudeHooksPath`

|         |                                                |
| ------- | ---------------------------------------------- |
| Type    | `string` (path)                                |
| Default | `""` (unset — no settings-file hooks bridge)   |

Opt-in bridge for Claude Code settings-file hooks on the native provider. Set it to an
**explicit** path — a `.claude/settings.json` (its `hooks` key is read) or a bare `hooks.json`
map. There is no auto-discovery: unset means the file is never read. The config loads **once at
session spawn** (no live reload); only `command` hooks on events with a native trigger are
bridged (other types/events are skipped with a logged warning), one invalid matcher regex
refuses the whole file, and an unreadable file starts the session hookless. Precedence sits
between the session's own hooks config and plugin hooks. Set it via `config.json` or
`npx claude-react-web config set claudeHooksPath <path>` (use `null` to clear).

```json
{
  "claudeHooksPath": ""
}
```

---

### `historyCap`

|         |                     |
| ------- | ------------------- |
| Type    | `number` (messages) |
| Default | `500`               |

Maximum number of messages kept in memory per session. When the cap is reached, the oldest messages are discarded from the in-memory ring buffer. This does **not** affect the full conversation the provider appends to its per-session log under the state dir (`native-sessions/`) — the complete history is always available for resume.

```json
{
  "historyCap": 500
}
```

Must be a positive integer. Higher values use more memory but allow the UI to scroll back further without re-fetching.

---

### `subagentHistoryCap`

|         |                     |
| ------- | ------------------- |
| Type    | `number` (messages) |
| Default | `300`               |

Maximum number of **subagent frames** (messages with `parent_tool_use_id` set — subagent tool hops plus the text/thinking frames forwarded when `forwardSubagentText` is on) kept in memory per session. These live in a separate ring from `historyCap`, so a long subagent turn can only evict older subagent frames — it can never push main-thread messages out of the replay window.

```json
{
  "subagentHistoryCap": 300
}
```

Must be a positive integer. Boot-time only (requires a server restart); not writable via the runtime config API. Like `historyCap`, this only bounds the in-memory replay surface — disk history is unaffected.

---

### `forwardSubagentText`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Forward subagent text/thinking blocks into the message stream (the provider's `forwardSubagentText` option) so the client's SubagentOverlay can render the full nested transcript — thinking, text, and tool calls interleaved — instead of only tool cards.

```json
{
  "forwardSubagentText": true
}
```

Spawn-time only: the flag is applied when each session spawns, so flipping it requires a server restart and only affects sessions created afterward (existing sessions keep their spawn-time behavior until re-resumed). It is a spawn option, not a flag-settings key, so it cannot be toggled at runtime through the settings panel.

---

### `workingStuckMs`

|         |                         |
| ------- | ----------------------- |
| Type    | `number` (milliseconds) |
| Default | `3600000` (1 hour)      |

How long a session may stay in the "working" state with no provider activity before it is considered stuck and auto-interrupted. Set to `0` to disable the watchdog entirely.

```json
{
  "workingStuckMs": 3600000
}
```

Must be a non-negative integer.

---

### `nativeAutoCompact`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Enable the **native provider's** in-place auto-compact. When a native session's context crosses the auto-compact window — while idle, between API rounds inside a running turn, or after a provider-confirmed context-overflow error — the host summarizes the conversation and resets the model history in place (same session id; the log gains an append-only `session/compact` boundary). The same switch gates context-overflow recovery (`nativeAutoCompactOverflowRetries`). Native is the only provider, so this flag governs every session.

```json
{
  "nativeAutoCompact": false
}
```

Read at trigger time, so a restart is not required.

---

### `nativeAutoCompactRatio`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `0.8`    |

Fraction used by the native provider's auto-compact threshold. With the effective window `W = min(model window, session autoCompactWindow pin)`, output reserve `O = min(output cap, 20000)`, and extra headroom `B = nativeAutoCompactHeadroomTokens`, the threshold is `min(floor(W × ratio), W − O − B)`. When `W − O − B <= 0` the provider returns `autoCompactThreshold: 0`, which skips proactive compaction. Small windows therefore need a smaller `nativeAutoCompactHeadroomTokens` (or `0`).

An explicit session `autoCompactWindow` caps the effective window; it does not bypass the threshold formula. The direct `totalTokens >= maxTokens × ratio` manager calculation is only a compatibility fallback for old cached snapshots whose threshold is `undefined`; a provider threshold of `0` must not fall back to this ratio.

```json
{
  "nativeAutoCompactRatio": 0.8
}
```

Must be greater than `0`; values above `1` are clamped to `1`. A value of `0` (or any non-positive number) is ignored and the default `0.8` applies.

---

### `nativeAutoCompactHeadroomTokens`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `65536`  |

Extra headroom (tokens) subtracted from the effective window alongside the output reserve when computing the native auto-compact threshold. Set to `0` to disable the extra headroom; small context windows (or small `autoCompactWindow` pins) may need a smaller value or `0` so the threshold stays positive.

```json
{
  "nativeAutoCompactHeadroomTokens": 65536
}
```

Must be a non-negative safe integer; anything else is ignored and the default applies. Read live (config reload-safe).

---

### `nativeAutoCompactOverflowRetries`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `1`      |

Maximum consecutive context-overflow recoveries per turn: when a model request fails with a provider-confirmed context-window overflow, the host compacts the model history in place and retries the failed round, up to this many times until a round succeeds. `0` disables overflow recovery while leaving idle and in-turn pressure compaction governed by `nativeAutoCompact`. Recovery failures preserve the original request error.

```json
{
  "nativeAutoCompactOverflowRetries": 1
}
```

Must be a non-negative safe integer; anything else is ignored and the default applies. Read live (config reload-safe); a change to the cap applies from the next turn.

---

### `nativeAutoCompactKeepTokens`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `15000`  |

Whole recent messages (estimated tokens) kept verbatim beside a compact summary as the `<recent-context>` checkpoint block persisted on the `session/compact` event and replayed into the model history after the summary. The compaction summarizes only the prefix before the kept tail. `0` disables the retained tail.

```json
{
  "nativeAutoCompactKeepTokens": 15000
}
```

Must be a non-negative safe integer; anything else is ignored and the default applies. Read live.

---

### `nativeAutoCompactBackground`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Write a compact summary in the background once a session approaches the auto-compact threshold (turn settle or before an idle send), hold it, and swap it in when compaction actually runs — avoiding a synchronous summary round-trip. A summary that is never used still costs auxiliary tokens. `false` disables background precompute. Read live.

```json
{
  "nativeAutoCompactBackground": true
}
```

---

### `nativeAutoCompactPrecomputeLeadTokens`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `40000`  |

How far (tokens) before the auto-compact threshold the background precompute may start, capped at half the threshold. `0` disables background precompute.

```json
{
  "nativeAutoCompactPrecomputeLeadTokens": 40000
}
```

Must be a non-negative safe integer; anything else is ignored and the default applies. Read live.

---

### `nativeDefaultContextWindow`

|         |           |
| ------- | --------- |
| Type    | `number`  |
| Default | `1000000` |

Context window (tokens) the **native provider** assumes when a model route has neither a `profiles[].modelContextWindows` override nor a successful endpoint discovery (`GET {baseUrl}/v1/models/{model}` → `max_input_tokens`). Gateways that do not implement the Models API — so every route falls back — are the main case: set this to the capacity your gateway actually serves. A guess by construction, which is why it is a config field rather than a buried constant; per-model `modelContextWindows` overrides remain the precise escape hatch.

```json
{
  "nativeDefaultContextWindow": 1000000
}
```

Must be a positive safe integer; anything else is ignored and the default applies. Read live (config reload-safe).

The fallback is an over-estimate for routes that are genuinely smaller AND fail discovery (a gateway without the Models API, or a transient discovery timeout): proactive compaction is skipped until the API rejects an over-window request. Set this to the capacity your gateway actually serves, and use per-model `modelContextWindows` overrides for mixed-capacity deployments.

---

### `nativeDreamAfterMs`

|         |            |
| ------- | ---------- |
| Type    | `number`   |
| Default | `86400000` |

Minimum milliseconds since a cwd's last dream consolidation before the **native provider's** auto-dream may fire again. Dream is per-cwd: at turn end the provider checks that at least this much time has passed since that cwd's last consolidation AND that at least `nativeDreamSessionCount` same-cwd native sessions were touched since then. Completion timestamps persist in `<stateDir>/native-memory/dream-state.json`; the running lock is process-local, so a restart resets it and the next qualifying window retries.

```json
{
  "nativeDreamAfterMs": 86400000
}
```

Must be a finite number `>= 0`; fractional values are rounded. Anything else is ignored and the default applies. `0` means elapsed time never blocks a dream (the session-count threshold still applies). Read live (config reload-safe). The per-session `autoDreamEnabled` memory switch is the master gate; the `claude` provider does not read this field.

---

### `nativeDreamSessionCount`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `5`      |

Minimum number of same-cwd native sessions touched since that cwd's last dream consolidation before auto-dream fires. Together with `nativeDreamAfterMs` this is the trigger threshold checked at turn end; a dream consolidates only that cwd's own memory directory.

```json
{
  "nativeDreamSessionCount": 5
}
```

Must be a positive safe integer; anything else is ignored and the default applies. Read live (config reload-safe). The `claude` provider does not read this field.

---

### `workspaceInstructions`

|         |          |
| ------- | -------- |
| Type    | `object` |
| Default | see the field table below |

Configuration for the native provider's workspace-instruction chain (`AGENTS.md` / `CLAUDE.md`). All fields are optional and default to the built-in behavior. Hand-edit `config.json` — the key is not exposed through the settings panel, `PUT /api/config`, or `cli config set`. Edits reload with the rest of `config.json` and take effect on the next reconcile without a restart: the resolved config participates in the baseline identity, so a change makes active sessions emit a complete replacement baseline on their next turn.

```json
{
  "workspaceInstructions": {
    "maxBytes": 65536,
    "maxSourceBytes": 1048576,
    "projectRootMarkers": [".git"],
    "instructionFileCandidates": ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"],
    "localInstructionFileCandidates": ["AGENTS.local.md", "CLAUDE.local.md"]
  }
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `maxBytes` | `number` | `65536` | UTF-8 byte budget for each instruction chain (user-global and project budgeted separately, so one message holding both can reach twice this size). `0` disables workspace-instruction loading: no reads and no new injections, while instructions already visible in a session's history stay there. Anything else must be a non-negative safe integer. |
| `maxSourceBytes` | `number` | `1048576` | Maximum UTF-8 bytes read from one instruction file. Larger files are skipped and reported as unavailable (their directory group keeps its last visible state) rather than truncated. Positive safe integer. |
| `projectRootMarkers` | `string[]` | `[".git"]` | Directory-entry names that identify the project base used for display paths and baseline identity while walking upward from the session working directory. Empty = markerless (base is cwd). The ancestor instruction walk itself still reaches the filesystem root, and linked git worktrees still resolve their origin through the `.git` pointer file. Marker metadata failures are not treated as absence: only `ENOENT`/`ENOTDIR` let discovery continue upward; any other stat/read error fails that instruction read with the original error instead of selecting an ancestor project. |
| `instructionFileCandidates` | `string[]` | `["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"]` | Ordered per-directory base candidates (relative POSIX paths; no absolute paths, backslashes, or empty/`.`/`..` segments). |
| `localInstructionFileCandidates` | `string[]` | `["AGENTS.local.md", "CLAUDE.local.md"]` | Ordered per-directory local-overlay candidates read after the base candidates. Empty disables local overlays. |

Candidate lists filter and order the candidates offered by enabled memory sources; they do not transfer file ownership. The built-in reader owns `AGENTS.md` / `AGENTS.local.md`, the bundled `claude-plugins` plugin's memory source owns `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md`, and a custom name contributed by a memory-source plugin stays allowed (sorted after the configured candidates unless the config lists it). Removing a conventional name from both lists stops it from loading even if a source still returns it; listing a name no enabled source owns has no effect. User-global files are not filtered by candidate lists.

User-global instruction files come from fixed host roots and are not controlled by this object: `<stateDir>/AGENTS.md` (the app state directory, default `~/.claude-react-web`) and `~/.agents/AGENTS.md` (fixed `AGENTS.md` only, no local overlay), followed by the bundled `claude-plugins` plugin's `~/.claude/CLAUDE.md` (the plugin's `memory` configuration switch turns that chain off). They apply to every project, are not filtered by the candidate lists or `projectRootMarkers`, and still count against `maxBytes` (user-global chain) and `maxSourceBytes`. Identical trimmed content across user-global files renders once, with precedence state dir → `~/.agents` → plugin user file.

Invalid fields log a warning and fall back to their default. An explicit empty candidate array is valid; a non-empty array whose entries are all invalid falls back to the default instead of silently disabling loading. A duplicate listed in both candidate arrays is dropped from `localInstructionFileCandidates` with a warning.

---

### `nativeAttachmentFidelity`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Preserve structured file occurrences in the native provider instead of reducing new sends to handle text before the provider sees them. Native logs migrate from header v1 to v2 on the first structured attachment; the physical filename remains `session.v1.jsonl` for storage compatibility. Older servers reject v2 explicitly, while this server continues to read legacy v1 handles without inventing missing digests.

```json
{
  "nativeAttachmentFidelity": false
}
```

Set this to `false` only when legacy handle input is required for new native sends. Existing v2 history and its persisted model form are not rewritten by the switch.

Canonical history stores attachment references, never PDF base64. Each model request projects a handle or a verified native PDF document. The browser receives public id/name/size/digest blocks without registry paths, server-only model-form metadata, or document base64. Native `AttachmentRead` verifies the current log reference, registry entry, path containment, size and digest before returning bounded text or a PDF result.

Eligible PDFs are limited to **20 MiB** each. Their encoded documents are capped at **28,000,000 base64 characters per model-history partition**, and a user message's image plus newly assigned PDF data observes the same 28,000,000-character combined cap. Duplicate or over-budget occurrences remain handles. Manual and automatic compact hydrate at most **65,536 raw bytes per text attachment** and **262,144 raw bytes per compact request**, with explicit truncation or omission markers.

A missing or tampered alias fails only the operation that needs its bytes; history remains readable. Restore the verified alias and retry the turn to project it again. A gateway document/API failure is returned as the real error rather than silently converting the occurrence to a handle. `nativePdfDocuments: false` affects only new occurrences, so it cannot repair an already persisted `pdf-document` for a gateway that cannot accept it; use `/clear` or a new session for that recovery.

Upload deletion returns `409` while any live, dormant, forked or compact-handoff native log still references the upload, or while an in-flight send holds its deletion lease. This prevents compact and later reads from losing their verified bytes.

---

### `nativePdfDocuments`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Allow eligible new native PDF occurrences to use native `document` blocks after magic-byte, registry, digest, size and budget checks. This setting is effective only while `nativeAttachmentFidelity` is enabled and does not affect ordinary text attachments or images.

```json
{
  "nativePdfDocuments": false
}
```

The switch is read when a new occurrence is persisted. It never rewrites an existing handle or document, and later tool rounds, resume and fork retain the original history prefix.

---

### `skillCatalogDescriptionMaxLength`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `500`    |

Maximum characters of each skill description rendered in the model-facing skill catalog. Descriptions are normalized first (whitespace collapsed and trimmed), then truncated with `...`; names are never truncated or dropped. Applies only to the model catalog (the Skills UI and `/` command descriptions stay uncapped).

```json
{
  "skillCatalogDescriptionMaxLength": 500
}
```

Must be an integer `>= 3`; invalid values log a warning and keep the default. Read live (config reload-safe): a change applies from the next turn. Skill exclusion is controlled by `skillLoadMode` / `enabledSkills` / `skillOverrides`, not this key.

---

### `connectorCliTimeoutMs`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `30000`  |

Timeout for non-interactive vendor CLI commands run by CLI connector accounts (checks, status probes, scripted operations). Interactive sign-in operations use the fixed 10-minute user-wait deadline instead. Must be an integer in `1..2147483647`; invalid values log a warning and keep the default. Read at host boot.

```json
{
  "connectorCliTimeoutMs": 30000
}
```

---

### `connectorUpstreamSkillUrls`

|         |              |
| ------- | ------------ |
| Type    | `string[]`   |
| Default | `["https://codeload.github.com"]` |

HTTPS archive prefixes tried in order when downloading a connector's pinned upstream skill set (`<prefix>/<owner>/<repo>/tar.gz/<commit>`). Each entry must be a plain HTTPS URL without credentials, query or fragment; an invalid or empty list logs a warning and keeps the default. Read at host boot.

```json
{
  "connectorUpstreamSkillUrls": ["https://codeload.github.com"]
}
```

---

### `connectorUpstreamSkillTimeoutMs`

|         |           |
| ------- | --------- |
| Type    | `number`  |
| Default | `120000`  |

Time limit (ms) for one prefix to deliver a complete upstream skill archive before the next prefix is tried. Must be an integer in `1..2147483647`; invalid values log a warning and keep the default. Read at host boot.

```json
{
  "connectorUpstreamSkillTimeoutMs": 120000
}
```

---

### `maxGroupPanels`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `3`      |

Maximum number of sessions a group may contain, and therefore the maximum number of side-by-side chat panels opened when that group is activated. The main grid is group-centric: it always shows either a single ungrouped session or the members of one group, so this one value governs both. Must be in the range 2–5.

```json
{
  "maxGroupPanels": 5
}
```

Values outside the 2–5 range are clamped. This replaced the previous per-browser UI selector; the value is now server-controlled and shared by all clients. Legacy `config.json` files that set `maxOpenPanels` are still read — `maxGroupPanels` wins when both are present.

---

### `authToken`

|         |                        |
| ------- | ---------------------- |
| Type    | `string`               |
| Default | _(none — must be set)_ |

Anthropic credential sent with every API request as an `Authorization: Bearer <token>` header. Works against both the official API and Anthropic-compatible proxies. The server warns at startup when this is unset, and API calls fail until it is configured. Can also be filled in from the in-app settings panel.

```json
{
  "authToken": "sk-ant-..."
}
```

---

### `baseUrl`

|         |                               |
| ------- | ----------------------------- |
| Type    | `string`                      |
| Default | `"https://api.anthropic.com"` |

API endpoint the server talks to. Override to point at a proxy or relay. Any trailing slash is stripped during load.

```json
{
  "baseUrl": "https://api.anthropic.com"
}
```

---

### `accessToken`

|         |          |
| ------- | -------- |
| Type    | `string` |
| Default | _(none)_ |

Shared **web access** token (distinct from `authToken` above). When set, every visitor must supply it once via `/?token=<token>` before the UI loads. Auto-generated and enforced when the server binds to a non-loopback host. Pin a stable value here to keep the same token across restarts.

> Note: this field is read at startup but is intentionally **not** rewritable from the in-app settings UI.

```json
{
  "accessToken": "my-shared-secret"
}
```

---

### `logToFile`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `false`   |

When `true`, server logs are written to a file under `<stateDir>/logs/` in addition to stdout.

```json
{
  "logToFile": true
}
```

The runtime log level and scope filter are controlled separately via the `LOG_LEVEL` / `LOG_SCOPES` env vars or `PUT /api/log`, and persisted as `logLevel` / `logScopes`.

---

### `updateCheckRegistry`

|         |                                |
| ------- | ------------------------------ |
| Type    | `string`                       |
| Default | `"https://registry.npmjs.org"` |

npm registry URL the update checker probes for new releases. Set to an empty string to disable the update check entirely (the banner stays hidden and the About tab shows "disabled"). Override to point at a private registry.

```json
{
  "updateCheckRegistry": "https://registry.npmjs.org"
}
```

---

### `updateCheckIntervalMs`

|         |                    |
| ------- | ------------------ |
| Type    | `number`           |
| Default | `43200000` (12 h)  |

Milliseconds between periodic update probes. One value drives both channels: the web host's npm-registry scheduler and the desktop app's release-feed check. Set to `0` to disable periodic checking — the startup probe and manual "Check now" still work. Nonzero values below 60000 are clamped to 60000 by the scheduler. Failed probes back off exponentially (×2, capped at 4× the interval) with ±20% jitter; the next deadline is armed when the previous probe settles.

```json
{
  "updateCheckIntervalMs": 43200000
}
```

---

### `automations.enabled`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Enables persistent automations (scheduled prompts). When `false`, the scheduler performs no runs (due records are deferred and catch up once after re-enabling) and `/api/automations` writes plus the `automation-tools` MCP tools refuse with a disabled error; existing records stay on disk.

```json
{
  "automations": {
    "enabled": true,
    "maxConcurrentRuns": 4
  }
}
```

---

### `automations.maxConcurrentRuns`

|         |          |
| ------- | -------- |
| Type    | `number` |
| Default | `4`      |

Maximum number of due automations the scheduler executes concurrently on one host (integer 1–32). Invalid values warn and keep the default. Automations are stored in `<stateDir>/automations.json` and run only while a web/desktop host process is alive.

---

### `appToolsGit`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Global default for injecting the first-party `git-tools` in-process MCP server (status, log, stage, commit, branch, stash, …) into sessions. The agent can then call `mcp__git-tools__*` tools directly; writes go through the session's normal permission flow. Per-session overrides (`POST /sessions/:id/app-tools`, or the "Let Claude use git tools" toggle in the MCP settings tab) take priority — sessions without an override inherit this value.

Prefer the structured `firstPartyTools["git-tools"].enabled` form for new configs — this boolean is the legacy surface and is folded into that key on load. Configs that still use the pre-rename `firstPartyTools.apptools` key are migrated to `git-tools` automatically.

Set to `false` to stop injecting git tools by default:

```json
{
  "appToolsGit": false
}
```

---

### `maxOutputTokens`

|         |                   |
| ------- | ----------------- |
| Type    | `number` (tokens) |
| Default | `128000`          |

The **global default** for the native provider's per-request output cap (`max_tokens`). `0` = unset, which falls through to the hard fallback `16384`. A profile may override it with its own `maxOutputTokens` ceiling or an exact-model `modelMaxOutputTokens` entry (see **Profile output caps** above); an endpoint model fact or the shipped catalog fact is clamped by this value.

The cap is an upper bound, not a reservation: sending `128000` spends nothing extra unless the model actually emits that many tokens. It feeds the native auto-compact output reserve as `min(cap, 20000)` (the same 20k discipline as the CLI), so a large cap does not move the compaction trigger by the full amount.

**Live for sessions without an override.** The native provider reads the current value on every request, so a config edit lands on the next turn. Profile and per-model caps are spawn-time snapshots instead: Settings → Providers reports the sessions that still hold the old settings and offers the restart action that applies them.

```json
{
  "maxOutputTokens": 128000
}
```

---

### `fileSnapshots`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `true`    |

Enable the shadow-repo snapshot sidecar that powers offline file rewind. When enabled, each session captures a lightweight git snapshot at every user message, allowing files to be restored to any prior message state even after the session has gone dormant or been terminated. When disabled, `GET /sessions/:id/file-snapshots` reports `available: false` with reason `disabled`.

Sessions started outside a git repository are never snapshotted regardless of this flag (they report `available: false` with reason `not-git`).

**Boot-time only.** Although this field is listed in `WRITABLE_CONFIG_KEYS` (so the settings panel and `config set` can write it to `config.json`), the running `SnapshotService` reads it once at construction. A written change takes effect on the next server restart; existing sessions keep their spawn-time behavior.

```json
{
  "fileSnapshots": true
}
```

---

### `fileSnapshotsMaxUntrackedBytes`

|         |                  |
| ------- | ---------------- |
| Type    | `number` (bytes) |
| Default | `2097152` (2 MB) |

Per-file size limit applied **only to untracked files** during each snapshot capture. An untracked file whose byte size exceeds this value is excluded from the snapshot (the file stays in the working directory untouched). Tracked (git-indexed) files are always captured regardless of size. Ignored files are also excluded (via `check-ignore` against the source repo rules).

**Boot-time only.** Same restart requirement as `fileSnapshots` above.

```json
{
  "fileSnapshotsMaxUntrackedBytes": 5242880
}
```

Must be a positive integer.

---

### `autoStart`

|         |           |
| ------- | --------- |
| Type    | `boolean` |
| Default | `false`   |

Daemon auto-start **desired state**. Managed by `POST /api/daemon/enable|disable` and the
`claude-react-web daemon install|uninstall` commands, which also perform the OS-level
registration (the actual state). Setting it directly (PUT /config) records intent only and
does NOT register or unregister anything — a mismatch is surfaced as `drift` by
`GET /api/daemon/status`.

---

## Priority order

Configuration values are resolved in this order (highest priority first):

1. **CLI flags** — `--model`, etc.
2. **`config.json`** — the file described above
3. **Built-in defaults** — hardcoded in `server/config.ts`

## Terminal commands

Running `claude-react-web <command>` manages config without the browser —
single-shot, headless, and scriptable (`--json` for structured output, `--yes`
to confirm destructive verbs, `--state-dir <path>` to target a non-default
state dir):

- `claude-react-web mcp …` — list / add / update / remove / enable / disable /
  test global MCP servers (`mcp-config.json`)
- `claude-react-web marketplace …` — add / list / remove agent-plugin
  marketplaces (`marketplaces.json`)
- `claude-react-web app-plugin …` — manage App Plugin marketplaces and
  installed App Plugins (`app-plugins/`)
- `claude-react-web config get|set` — read (tokens masked) / update writable
  keys of `config.json`
- `claude-react-web sessions list|delete` — persisted session management
- `claude-react-web daemon install|uninstall|status|start|stop` — daemon
  auto-start management (see below)
- `claude-react-web doctor` — local environment checks (exit 0 when healthy)
- `claude-react-web update` — npm-registry update check

### Daemon auto-start

```bash
claude-react-web daemon install      # register OS auto-start + start the daemon now
claude-react-web daemon status       # registration + daemon/server state (works offline)
claude-react-web daemon stop         # stop the supervised server (daemon keeps running)
claude-react-web daemon start        # start the daemon now
claude-react-web daemon uninstall    # unregister auto-start AND stop daemon + server
```

`daemon install` is NOT the same as the settings-panel toggle: install and the panel toggle
map to enable/disable, which only register/unregister the OS entry. `uninstall` additionally
stops the running daemon and server. Logs land in `<stateDir>/daemon/daemon.log` (daemon)
and `<stateDir>/daemon/server.log` (supervised server).

`config set` only accepts the writable keys listed under `WRITABLE_CONFIG_KEYS`
in `server/config.ts` (the same set the in-app settings panel can change);
`authToken` / `accessToken` are never writable from the command line — edit
`config.json` for those. Run `claude-react-web <command> --help` for flags.

## Client-side settings (localStorage)

Some UI layout and behavior constants are stored in the browser's `localStorage` instead of `config.json`. These are per-browser and don't require a server restart:

| Key                                   | Default | Description                                   |
| ------------------------------------- | ------- | --------------------------------------------- |
| `claude-react-web:sidebar-min-px`     | `180`   | Sidebar minimum width (px)                    |
| `claude-react-web:sidebar-max-px`     | `480`   | Sidebar maximum width (px)                    |
| `claude-react-web:panel-min-ratio`    | `0.15`  | Minimum panel width as a fraction of viewport |
| `claude-react-web:follow-debounce-ms` | `150`   | Auto-scroll debounce delay (ms)               |
| `claude-react-web:recent-models-cap`  | `10`    | Max recent models remembered                  |
| `claude-react-web:recent-cwds-cap`    | `10`    | Max recent working directories remembered     |

To change these, open browser DevTools → Application → Local Storage and edit the values directly. All values are clamped to safe ranges at runtime.
