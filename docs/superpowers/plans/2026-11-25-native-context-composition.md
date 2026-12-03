# Native Context Composition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fill the native provider's empty Context Composition table (and the Skills/MCP breakdowns) with a provider-anchored, CJK-aware category payload from `getContextUsage()`.

**Architecture:** A new neutral estimator (`native/estimate.ts`) prices prompt parts at a CJK-aware fixed density. `NativeSession.getContextUsage()` assembles CLI-shaped `categories` from the session's live parts (effective tool list, base system + persona, skills section), with the Messages row as a residual against the real `totalTokens` so used rows sum exactly and the call never walks history. Skills and MCP per-server payloads reuse the same estimates. Zero client changes.

**Tech Stack:** TypeScript, vitest (Node environment for server tests), existing native provider test fixtures.

**Spec:** `docs/superpowers/specs/2026-11-25-native-context-composition-design.md`

## Global Constraints

- Neutrality: `estimate.ts` imports ONLY sibling `./vocabulary/` types + Node builtins. `native/vocabulary/neutrality.test.ts` and `native/host-free.test.ts` must stay green (they auto-scan new core production files). No SDK / `agent-message` / host-frame imports anywhere in native core.
- Zero client changes: `src/components/ContextComposition.tsx`, `SettingsPanel.tsx`, `src/types/context-usage.ts` are NOT modified.
- The four lite fields (`totalTokens`, `maxTokens`, `model`, `autoCompactThreshold`) and the generation-retry loop in `getContextUsage()` stay byte-identical in behavior — the pump's `liteContextUsageFromSdkUsage` and the manager's compaction pressure read them.
- No new per-turn work: assembly happens only inside `getContextUsage()`.
- Diagnostics through `createLogger(scope)`, never bare `console.*` (CLAUDE.md).
- Review before commit (CLAUDE.md): each task's diff is reviewed (task reviewer in subagent-driven mode, self-review in native mode) before its commit; a whole-branch `code-review` skill run precedes declaring done.
- Commit messages end with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Verify commands: `npm run typecheck` (both tsconfigs), `npm run test`, `npm run lint`. Single-file runs: `npx vitest run <path>`.
- The working tree starts on detached HEAD with UNRELATED uncommitted changes (`package-lock.json`, `server/session-manager.ts`, `src/session-store/message-pipeline.ts`, untracked docs/tests). Before Task 1, create a feature branch from the current HEAD (`git checkout -b feat/native-context-composition`). Never stage those unrelated files — every commit stages only the files its task lists.

## Review Focus

1. **CJK-heavy system prompt / Chinese tool descriptions** — density must price Chinese at ~1 token/char, not chars/4 (a 4-6× underprice would shrink every non-Messages row and inflate the residual). → Task 1 CJK tests; Task 3 Chinese-description schema test.
2. **Restrictive persona (tool allowlist / denylist / mcpServers restriction)** — rows must price the EFFECTIVE `this.tools`, not the raw discovery snapshot, or the used-row sum systematically exceeds `totalTokens`. → Task 3 persona test.
3. **Fresh session, no completed turn, Context tab opened immediately** — no usage sample yet; rows must still render with no negative tokens. → Task 3 no-sample test.
4. **Small context window where `autoCompactThreshold` is 0** — no viable compaction; buffer row must be absent, free-space math must not go negative. → Task 3 threshold-0 test.
5. **MCP server whose name forces a sanitized/hashed FQN (e.g. Chinese server name)** — the per-server payload's `name` must be the bare tool name from `NativeMcpToolInfo.name`, never a parsed FQN segment. → Task 3 hashed-FQN test.

---

### Task 1: Neutral CJK-aware estimator

**Files:**
- Create: `server/providers/native/estimate.ts`
- Test: `server/providers/native/estimate.test.ts`

**Interfaces:**
- Consumes: `ContentBlock`, `Message` types from `./vocabulary/types.js` / `./vocabulary/message.js` (type-only).
- Produces (Task 3 imports these exact names):
  - `estimateText(text: string): number`
  - `estimateBlocks(blocks: readonly ContentBlock[]): number`
  - `estimateMessage(message: { role: string; content: readonly ContentBlock[] }): number`
  - `estimateToolSchema(def: { name: string; description: string; schema: unknown }): number`
  - Constants exported for tests: `CHARS_PER_TOKEN = 4`, `BLOCK_OVERHEAD = 4`, `ROLE_OVERHEAD = 4`.

