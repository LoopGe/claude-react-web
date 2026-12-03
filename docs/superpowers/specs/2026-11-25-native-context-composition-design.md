# Native provider context composition — design

Date: 2026-11-25
Status: proposed

## Problem

The SettingsPanel Context tab's **Context Composition** table is empty for
`native`-provider sessions. Root cause (proven against live sessions via
appdebug): `NativeSession.getContextUsage()`
(`server/providers/native/native-session.ts`) returns only the lite shape
`{ totalTokens, maxTokens, model, autoCompactThreshold }`. The claude
provider forwards the CLI's rich response, which carries `categories`,
`skills`, `mcpTools`; the client (`src/components/ContextComposition.tsx`)
renders rows ONLY from `categories` (or the legacy `memoryFiles`/`mcpTools`
fallback), so a native payload produces zero rows with no loading/error
hint — a blank area. The same gap empties the Skills tab's token breakdown
(`usage.skills`) and the per-server MCP section (`usage.mcpTools`).

This is a feature gap, not a regression: the native context-window work
(2026-11-14) covered capacity resolution only.

## Reference: how DSH does it

DSH's `packages/llm/token-meter` (decision record
`.agents/notes/implemented/architecture/2026-07-29-projected-token-usage-and-request-context.md`)
established the pattern for a direct-API provider:

- **Heuristic composition, provider-anchored total.** Three buckets
  (system / tools / messages) priced by a fixed-density estimator
  (`chars/4` + per-block/per-message overhead). The occupancy figure is
  anchored to the last real API usage sample; the buckets only proportion
  the display. DSH documents that its estimator systematically underprices
  CJK and JSON schemas, and that the buckets must never be presented as a
  total.
- **Durable incremental projection** with shadow-price events for
  compaction — needed because DSH's UI is projection-driven. Our detailed
  payload is a lazy pull (`GET /sessions/:id/context-usage`, fetched when
  the Context/Skills tab opens), so we do NOT need log events, projection
  state, or shadow prices.

We borrow the anchoring contract and the estimator shape; we keep the
CLI's finer category granularity because the native prompt is already
assembled from named parts.

## Goals

- A native session's Context tab shows the same kind-badged composition
  table as a claude session: System prompt, System tools, MCP tools,
  Skills, Messages, Autocompact buffer, Free space.
- The Skills tab shows `Skills: X/Y loaded, Nk` with per-skill rows; the
  MCP per-server section shows each server's tool-schema tokens.
- The table's used rows sum to the REAL `totalTokens` (provider-anchored),
  not to a heuristic total.
- CJK text is priced at a CJK-appropriate density — Chinese is a core
  usage scenario, and `chars/4` underprices it ~4-6×.
- Zero client changes: the existing kind-driven renderer consumes the
  payload as-is.
- The estimator and assembly live in the neutral native core and pass
  `native/vocabulary/neutrality.test.ts` (no SDK/host imports).

## Non-goals

- **Memory files category.** Native does not load CLAUDE.md/AGENTS.md at
  all today — a separate feature gap. No fabricated zero row; the category
  is simply absent, exactly as the CLI omits categories it has no content
  for.
- **`mcpInstructions`.** Native MCP connections do not surface server
  instructions; omitted.
- **`agents` payload.** Custom agent definitions are not a separately
  priced prompt part today; out of scope.
- **Durable/incremental projection, WS push, live-updating table.** The
  detailed payload stays a lazy one-shot pull with the existing refresh
  paths (tab open, skills reload). Parity with the claude panel's behavior.
- **Deferred MCP tools.** Native injects every discovered tool; there is
  no deferred/awareness-only state, so every `mcpTools` entry is
  `isLoaded: true` and no `deferred` kind rows appear.
- **Exact tokenization** (count_tokens API / tiktoken). Proxy endpoints
  may not support it; heuristic + anchoring is the decided approach.

## Design

### Estimator — `server/providers/native/estimate.ts` (new, neutral)

Pure functions over vocabulary types only (`ContentBlock`, `Message` from
`./vocabulary/`), no SDK/host imports:

- `estimateText(text: string): number` — walk the string; codepoints in
  CJK ranges (CJK Unified Ideographs incl. Extension A, CJK punctuation,
  fullwidth forms, Hiragana/Katakana, Hangul syllables) count **1 token per
  character**; every other character counts **1/4 token**. `Math.ceil` the
  sum. This is the single density rule for ALL priced text, including
  serialized JSON tool schemas (whose descriptions may be Chinese).