- [ ] **Step 0: Create the feature branch**

Run: `git checkout -b feat/native-context-composition`
Expected: switched to a new branch; `git status` still shows the unrelated pre-existing changes (leave them unstaged).

- [ ] **Step 1: Write the failing tests** (`estimate.test.ts`)

```ts
import { describe, expect, it } from 'vitest'
import { estimateText, estimateBlocks, estimateMessage, estimateToolSchema } from './estimate.js'

describe('estimateText', () => {
  it('prices ASCII at chars/4, ceiled', () => {
    expect(estimateText('abcd')).toBe(1)
    expect(estimateText('abcde')).toBe(2)
    expect(estimateText('')).toBe(0)
  })
  it('prices CJK ideographs at 1 token per character', () => {
    expect(estimateText('上下文占用')).toBe(5)
    expect(estimateText('测试')).toBe(2)
  })
  it('prices mixed CJK/ASCII per arm', () => {
    // 2 CJK chars (2) + 4 ASCII chars (1) = 3
    expect(estimateText('测试abcd')).toBe(3)
  })
  it('covers CJK punctuation, fullwidth forms, kana and Hangul', () => {
    expect(estimateText('。、')).toBe(2)        // U+3000–303F
    expect(estimateText('ＡＢ')).toBe(2)        // U+FF00–FFEF
    expect(estimateText('あア')).toBe(2)        // U+3040–30FF
    expect(estimateText('한글')).toBe(2)        // U+AC00–D7AF
  })
  it('counts astral codepoints once', () => {
    expect(estimateText('𠮷')).toBe(1)          // CJK Ext B, surrogate pair
  })
})

describe('estimateBlocks / estimateMessage', () => {
  it('adds BLOCK_OVERHEAD per text block and ROLE_OVERHEAD per message', () => {
    expect(estimateBlocks([{ type: 'text', text: 'abcd' }])).toBe(1 + 4)
    expect(estimateMessage({ role: 'user', content: [{ type: 'text', text: 'abcd' }] })).toBe(1 + 4 + 4)
  })
  it('prices tool-call name at chars/4 and arguments at CJK-aware density', () => {
    const blocks = [{ type: 'tool-call', id: 't1', name: 'Read', arguments: '{"路径":"文件"}' }] as never
    // name 4/4=1; args: 2 ASCII quotes+colon+braces... compute via estimateText in the assertion
    expect(estimateBlocks(blocks)).toBe(Math.ceil(4 / 4) + estimateText('{"路径":"文件"}') + 4)
  })
  it('prices unknown/image blocks structurally', () => {
    const block = { type: 'image', attachment: { id: 'sha256:' + 'a'.repeat(64) } } as never
    expect(estimateBlocks([block])).toBe(Math.ceil(JSON.stringify(block).length / 4) + 4)
  })
})

describe('estimateToolSchema', () => {
  it('prices the wire shape {name, description, input_schema}', () => {
    const def = { name: 'Read', description: 'Read a file', schema: { type: 'object' } }
    expect(estimateToolSchema(def)).toBe(estimateText(JSON.stringify({ name: 'Read', description: 'Read a file', input_schema: { type: 'object' } })) + 4)
  })
  it('prices a Chinese description at CJK density', () => {
    const def = { name: '工具', description: '读取文件内容', schema: {} }
    const priced = estimateToolSchema(def)
    expect(priced).toBeGreaterThan(JSON.stringify(def).length / 4) // chars/4 would underprice
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native/estimate.test.ts`
Expected: FAIL — cannot resolve `./estimate.js`.

- [ ] **Step 3: Implement `estimate.ts`**