- `estimateBlocks(blocks)` — DSH-shaped structural overhead: text/reasoning
  → `estimateText(text) + 4`; tool-call → name/4 + `estimateText(args)` + 4;
  other blocks (image refs, tool results' structured content) →
  `ceil(JSON.stringify(block).length / 4) + 4` reference heuristic (image
  request price is route-owned, same boundary DSH draws).
- `estimateMessage(message)` — `estimateBlocks(content) + 4` role overhead.
- `estimateToolSchema(def)` — `estimateText(JSON.stringify({ name,
  description, input_schema })) + 4`, matching the exact wire shape
  `loop.ts` sends (`{ name, description, input_schema }`).

Constants mirror DSH (`CHARS_PER_TOKEN = 4`, `BLOCK_OVERHEAD = 4`,
`ROLE_OVERHEAD = 4`) so the two harnesses' heuristics stay comparable; the
CJK arm is the deliberate divergence.

### Category assembly — inside `NativeSession.getContextUsage()`

The existing generation-retry loop and the four lite fields stay exactly
as they are (the pump's `liteContextUsageFromSdkUsage` and the manager's
compaction pressure read them). After the generation check, assemble the
breakdown from the SAME parts the next turn will send
(`native-session.ts` turn path, ~line 1483).

**Tool-set authority: the EFFECTIVE list, not the raw discovery snapshot.**
The session already maintains `this.tools` — the persona-filtered main
list produced by `rebuildTools` (field-wise base/persona merge through the
pure `filterToolsForProfile`, `agent-tools.ts`), rebuilt before every turn
and after every live MCP mutation. Price `this.tools` directly; no second
filter site to keep in sync. Split the two tool rows by ownership-map
membership: a tool whose name is a key in `this.mcpToolServers` is an MCP
tool, everything else is builtin. A restrictive persona (allowlist /
denylist / `mcpServers` restriction) therefore prices exactly the schemas
the next request injects, keeping the residual guarantee true for persona
sessions.

| Row (kind) | Source | Price |
|---|---|---|
| System prompt (used) | `baseSystem` + current persona instruction (the `turnSystem` composition minus the skills section) | `estimateText(system) + 4` |
| System tools (used) | effective `this.tools` entries NOT in `mcpToolServers` | Σ `estimateToolSchema` |
| MCP tools (used) | effective `this.tools` entries in `mcpToolServers` | Σ `estimateToolSchema`; row omitted when none |
| Skills (used) | current skill view's `<available_skills>` section | `estimateText(section) + 4`; omitted when empty |
| Messages (used) | **residual**: `max(0, totalTokens − Σ the four estimates above)` | anchored, not estimated |
| Autocompact buffer (buffer) | `maxTokens − autoCompactThreshold` | exact; omitted when threshold is 0 |
| Free space (free) | `max(0, maxTokens − totalTokens − buffer)` | exact |

Row order matches the CLI's canonical order. Names match the CLI's display
names so both providers read identically.

**Residual anchoring is the core decision.** The used rows sum to the real
`totalTokens` by construction; only the split between system/tools/skills
is heuristic. It also makes the call **O(prompt + tools), never
O(history)** — important because the manager fires `getContextUsage` as a
post-turn reconcile/seed probe, not just on tab open. No history walk, no
wire projection, no per-message pricing on the hot path.

**No usage sample yet** (session created, no turn completed):
`totalTokens` is 0; price Messages directly from `this.history` via
`estimateMessage` (normally empty/one queued turn) instead of the residual,
so the pre-first-turn table still shows real system/tools estimates rather
than a negative-clamped zero everywhere.

**Overshoot edge:** if the four estimates exceed `totalTokens` (estimator
runs hot against a very efficient tokenizer), Messages clamps at 0 and the
used-row sum may exceed `totalTokens`. Documented approximation, same
spirit as DSH's "never as a total" — but unlike DSH we DO claim the sum in
the normal case, because the residual makes it true. No scaling/fudging of
the other rows.

**Non-atomicity (accepted, DSH precedent):** `totalTokens` describes the
last completed request; system/tools/skills describe the next one. An MCP
toggle or persona switch between turns pairs a fresh estimate with the
previous sample until the next request reports usage. Nothing makes
decisions from this table (compaction reads the lite fields), so the
approximation is display-only.

### Skills payload

`skills: { includedSkills, totalSkills, tokenCount, skillFrontmatter }`:

- The skill view currently exposes `section()` / `commands()` / `bodyOf()`
  but no listing accessor; add `listing(): { total: number; listed:
  Array<{ name: string; source: SkillScope; line: string }> }` to the view
  so counts and per-skill rows read the SAME policy-applied snapshot the
  section renders. `line` is the exact rendered listing line (`- name:
  description` in the 'on' state, `- name` in 'name-only') — extract the
  line builder so `sectionFor` and `listing` share it. `includedSkills` =
  listed count, `totalSkills` = catalog entry count.
- `tokenCount`: the same Skills-row estimate (one source, no drift).
- `skillFrontmatter[]`: `{ name, source, tokens }` per listed skill;
  `source` is the catalog record's scope (native has no plugin skills —
  `supportsPlugins: false`); `tokens` = `estimateText(line)` — the listing
  line's own price. Convention: per-skill rows approximate the section;
  the `<available_skills>` wrapper and per-line ceil rounding (tens of
  display tokens) are not attributed to any skill, so the rows need not
  sum exactly to `tokenCount`.

### MCP per-server payload

`mcpTools: Array<{ name, serverName, tokens, isLoaded: true }>` — one entry
per EFFECTIVE MCP tool (FQN present in `this.tools`): `name` = the bare
tool name from `NativeMcpToolInfo.name` (NOT the FQN's last segment —
sanitized/hashed FQNs make segment parsing wrong, `shared/mcp-fqn.ts`),
`serverName` = `info.server`, `tokens` = the same per-tool schema estimate
the MCP tools row sums (priced on the wire shape, whose `name` IS the
FQN). The client's case-folded per-server aggregation works unchanged.

### What does NOT change

- Client: `ContextComposition.tsx`, `SettingsPanel.tsx`, `ContextUsage`
  type — all already shape-generic.
- Host adapter: `wrapNativeCore` forwards `getContextUsage` results
  verbatim; no adapter change.
- Wire protocol, history ring, pump lite formula, compaction pressure
  math — untouched.
- The claude provider — untouched.

## Constraints

- Neutrality: `estimate.ts` imports only sibling vocabulary + Node
  builtins; `neutrality.test.ts` and `host-free.test.ts` must stay green
  (they scan core production files, so the new module is automatically
  covered).
- The estimator is shared by the composition table, the skills payload,
  and the MCP payload — one density rule, no second pricing path.
- No new per-turn work: assembly happens only inside `getContextUsage`.

## Test plan

- `estimate.test.ts` (new): ASCII density, CJK density (pure Chinese,
  mixed CJK/ASCII, fullwidth punctuation, kana, Hangul), structural
  overheads, tool-schema pricing with a Chinese description, empty inputs.
- `native-session.test.ts` (extend): with a scripted usage sample —
  categories present with correct kinds/order; used rows sum to
  `totalTokens`; buffer/free math; threshold-0 omits buffer; no-sample
  fallback; MCP per-server attribution and `isLoaded`; skills payload
  counts and per-skill token sum; persona instruction included in the
  system price; MCP-less session omits the MCP row; a restrictive persona
  (tool allowlist / denylist / `mcpServers` restriction) prices only the
  effective schemas and the used rows still sum to `totalTokens`.
- `e2e-context-window.test.ts` (extend): after a scripted turn, the
  detailed payload carries a composition whose Messages row absorbs the
  real usage.
- Existing client tests (`ContextComposition.test.tsx`) already pin
  kind-driven rendering — no client changes, no new client tests.
- Gates: `npm run typecheck` (both tsconfigs), `npm run test`, `npm run
  lint`. Manual: open a live native session's Context tab in the running
  app and confirm the table + Skills + MCP sections render.

## Decision record

On implementation, write
`.agents/notes/implemented/feature/2026-11-25-native-context-composition.md`
covering: the residual-anchoring choice (vs DSH's non-summing buckets and
vs a full surface fold), the CJK density divergence from DSH, the
omitted categories (memory files / mcpInstructions / agents) and why, and
the accepted non-atomicity.

## Calls made by the builder (not user-decided)

1. Full scope: composition + skills payload + MCP per-server together
   (one root cause, one estimator; user's standing preference for complete
   solutions).
2. CJK density = 1 token/character (conservative; typical Claude/DeepSeek
   tokenization of Chinese is ~1–1.5 chars/token).
3. No `~` approximation marker in the UI — the claude panel's CLI numbers
   are estimates too and carry no marker; parity wins, and the residual
   makes the total exact anyway.
4. No memory-files row (native loads no memory files; fabricating a zero
   row would advertise a feature that does not exist).