Signatures per the Interfaces block. The density algorithm (the one part tests don't fully determine):

```ts
const CJK_RANGES: Array<[number, number]> = [
  [0x3000, 0x303f], [0x3040, 0x30ff], [0x3400, 0x4dbf],
  [0x4e00, 0x9fff], [0xac00, 0xd7af], [0xff00, 0xffef],
  [0x20000, 0x2a6df],
]
function isCjk(cp: number): boolean {
  return CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)
}
export function estimateText(text: string): number {
  let units = 0
  for (const ch of text) units += isCjk(ch.codePointAt(0)!) ? 1 : 1 / CHARS_PER_TOKEN
  return Math.ceil(units)
}
```

`estimateBlocks`: switch on `block.type` — `text`/`reasoning` → `estimateText(block.text) + BLOCK_OVERHEAD`; `tool-call` → `Math.ceil(block.name.length / CHARS_PER_TOKEN) + estimateText(block.arguments) + BLOCK_OVERHEAD`; default → `Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD`. `estimateMessage` → `estimateBlocks(content) + ROLE_OVERHEAD`. `estimateToolSchema` → `estimateText(JSON.stringify({ name: def.name, description: def.description, input_schema: def.schema })) + BLOCK_OVERHEAD`. Module doc comment: DSH-comparable constants, CJK arm is the deliberate divergence, reference-only image pricing (route owns real image cost).

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run server/providers/native/estimate.test.ts`
Expected: PASS (all cases).

- [ ] **Step 5: Neutrality + typecheck**

Run: `npx vitest run server/providers/native/vocabulary/neutrality.test.ts server/providers/native/host-free.test.ts && npm run typecheck`
Expected: PASS — the new module imports only vocabulary types.

- [ ] **Step 6: Self-review the diff, then commit**

```bash
git add server/providers/native/estimate.ts server/providers/native/estimate.test.ts
git commit -m "feat(native): CJK-aware fixed-density token estimator

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: Skill view listing accessor

**Files:**
- Modify: `server/providers/native/skills.ts` (interface `NativeSkillView` ~line 43; `view()` factory ~line 138; `sectionFor` ~line 171)
- Test: `server/providers/native/skills.test.ts`

**Interfaces:**
- Consumes: existing `CatalogEntry`, `stateOf`, `SkillRecord.scope` (`SkillScope` from `shared/skills.js`).
- Produces (Task 3 calls `skillView.listing()`):
  - `NativeSkillView.listing(): { total: number; listed: Array<{ name: string; source: SkillScope; line: string }> }`
  - `line` is the EXACT rendered listing line: `- ${name}: ${description}` for state 'on', `- ${name}` for 'name-only'.

- [ ] **Step 1: Write the failing tests** (append to `skills.test.ts`, using its `writeSkill` / `load` fixtures)

```ts
describe('view.listing', () => {
  it('lists policy-visible skills with their rendered line and scope', async () => {
    await writeSkill('demo', { description: '演示技能' })
    await writeSkill('other')
    const catalog = await load(['demo'])
    const listing = catalog.view(['demo']).listing()
    expect(listing.total).toBe(2)
    expect(listing.listed).toEqual([
      { name: 'demo', source: 'project', line: '- demo: 演示技能' },
    ])
  })
  it('name-only state renders the bare line; off skills are absent', async () => {
    await writeSkill('demo')
    const catalog = await load(undefined) // default = name-only
    expect(catalog.view().listing().listed).toEqual([
      { name: 'demo', source: 'project', line: '- demo' },
    ])
    catalog.applyOverrides({ demo: 'off' })
    expect(catalog.view().listing().listed).toEqual([])
    expect(catalog.view().listing().total).toBe(1)
  })
  it('listing lines reconstruct the section exactly', async () => {
    await writeSkill('a')
    await writeSkill('b')
    const catalog = await load('all')
    const view = catalog.view('all')
    const { listed } = view.listing()
    expect(view.section()).toBe(`<available_skills>\n${listed.map(s => s.line).join('\n')}\n</available_skills>`)
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native/skills.test.ts`
Expected: FAIL — `listing` is not a function.

- [ ] **Step 3: Implement**

Add `listing()` to the `NativeSkillView` interface (import `SkillScope` type from `shared/skills.js`). Extract a private `lineFor(entry: CatalogEntry, policy): string | null` returning the rendered line for 'on'/'name-only' and null otherwise; rewrite `sectionFor` to map `lineFor` over entries (DRY — one line renderer); add private `listingFor(policy)` returning `{ total: this.entries.length, listed: entries.flatMap(e => { const line = this.lineFor(e, policy); return line === null ? [] : [{ name: e.record.name, source: e.record.scope, line }] }) }`. Wire `listing: () => this.listingFor(scopedPolicy)` into the `view()` factory object.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run server/providers/native/skills.test.ts`
Expected: PASS — new cases AND all existing section/commands/bodyOf cases (the `sectionFor` refactor must not change output).

- [ ] **Step 5: Self-review the diff, then commit**

```bash
git add server/providers/native/skills.ts server/providers/native/skills.test.ts
git commit -m "feat(native): skill view listing accessor sharing the section line renderer

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: Rich getContextUsage — categories + skills + mcpTools

**Files:**
- Modify: `server/providers/native/native-session.ts` (`getContextUsage` ~line 1930; imports)
- Test: `server/providers/native/native-session.test.ts` (extend `NativeContextUsage` type ~line 410; new cases near the existing `getContextUsage` tests ~line 652)

**Interfaces:**
- Consumes: Task 1's `estimateText`, `estimateMessage`, `estimateToolSchema`, `ROLE_OVERHEAD`; Task 2's `skillView.listing()`. Session fields already present: `this.tools` (effective ToolDef[]), `this.mcpToolServers` (ReadonlyMap<fqn, {name}>), `this.baseSystem`, `this.currentProfile?.instruction`, `this.currentSkillView()`, `this.lastUsage` (Usage), `this.history` (RequestMessage[]), `this.mcp?.tools()` (NativeMcpToolInfo[]).
- Produces: `getContextUsage()` resolves the existing four fields PLUS:
  - `categories: Array<{ name: string; tokens: number; kind: 'used' | 'buffer' | 'free' }>` — CLI display names, CLI order: `System prompt`, `System tools`, `MCP tools` (omitted when 0), `Skills` (omitted when 0), `Messages`, `Autocompact buffer` (omitted when threshold 0), `Free space`.
  - `skills?: { includedSkills: number; totalSkills: number; tokenCount: number; skillFrontmatter: Array<{ name: string; source: string; tokens: number }> }` — omitted when catalog total is 0.
  - `mcpTools?: Array<{ name: string; serverName: string; tokens: number; isLoaded: true }>` — omitted when no effective MCP tools.

- [ ] **Step 1: Extend the test type and write the failing tests**

Extend `NativeContextUsage` (test-local type) with optional `categories`, `skills`, `mcpTools` matching the Produces shapes. Add a scripted-turn helper next to `textTurn`:

```ts
function pricedTurn(text: string, inputTokens: number): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: inputTokens, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}
```

New cases (all follow the existing fixture pattern: `tempDir`, `providerWithStreamer`/`_testStream`, drain `session.messages`, `enqueueUserMessage(userMsg(...) as never)`, `vi.waitFor` on a result frame, `await session.getContextUsage?.() as NativeContextUsage`, `destroy` in finally):

```ts
it('categories sum to the real totalTokens with a realistic usage sample', async () => {
  // pricedTurn('ok', 100_000); default 200K window / 160K threshold
  const used = usage.categories!.filter(c => c.kind === 'used')
  expect(used.reduce((s, c) => s + c.tokens, 0)).toBe(100_000)
  expect(usage.categories!.map(c => c.name)).toEqual([
    'System prompt', 'System tools', 'Messages', 'Autocompact buffer', 'Free space',
  ])
  const buffer = usage.categories!.find(c => c.kind === 'buffer')!
  expect(buffer.tokens).toBe(40_000)
  expect(usage.categories!.find(c => c.kind === 'free')!.tokens).toBe(60_000)
  const messages = used.find(c => c.name === 'Messages')!
  const others = used.filter(c => c.name !== 'Messages').reduce((s, c) => s + c.tokens, 0)
  expect(messages.tokens).toBe(100_000 - others)
})

it('renders categories before any turn with no negative rows', async () => {
  // fresh session, NO enqueue; getContextUsage immediately
  expect(usage.totalTokens).toBe(0)
  expect(usage.categories!.find(c => c.name === 'System prompt')!.tokens).toBeGreaterThan(0)
  expect(usage.categories!.find(c => c.name === 'Messages')!.tokens).toBe(0)
  expect(usage.categories!.every(c => c.tokens >= 0)).toBe(true)
})

it('clamps Messages at 0 when estimates exceed the sample', async () => {
  // textTurn('x') reports input 10 — far below the prompt estimate
  expect(usage.categories!.find(c => c.name === 'Messages')!.tokens).toBe(0)
  expect(usage.categories!.every(c => c.tokens >= 0)).toBe(true)
})

it('omits the buffer row when the threshold is 0', async () => {
  // resolverOf(async () => ({ contextWindow: 16_000, source: 'endpoint' })); pricedTurn('ok', 8_000)
  expect(usage.categories!.some(c => c.kind === 'buffer')).toBe(false)
  expect(usage.categories!.find(c => c.kind === 'free')!.tokens).toBe(8_000)
})

it('prices only the persona-effective tools and keeps the sum invariant', async () => {
  // agentStoreOf({ reviewer: agentDefinition({ tools: ['Read', 'Skill'], disallowedTools: ['Bash'] }) })
  // createSession({ agent: 'reviewer', ... }); capturingStreamer([pricedTurn('ok', 100_000)], requests)
  const wireTools = requests[0].tools as Array<{ name: string; description: string; input_schema: unknown }>
  const expectedToolTokens = wireTools.reduce((s, t) => s + estimateToolSchema({ name: t.name, description: t.description, schema: t.input_schema }), 0)
  const toolRows = usage.categories!.filter(c => c.name === 'System tools' || c.name === 'MCP tools')
  expect(toolRows.reduce((s, c) => s + c.tokens, 0)).toBe(expectedToolTokens)
  expect(requests[0].system).toContain('REVIEW-PROMPT')
  expect(usage.categories!.filter(c => c.kind === 'used').reduce((s, c) => s + c.tokens, 0)).toBe(100_000)
})

it('reports MCP per-server tokens with bare names and matches the MCP row', async () => {
  // mcpServers: { a: { type: 'sdk', instance: echoServer() } }; pricedTurn('ok', 100_000)
  expect(usage.mcpTools).toEqual([
    { name: 'echo', serverName: 'a', tokens: expect.any(Number), isLoaded: true },
  ])
  const mcpRow = usage.categories!.find(c => c.name === 'MCP tools')!
  expect(mcpRow.tokens).toBe(usage.mcpTools!.reduce((s, t) => s + t.tokens, 0))
  expect(usage.categories!.filter(c => c.kind === 'used').reduce((s, c) => s + c.tokens, 0)).toBe(100_000)
})

it('uses the bare tool name when the server name forces a hashed FQN', async () => {
  // mcpServers: { '测试服务器': { type: 'sdk', instance: echoServer('测试服务器') } }
  expect(usage.mcpTools![0].name).toBe('echo')
  expect(usage.mcpTools![0].serverName).toBe('测试服务器')
})

it('reports the skills payload from the same policy-applied listing', async () => {
  // writeProjectSkill(dir, 'demo'); createSession providerExtras.sdkOptions.skills = 'all'; pricedTurn('ok', 100_000)
  const skillsRow = usage.categories!.find(c => c.name === 'Skills')!
  expect(usage.skills).toMatchObject({ includedSkills: 1, totalSkills: 1, tokenCount: skillsRow.tokens })
  expect(usage.skills!.skillFrontmatter).toEqual([
    { name: 'demo', source: 'project', tokens: estimateText('- demo: demo description') },
  ])
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native/native-session.test.ts -t 'categories'`
Expected: FAIL — `categories` undefined.

- [ ] **Step 3: Implement the assembly in `getContextUsage()`**

Keep the generation-retry loop and the four lite fields exactly as they are. After `const usage = this.lastUsage` and the `totalTokens` computation, assemble (all reads are synchronous snapshots of live session state):

```ts
const skillView = this.currentSkillView()
const skillSection = skillView.section()
const persona = this.currentProfile?.instruction
const system = persona ? `${this.baseSystem}\n\n${persona}` : this.baseSystem
const systemTokens = estimateText(system) + ROLE_OVERHEAD
const skillTokens = skillSection ? estimateText(skillSection) + ROLE_OVERHEAD : 0
const isMcp = (name: string) => this.mcpToolServers.has(name)
const builtinTools = this.tools.filter(t => !isMcp(t.name))
const mcpTools = this.tools.filter(t => isMcp(t.name))
const systemToolsTokens = builtinTools.reduce((s, t) => s + estimateToolSchema(t), 0)
// Per-FQN prices computed ONCE, shared by the MCP row and the payload:
const mcpPrices = new Map(mcpTools.map(t => [t.name, estimateToolSchema(t)]))
const mcpToolsTokens = [...mcpPrices.values()].reduce((s, n) => s + n, 0)
const estimated = systemTokens + skillTokens + systemToolsTokens + mcpToolsTokens
const messagesTokens = totalTokens > 0
  ? Math.max(0, totalTokens - estimated)
  : this.history.reduce((s, m) => s + estimateMessage(m), 0)
const bufferTokens = autoCompactThreshold > 0 ? maxTokens - autoCompactThreshold : 0
const freeTokens = Math.max(0, maxTokens - totalTokens - bufferTokens)
```

(`estimateToolSchema(t)` works on a ToolDef directly — its `schema` field is the def's; the wire shape's `input_schema` is `def.schema`, same value.) Build `categories` in CLI order with the omit rules from Produces. `skills` payload from `skillView.listing()` (omit when `total === 0`); `skillFrontmatter` tokens = `estimateText(line)`. `mcpTools` payload: `this.mcp?.tools() ?? []` filtered to FQNs in `mcpPrices`, mapped to `{ name: info.name, serverName: info.server, tokens: mcpPrices.get(info.fqn)!, isLoaded: true }` (omit when empty). Return `{ ...existingFour, categories, ...(skills ? { skills } : {}), ...(mcpPayload.length ? { mcpTools: mcpPayload } : {}) }`.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run server/providers/native/native-session.test.ts`
Expected: PASS — new cases AND all existing getContextUsage / reconcile / context-window cases (lite fields unchanged).

- [ ] **Step 5: Full native suite + neutrality + typecheck**

Run: `npx vitest run server/providers/native/ && npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Self-review the diff, then commit**

```bash
git add server/providers/native/native-session.ts server/providers/native/native-session.test.ts
git commit -m "feat(native): provider-anchored context composition in getContextUsage

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: E2E pin, decision record, full gates

**Files:**
- Modify: `server/providers/native/e2e-context-window.test.ts`
- Create: `.agents/notes/implemented/feature/2026-11-25-native-context-composition.md`

**Interfaces:**
- Consumes: Task 3's rich `getContextUsage()` payload.
- Produces: durable decision record; green full gates.

- [ ] **Step 1: Extend the e2e test**

Read `e2e-context-window.test.ts` first; follow its existing scripted-turn pattern. Add one case: after a scripted turn with a realistic usage sample, `getContextUsage()` carries `categories` whose used rows sum to `totalTokens`, and a `Messages` row exists. (Mirror Task 3's sum assertion; the e2e pins the wiring through the real provider composition root, not just the unit fixture.)

- [ ] **Step 2: Run the e2e file**

Run: `npx vitest run server/providers/native/e2e-context-window.test.ts`
Expected: PASS.

- [ ] **Step 3: Write the decision record**

`.agents/notes/implemented/feature/2026-11-25-native-context-composition.md` per `.agents/notes/README.md` frontmatter contract. Cover: residual anchoring (vs DSH's non-summing buckets and vs a full O(history) surface fold — the residual keeps the post-turn reconcile probe O(prompt+tools)); the CJK density divergence from DSH's chars/4; effective-tool-list authority (persona filter); omitted categories (memory files — native loads none; mcpInstructions — unsupported; agents — not a priced prompt part) and the accepted last-request/next-request non-atomicity (DSH precedent). Link the spec and DSH's note path.

- [ ] **Step 4: Validate notes structure + full gates**

Run: `npm run verify:agent-notes && npm run typecheck && npm run test && npm run lint`
Expected: all PASS.

- [ ] **Step 5: Manual verification in the running app**

The dev server (tsx watch) reloads on the server changes. Open a live native session's Settings → Context tab: the composition table renders kind-badged rows; the Skills tab shows `Skills: X/Y loaded`; the MCP section lists servers. Compare against a claude session's panel for parity. (If no native session is live, create one on a native profile and send a message first.)

- [ ] **Step 6: Whole-branch code-review, then commit**

Run the `code-review` skill on the full diff since the plan's first commit; verify and fix any confirmed findings (re-review non-trivial fixes). Then:

```bash
git add server/providers/native/e2e-context-window.test.ts .agents/notes/implemented/feature/2026-11-25-native-context-composition.md
git commit -m "test(native): e2e context-composition pin + decision record

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```