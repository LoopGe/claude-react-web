# Declarative Agent Presets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a YAML file the single source of truth for a custom agent preset, and let a new session be composed from that preset (persona, tool servers, contribution sources, MCP servers, runtime) without introducing a per-session plugin runtime.

**Architecture:** A preset document contains the existing agent-definition fields plus an optional `composition` block. `PresetStore` scans `<stateDir>/presets/*.yml`, migrates the legacy `agent-definitions.json`, compiles each preset to the existing `StoredAgentDefinition` read surface, and exposes raw YAML for editing. `PresetResolver` turns a preset's `composition` into the existing session-create options; the session manager persists the resolved values in `SessionMeta`, so resume never depends on the preset file. Composition is create-time only; a running session can still switch personas but keeps its tool/MCP/source set.

**Tech Stack:** TypeScript, Hono, React, Vitest, `yaml` (already a dependency), existing `StoredAgentDefinition`, `SessionManager`, `ContributionRegistry`, `ToolServerRegistry`, `McpConfigStore`.

## Global Constraints

- Only one provider is registered: `native`. Do not add provider-name branches.
- `StoredAgentDefinition` stays lockstepped with the vendored SDK `AgentDefinition`; do not add fields to it. Preset-only fields live in `AgentPresetDocument.composition` and are stripped at compile time.
- Native core speaks only the neutral vocabulary; do not import `StoredAgentDefinition` types into wire code except through existing neutral modules.
- No new WebSocket frame types. New REST routes are ordinary Hono routes.
- YAML is the only writable truth for user presets after migration. `agent-definitions.json` is read once and renamed on success.
- Composition applies at session creation. Never recompose a running session from an edited preset.
- Explicit create-body fields win over preset-derived values; preset values win over global defaults.
- Preset names are immutable after creation. Renaming means create a new preset.
- All user-visible strings go through i18n dictionaries (zh + en at minimum).
- Every task follows TDD: write the failing test, watch it fail, implement minimally, watch it pass, commit.
- Run `npm run typecheck`, the covering Vitest files, and `npm run lint` before claiming a task complete.

---

### Task 1: Shared preset schema, YAML parser, compiler, merge

**Files:**
- Create: `shared/agent-preset.ts`
- Test: `shared/agent-preset.test.ts`

**Interfaces:**
- Consumes: `StoredAgentDefinition`, `AgentMcpServerSpec`, `SdkAgentPermissionMode`, `SessionHooksConfig` from existing shared modules; `yaml`'s `parseDocument`, `LineCounter`, `stringify`.
- Produces:
  - `AGENT_PRESET_VERSION = 1`
  - `type AgentPresetSelection = 'inherit' | 'none' | string[]`
  - `interface AgentPresetComposition { extends?: string; toolServers?: Record<string, boolean>; contributionSources?: AgentPresetSelection; mcpServers?: AgentPresetSelection; thinking?: AgentPresetThinking }`
  - `interface AgentPresetDocument` (flat agent fields + `version`, `name`, `enabled`, `composition`)
  - `interface AgentPresetDiagnostic { path: string; message: string; severity: 'error' | 'warning'; line?: number; column?: number }`
  - `parseAgentPresetYaml(yaml: string): { doc?: AgentPresetDocument; diagnostics: AgentPresetDiagnostic[] }`
  - `validateAgentPresetDocument(raw: unknown): { ok: true; value: AgentPresetDocument } | { ok: false; diagnostics: AgentPresetDiagnostic[] }`
  - `serializeAgentPreset(doc: AgentPresetDocument): string`
  - `compileAgentPreset(doc, meta?: { createdAt?: number; updatedAt?: number }): StoredAgentDefinition`
  - `mergeAgentPresets(base, child): AgentPresetDocument`
  - `emptyComposition(): AgentPresetComposition`

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect } from 'vitest'
import {
  parseAgentPresetYaml,
  validateAgentPresetDocument,
  serializeAgentPreset,
  compileAgentPreset,
  mergeAgentPresets,
} from './agent-preset.js'

const minimal = `version: 1
name: reviewer
enabled: true
description: Reviews code
prompt: You are a reviewer.
`

describe('parseAgentPresetYaml', () => {
  it('parses a minimal preset and keeps defaults', () => {
    const { doc, diagnostics } = parseAgentPresetYaml(minimal)
    expect(diagnostics).toEqual([])
    expect(doc).toMatchObject({ version: 1, name: 'reviewer', enabled: true })
  })
  it('reports unknown fields with a path', () => {
    const { doc, diagnostics } = parseAgentPresetYaml(minimal + 'surprise: true\n')
    expect(doc).toBeUndefined()
    expect(diagnostics).toEqual([expect.objectContaining({ path: 'surprise', severity: 'error' })])
  })
  it('reports YAML syntax errors with a line', () => {
    const { diagnostics } = parseAgentPresetYaml('version: [\n')
    expect(diagnostics[0]).toMatchObject({ severity: 'error' })
    expect(diagnostics[0]?.line).toBeGreaterThan(0)
  })
  it('rejects a future version', () => {
    const { diagnostics } = parseAgentPresetYaml(minimal.replace('version: 1', 'version: 2'))
    expect(diagnostics[0]?.message).toContain('version')
  })
  it('rejects empty prompt/description', () => {
    const { diagnostics } = parseAgentPresetYaml(minimal.replace('Reviews code', '""'))
    expect(diagnostics.some((d) => d.path === 'description')).toBe(true)
  })
})

describe('serializeAgentPreset / compileAgentPreset', () => {
  it('round-trips a preset through YAML', () => {
    const { doc } = parseAgentPresetYaml(minimal)
    const again = parseAgentPresetYaml(serializeAgentPreset(doc!)).doc
    expect(again).toEqual(doc)
  })
  it('compiles only agent fields', () => {
    const { doc } = parseAgentPresetYaml(minimal + `composition:\n  toolServers:\n    git-tools: true\n`)
    const def = compileAgentPreset(doc!, { createdAt: 1, updatedAt: 2 })
    expect(def).toMatchObject({ name: 'reviewer', enabled: true, createdAt: 1, updatedAt: 2 })
    expect(def).not.toHaveProperty('composition')
    expect(def).not.toHaveProperty('version')
  })
})

describe('mergeAgentPresets', () => {
  it('child overrides scalars and arrays, merges toolServers', () => {
    const base = parseAgentPresetYaml(minimal + `tools: [Read]\ncomposition:\n  toolServers:\n    git-tools: true\n  mcpServers: [github]\n`).doc!
    const childDoc = parseAgentPresetYaml(`version: 1\nname: child\nenabled: true\ndescription: d\nprompt: p\ntools: [Grep]\ncomposition:\n  toolServers:\n    skills-tools: false\n`).doc!
    const merged = mergeAgentPresets(base, childDoc)
    expect(merged.name).toBe('child')
    expect(merged.tools).toEqual(['Grep'])
    expect(merged.composition?.toolServers).toEqual({ 'git-tools': true, 'skills-tools': false })
    expect(merged.composition?.mcpServers).toEqual(['github'])
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run shared/agent-preset.test.ts`
Expected: FAIL with "Cannot find module './agent-preset.js'".

- [ ] **Step 3: Implement `shared/agent-preset.ts`**

Required details:
- Known top-level keys are exactly: `version`, `name`, `enabled`, `description`, `prompt`, `tools`, `disallowedTools`, `model`, `mcpServers`, `criticalSystemReminder_EXPERIMENTAL`, `skills`, `initialPrompt`, `maxTurns`, `autoCompactWindow`, `background`, `omitClaudeMd`, `memory`, `effort`, `permissionMode`, `observer`, `observerMessage`, `hooks`, `composition`.
- `composition` known keys: `extends`, `toolServers`, `contributionSources`, `mcpServers`, `thinking`.
- Use `parseDocument(text, { uniqueKeys: true, lineCounter: new LineCounter() })`; map `doc.errors` via `lineCounter.linePos(err.pos[0])`.
- Convert `doc.toJS({ maxAliasCount: 100 })`; reject non-object/array roots.
- Validate with explicit checks, pushing `{ path, message, severity: 'error' }`. Use `isSdkAgentPermissionMode` for `permissionMode`; reuse `validateSessionHooksConfig` for `hooks` and emit each validation error with its path.
- `thinking` accepts `'adaptive'`, `{ type: 'adaptive' }`, `{ type: 'disabled' }`, or `{ type: 'enabled', budgetTokens?: number }`; reject anything else.
- `serializeAgentPreset` builds an ordered plain object (version, name, enabled, description, prompt, then optional fields, then composition) and returns `stringify(obj, { lineWidth: 0 })` with a trailing newline.
- `compileAgentPreset` returns `{ name, enabled, description, prompt, ...optionalAgentFields, createdAt: meta?.createdAt ?? 0, updatedAt: meta?.updatedAt ?? 0 }`, omitting `composition` and `version`.
- `mergeAgentPresets(base, child)`:
  - start from a copy of base; for every agent field except `name`, `enabled`, `composition`, overwrite when the child value is not `undefined`;
  - `composition` = base composition, then child keys; `toolServers` merged key-by-key; `extends` dropped; scalars/lists from child replace.
- `emptyComposition()` returns `{}`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run shared/agent-preset.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck`
Expected: PASS.
```bash
git add shared/agent-preset.ts shared/agent-preset.test.ts
git commit -m "feat(presets): add declarative agent preset schema and compiler"
```

---

### Task 2: Preset store read path, built-ins, `extends` resolution

**Files:**
- Create: `server/preset-store.ts`
- Create: `server/preset-builtins.ts`
- Test: `server/preset-store.test.ts`
- Modify: `shared/agent-definitions.ts` (add `AgentStoreReadSurface` interface)
- Modify: `server/providers/native/agent-lookup.ts` (import/re-export the shared interface instead of defining its own)

**Interfaces:**
- Consumes: `parseAgentPresetYaml`, `compileAgentPreset`, `mergeAgentPresets`, `AgentPresetDocument`, `AgentPresetDiagnostic` from Task 1; `StoredAgentDefinition`; `coerceStoredAgentDefinition` from `server/agent-definition-store.ts` for legacy migration (Task 3).
- Produces:
  - `interface StoredAgentPreset { doc: AgentPresetDocument; yaml: string; path: string | null; source: 'builtin' | 'custom'; diagnostics: AgentPresetDiagnostic[]; updatedAt: number; hash: string }`
  - `interface PresetStoreOptions { stateDir?: string; builtins?: readonly string[] }`
  - `class PresetStore implements AgentStoreReadSurface` with:
    - `load(): Promise<StoredAgentPreset[]>`
    - `listPresets(): StoredAgentPreset[]`
    - `getPreset(name: string): StoredAgentPreset | undefined`
    - `resolveDoc(name: string): { doc: AgentPresetDocument; chain: string[]; diagnostics: AgentPresetDiagnostic[] } | undefined`
    - `get/has/list/getEnabledDefinitions` (sync read surface)
    - `syncFromDisk(): Promise<void>`
    - `presetsDir` getter for tests
- Built-in YAML: one `read-only` preset with `tools: [Read, Grep, Glob]`, `permissionMode: default`, a short English prompt, and empty composition. Keep it in `server/preset-builtins.ts` as a template string. (`plan` is retired and rejected by `isSdkAgentPermissionMode`; do not use it.)

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PresetStore } from './preset-store.js'

const builtin = `version: 1
name: builtin-review
enabled: true
description: Built in
prompt: You review.
`

function makeStore(extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-preset-'))
  const store = new PresetStore({ stateDir: dir, builtins: [builtin, ...extra] })
  return { dir, store }
}
function writePreset(dir: string, file: string, text: string) {
  mkdirSync(join(dir, 'presets'), { recursive: true })
  writeFileSync(join(dir, 'presets', file), text, 'utf8')
}

describe('PresetStore read path', () => {
  it('loads built-ins and custom files', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'reviewer.yml', `version: 1\nname: reviewer\nenabled: true\ndescription: R\nprompt: P\n`)
    await store.load()
    expect(store.listPresets().map((p) => p.doc.name).sort()).toEqual(['builtin-review', 'reviewer'])
    expect(store.get('reviewer')?.prompt).toBe('P')
  })

  it('lets a custom preset shadow a built-in with the same name', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'shadow.yml', `version: 1\nname: builtin-review\nenabled: true\ndescription: Custom\nprompt: Custom prompt\n`)
    await store.load()
    expect(store.get('builtin-review')?.description).toBe('Custom')
    expect(store.listPresets().find((p) => p.doc.name === 'builtin-review')?.source).toBe('custom')
  })

  it('excludes broken files from the read surface but keeps diagnostics', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'broken.yml', 'version: 1\nname: broken\nenabled: true\n')
    await store.load()
    expect(store.get('broken')).toBeUndefined()
    expect(store.listPresets().find((p) => p.doc.name === 'broken')?.diagnostics.length).toBeGreaterThan(0)
  })

  it('resolves extends and rejects cycles', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'base.yml', `version: 1\nname: base\nenabled: true\ndescription: B\nprompt: P\ntools: [Read]\ncomposition:\n  toolServers:\n    git-tools: true\n`)
    writePreset(dir, 'child.yml', `version: 1\nname: child\nenabled: true\ndescription: C\nprompt: P\ntools: [Grep]\ncomposition:\n  extends: base\n  mcpServers: [github]\n`)
    await store.load()
    const resolved = store.resolveDoc('child')
    expect(resolved?.chain).toEqual(['base', 'child'])
    expect(resolved?.doc.tools).toEqual(['Grep'])
    expect(resolved?.doc.composition?.toolServers).toEqual({ 'git-tools': true })
    expect(resolved?.doc.composition?.mcpServers).toEqual(['github'])

    writePreset(dir, 'a.yml', `version: 1\nname: a\nenabled: true\ndescription: A\nprompt: P\ncomposition:\n  extends: b\n`)
    writePreset(dir, 'b.yml', `version: 1\nname: b\nenabled: true\ndescription: B\nprompt: P\ncomposition:\n  extends: a\n`)
    await store.syncFromDisk()
    expect(store.resolveDoc('a')?.diagnostics.some((d) => d.message.includes('cycle'))).toBe(true)
    expect(store.get('a')).toBeUndefined()
  })

  it('strips bookkeeping from getEnabledDefinitions and filters disabled', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'off.yml', `version: 1\nname: off\nenabled: false\ndescription: O\nprompt: P\n`)
    await store.load()
    const defs = store.getEnabledDefinitions()
    expect(Object.keys(defs)).toEqual(['builtin-review'])
    expect(defs['builtin-review']).not.toHaveProperty('name')
    expect(defs['builtin-review']).not.toHaveProperty('enabled')
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run server/preset-store.test.ts`
Expected: FAIL with "Cannot find module './preset-store.js'".

- [ ] **Step 3: Implement `PresetStore` read path**

Required details:
- `shared/agent-definitions.ts`: add

```ts
export interface AgentStoreReadSurface {
  get(name: string): StoredAgentDefinition | undefined
  has(name: string): boolean
  list(): StoredAgentDefinition[]
  getEnabledDefinitions(): Record<string, Omit<StoredAgentDefinition, 'name' | 'enabled' | 'createdAt' | 'updatedAt'>>
}
```
- `server/providers/native/agent-lookup.ts`: replace its local interface with `import type { AgentStoreReadSurface } from '../../../shared/agent-definitions.js'` and re-export it if existing consumers import it from there.
- `PresetStore.load()`:
  1. `this.presetsDir = join(stateDir, 'presets')`; `mkdir(recursive)`.
  2. Parse built-ins (source `'builtin'`, path `null`).
  3. Scan `*.yml`/`*.yaml` in `presetsDir` (non-recursive, sorted), read text, parse, source `'custom'`, path absolute, `updatedAt = stat.mtimeMs`, `hash = createHash('sha256').update(text).digest('hex')`.
  4. Custom wins on name; built-in with the same name is dropped from the active map. Record a warning on the built-in record (or a store-level diagnostic) — keep it simple: mark the shadowed built-in `diagnostics` with a warning.
  5. `resolveDoc(name)`: recursive `extends` with a visited set and max depth 8; merge with `mergeAgentPresets`; return `{ doc, chain, diagnostics }`. Missing base or cycle adds an error diagnostic and returns `undefined` or a doc with errors; `get` must return `undefined` when diagnostics contain errors.
  6. `get(name)`: `resolveDoc` → `compileAgentPreset(doc, { createdAt: 0, updatedAt: preset.updatedAt })`; return undefined for disabled? No — `get` returns disabled too; `getEnabledDefinitions` filters.
  7. `list()`: compiled valid presets, custom wins.
  8. `getEnabledDefinitions()`: enabled only, strip bookkeeping exactly like `enabledAgentDefinition`.
- Keep all maps in fields; `syncFromDisk()` re-scans and swaps them atomically (build new maps, then assign).

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run server/preset-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck`
Expected: PASS.
```bash
git add shared/agent-definitions.ts server/providers/native/agent-lookup.ts server/preset-store.ts server/preset-builtins.ts server/preset-store.test.ts
git commit -m "feat(presets): load YAML presets with extends and read surface"
```

---

### Task 3: Preset store writes, atomic files, legacy migration

**Files:**
- Modify: `server/json-file-store.ts` (export `writeTextAtomic` beside `writeAtomic`)
- Modify: `server/preset-store.ts`
- Test: `server/preset-store.test.ts` (extend)

**Interfaces:**
- Produces:
  - `createFromMinimal(input: { name: string; description: string; prompt?: string }): Promise<StoredAgentPreset>`
  - `write(name: string, yaml: string): Promise<StoredAgentPreset>`
  - `remove(name: string): Promise<void>`
  - `flush(): Promise<void>` (no-op; immediate writes)
  - `migrateLegacyDefinitions(): Promise<{ migrated: string[]; skipped: string[] }>`
- Uses `acquireFileWriteLease` from `server/file-lease.ts` around each write; use `writeTextAtomic`.

- [ ] **Step 1: Write the failing tests**

Extend `server/preset-store.test.ts`:

```ts
import { readFileSync, existsSync } from 'node:fs'

it('creates a minimal preset file and is immediately readable', async () => {
  const { dir, store } = makeStore()
  await store.load()
  const created = await store.createFromMinimal({ name: 'quick', description: 'Quick one' })
  expect(created.doc.prompt).toContain('quick')
  expect(existsSync(join(dir, 'presets'))).toBe(true)
  expect(store.get('quick')?.description).toBe('Quick one')
  expect(readFileSync(created.path!, 'utf8')).toContain('version: 1')
})

it('refuses to rename or overwrite a built-in', async () => {
  const { store } = makeStore()
  await store.load()
  await expect(store.write('builtin-review', 'version: 1\nname: other\n')).rejects.toThrow()
  await expect(store.remove('builtin-review')).rejects.toThrow()
})

it('rejects a save whose YAML name differs from the route name', async () => {
  const { store } = makeStore()
  await store.load()
  await expect(store.write('quick', `version: 1\nname: other\nenabled: true\ndescription: D\nprompt: P\n`)).rejects.toThrow()
})

it('migrates legacy agent-definitions.json once and keeps a backup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-'))
  const legacy = { name: 'legacy', enabled: true, description: 'Old', prompt: 'Old prompt', createdAt: 1, updatedAt: 1, tools: ['Read'] }
  writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')
  const store = new PresetStore({ stateDir: dir, builtins: [] })
  await store.load()
  expect(store.get('legacy')?.tools).toEqual(['Read'])
  expect(existsSync(join(dir, 'agent-definitions.json.migrated'))).toBe(true)
  expect(existsSync(join(dir, 'agent-definitions.json'))).toBe(false)

  const second = new PresetStore({ stateDir: dir, builtins: [] })
  await second.load()
  expect(second.get('legacy')?.prompt).toBe('Old prompt')
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run server/preset-store.test.ts`
Expected: FAIL on the new cases.

- [ ] **Step 3: Implement writes and migration**

Required details:
- `writeTextAtomic(dir, file, text)` in `server/json-file-store.ts`: same tmp-name + chmod + `renameWithRetry` as `writeAtomic`, but writes `text` with `utf8` and `mode: 0o600`.
- File naming: `safeFileName(name) = name.trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) + '-' + sha256(name).slice(0, 8) + '.yml'`. This is deterministic for a name, so updates find the file.
- `createFromMinimal`: build `{ version: 1, name, enabled: true, description, prompt: prompt?.trim() || \`You are ${name}. ${description}\`.trim() }`, validate, check name not taken, write, rescan.
- `write(name, yaml)`: parse; error if diagnostics; error if `doc.name !== name`; error if source is builtin; error if name has `/\` or `\n`; write via lease; rescan.
- `remove(name)`: error if builtin or missing; `fs.rm`; rescan.
- `migrateLegacyDefinitions()`:
  1. If `agent-definitions.json` absent → `{ migrated: [], skipped: [] }`.
  2. Read/parse array; for each entry use `coerceStoredAgentDefinition`. If null → skipped.
  3. If a preset with the same name already exists → skipped.
  4. Build an `AgentPresetDocument` from the definition (`version: 1`, copy agent fields, `composition: {}`) and `write` it (but skip the rescan per item; write files directly).
  5. After all writes succeed, `fs.rename(json, json + '.migrated')`.
  6. On any write failure, leave the JSON in place and return the error-throwing behavior (load logs and continues with built-ins/custom; next boot retries).
- `load()` calls `migrateLegacyDefinitions()` before scanning custom files, so migrated files are picked up in the same load.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run server/preset-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck`
Expected: PASS.
```bash
git add server/json-file-store.ts server/preset-store.ts server/preset-store.test.ts
git commit -m "feat(presets): write YAML presets atomically and migrate legacy agents"
```

---

### Task 4: Preset resolver

**Files:**
- Create: `server/preset-resolver.ts`
- Test: `server/preset-resolver.test.ts`

**Interfaces:**
- Consumes: `PresetStore`, `AgentPresetDocument`, `StoredAgentDefinition`.
- Produces:

```ts
export interface PresetCatalogPorts {
  selectionTokens(): string[]
  toolServerNames(): string[]
  mcpServerNames(): string[]
}
export interface ResolvedPresetSession {
  enabledPlugins?: string[]
  enabledMcpServers?: string[]
  firstPartyTools?: Record<string, boolean>
  thinking?: unknown
}
export interface ResolvedPreset {
  name: string
  definition: StoredAgentDefinition
  session: ResolvedPresetSession
  diagnostics: AgentPresetDiagnostic[]
}
export type PresetResolution =
  | { ok: true; preset: ResolvedPreset }
  | { ok: false; reason: 'not-found' | 'invalid'; diagnostics: AgentPresetDiagnostic[] }
export interface PresetResolver {
  resolve(name: string): PresetResolution
}
export function createPresetResolver(store: PresetStore, ports: PresetCatalogPorts): PresetResolver
```

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PresetStore } from './preset-store.js'
import { createPresetResolver } from './preset-resolver.js'

const base = `version: 1
name: reviewer
enabled: true
description: R
prompt: P
composition:
  toolServers:
    git-tools: true
  contributionSources: [claude-plugins@market]
  mcpServers: [github]
  thinking: adaptive
`
const ports = {
  selectionTokens: () => ['claude-plugins@market', 'other@market'],
  toolServerNames: () => ['git-tools', 'skills-tools'],
  mcpServerNames: () => ['github', 'filesystem'],
}

describe('createPresetResolver', () => {
  let store: PresetStore
  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-resolver-'))
    mkdirSync(join(dir, 'presets'), { recursive: true })
    writeFileSync(join(dir, 'presets', 'reviewer.yml'), base, 'utf8')
    store = new PresetStore({ stateDir: dir, builtins: [] })
    await store.load()
  })

  it('maps a composition to session options', () => {
    const result = createPresetResolver(store, ports).resolve('reviewer')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.preset.definition.tools).toBeUndefined()
    expect(result.preset.session).toEqual({
      enabledPlugins: ['claude-plugins@market'],
      enabledMcpServers: ['github'],
      firstPartyTools: { 'git-tools': true },
      thinking: 'adaptive',
    })
  })

  it('maps inherit/omit and none to undefined/[]', async () => {
    writeFileSync(join(store.presetsDir, 'inherit.yml'), base.replace('name: reviewer', 'name: inherit').replace(/composition:[\s\S]*/, 'composition:\n  contributionSources: inherit\n  mcpServers: inherit\n'), 'utf8')
    await store.syncFromDisk()
    const result = createPresetResolver(store, ports).resolve('inherit')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.preset.session.enabledPlugins).toBeUndefined()
    expect(result.preset.session.enabledMcpServers).toBeUndefined()
  })

  it('reports unknown references with a diagnostic', async () => {
    writeFileSync(join(store.presetsDir, 'bad.yml'), base.replace('name: reviewer', 'name: bad').replace('[github]', '[nope]'), 'utf8')
    await store.syncFromDisk()
    const result = createPresetResolver(store, ports).resolve('bad')
    expect(result).toMatchObject({ ok: false, reason: 'invalid' })
    if (result.ok) return
    expect(result.diagnostics.some((d) => d.message.includes('nope'))).toBe(true)
  })

  it('reports a missing preset as not-found', () => {
    expect(createPresetResolver(store, ports).resolve('missing')).toMatchObject({ ok: false, reason: 'not-found' })
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run server/preset-resolver.test.ts`
Expected: FAIL with "Cannot find module './preset-resolver.js'".

- [ ] **Step 3: Implement the resolver**

Required details:
- Export `PresetResolution` and `PresetResolver` as in the Interfaces block.
- `store.resolveDoc(name)` gives the merged doc. Missing name or a store error → `{ ok: false, reason: 'not-found' | 'invalid', diagnostics }`; copy the store's diagnostics into the failure result, do not discard them.
- `definition = compileAgentPreset(resolved.doc, { updatedAt: preset.updatedAt })`.
- `toolServers`: validate every key against `ports.toolServerNames()`; unknown → diagnostic error. Output the map verbatim.
- `contributionSources`:
  - `undefined` or `'inherit'` → `enabledPlugins: undefined`.
  - `'none'` → `[]`.
  - array → validate every token against `ports.selectionTokens()`; unknown → error. Output the array (deduped, order preserved).
- `mcpServers`: same with `ports.mcpServerNames()` and `enabledMcpServers`.
- `thinking`: pass through; validate already done in Task 1.
- Any error diagnostic → `{ ok: false, reason: 'invalid', diagnostics }` with all collected diagnostics; warnings are returned with the successful `{ ok: true, preset }`.
- Resolution is independent of `enabled`; the session create route checks `definition.enabled`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run server/preset-resolver.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck`
Expected: PASS.
```bash
git add server/preset-resolver.ts server/preset-resolver.test.ts
git commit -m "feat(presets): resolve composition into session options"
```

---

### Task 5: Wire `PresetStore` into bootstrap and the native read surface

**Files:**
- Modify: `server/bootstrap.ts`
- Modify: `server/app.ts`
- Modify: `server/session-manager.ts`
- Modify: `server/session-types.ts`
- Modify: `server/providers/default-providers.ts`
- Modify: `server/providers/native/native-provider.ts`
- Modify: `server/providers/native/native-session.ts`
- Modify: `server/outgoing-message.ts` (type only)
- Test: `server/preset-store.test.ts` (add an interface-conformance compile-time test) and existing typecheck.

**Interfaces:**
- `AppOptions.agentDefinitionStore` becomes `agentStore?: AgentStoreReadSurface & PresetStore`? Keep the property name `agentDefinitionStore` to minimize churn, but type it as `AgentStoreReadSurface` where only reads are needed and as `PresetStore` where writes/routes are needed.
- `PresetStore` implements `AgentStoreReadSurface` and `flush()`.

- [ ] **Step 1: Add a compile-time conformance test**

In `server/preset-store.test.ts`:

```ts
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
it('satisfies the native agent read surface', async () => {
  const { store } = makeStore()
  await store.load()
  const surface: AgentStoreReadSurface = store
  expect(surface.list()).toHaveLength(1)
})
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run server/preset-store.test.ts`
Expected: TypeScript error or FAIL until the interface is wired.

- [ ] **Step 3: Replace `AgentDefinitionStore` construction and widen types**

Required details:
- `server/bootstrap.ts`: `import { PresetStore } from './preset-store.js'`; `const agentDefinitionStore = new PresetStore({ stateDir }); await agentDefinitionStore.load();` Keep the variable name so downstream wiring is unchanged. `agentDefinitionStore.flush()` is implemented.
- `server/app.ts`: change `agentDefinitionStore?: AgentDefinitionStore` to `agentDefinitionStore?: PresetStore` (or a union type `AgentStoreWrites` if tests inject the old store; tests can migrate).
- `server/session-types.ts`, `server/providers/default-providers.ts`, `server/providers/native/native-provider.ts`, `server/providers/native/native-session.ts`, `server/session-manager.ts`: replace the `AgentDefinitionStore` type with `AgentStoreReadSurface` (import from `shared/agent-definitions.js`), except places that call `.flush()` or `.load()` (bootstrap/app only).
- `server/outgoing-message.ts`: change `agentDefinitionStore: AgentDefinitionStore` to `AgentStoreReadSurface`.
- Remove the now-unused `AgentDefinitionStore` import where only the interface is needed.
- Keep `server/agent-definition-store.ts` and its tests: the class is still used by the migration and by tests; it is no longer constructed in bootstrap. Do not delete it in this change (later cleanup).
- `/api/agent-definitions` route remains mounted for one release but must read from the preset store. Change `buildAgentDefinitionsRouter` to a compatibility read-only router in Task 6; for now, typecheck will fail if the old router expects the class, so Task 5 must include a minimal adapter: `buildAgentDefinitionsRouter` accepts `AgentStoreReadSurface` and implements only `GET /` (list). Delete POST/PUT/DELETE from it. The client still calls `PUT`/`DELETE` until Task 8; to keep the app working mid-plan, leave the old router mounted only when the store is an `AgentDefinitionStore`? Simpler: do Task 6's route replacement in the same task, or keep the old store for `/agent-definitions` until Task 8. Choose: bootstrap keeps building an `AgentDefinitionStore` too, and passes it to the old router; the preset store is passed to session manager/native. But then migration writes YAML while the old settings page writes JSON — a split-brain during the plan. Since this is a branch not shipped mid-plan, it is acceptable for the duration of implementation, but tests may mix. Better to move the route replacement into Task 5/6 together.
- To keep the plan executable, make Task 5 **the wiring task** and Task 6 **the route replacement**, and in Task 5 change bootstrap to construct only `PresetStore`; temporarily keep the old `/agent-definitions` router but have it read `store.list()` and reject writes with 410. Update the client in Task 8. This avoids a class type mismatch by changing the router signature to `AgentStoreReadSurface` and reducing it to GET.

- [ ] **Step 4: Run typecheck and the covering tests**

Run: `npm run typecheck`
Expected: PASS.
Run: `npx vitest run server/preset-store.test.ts server/agent-definition-routes.test.ts`
Expected: PASS or clearly documented failures in tests that assumed write routes. Update those tests in Task 6.

- [ ] **Step 5: Commit**

```bash
git add server/bootstrap.ts server/app.ts server/session-manager.ts server/session-types.ts server/providers/default-providers.ts server/providers/native/native-provider.ts server/providers/native/native-session.ts server/outgoing-message.ts server/agent-definition-routes.ts server/preset-store.test.ts
git commit -m "refactor(presets): inject the YAML preset store into the native read surface"
```

---

### Task 6: `/api/presets` routes and compatibility read route

**Files:**
- Create: `server/routes/presets.ts`
- Test: `server/routes/presets.test.ts`
- Modify: `server/app.ts`
- Modify: `server/routes/index.ts`
- Modify: `server/agent-definition-routes.ts` (GET-only compatibility)
- Modify: `server/agent-definition-routes.test.ts` (drop write expectations or move them to the preset route tests)

**Interfaces:**
- `buildPresetsRouter(store: PresetStore, resolver: PresetResolver, onChange: () => void)`:
  - `GET /` → `{ presets: Array<{ name, description, enabled, source, diagnostics }>, diagnostics: [] }`
  - `GET /:name` → `{ preset, yaml, diagnostics }` or 404
  - `POST /` → body `{ yaml }` or `{ name, description, prompt }` → 201 `{ preset }`; 400 diagnostics; 409 duplicate
  - `PUT /:name` → body `{ yaml }` → 200 `{ preset }`; 400/404
  - `PATCH /:name` → body `{ enabled: boolean }` → 200 `{ preset }`; 400/403/404 (uses `store.setEnabled`)
  - `DELETE /:name` → 204; 404; 403 for builtin
  - `POST /validate` → `{ yaml }` → `{ diagnostics }`
  - `GET /:name/resolved` → `{ preset: ResolvedPreset }` or 404 (`not-found`) / 400 (`invalid` with diagnostics)
- The route writes call `onChange()` so the settings hub publishes `'agents'`.

- [ ] **Step 1: Write the failing tests**

Use the existing route-test pattern (`new Hono(); app.route('/api/presets', buildPresetsRouter(...))`). Cover:
- list includes built-in and custom;
- create minimal returns 201 and the file is readable;
- create duplicate 409;
- update YAML 200; update with invalid YAML 400 and the old file unchanged;
- patch enabled 200; patch builtin 403; patch non-boolean 400;
- delete custom 204; delete builtin 403;
- validate returns diagnostics without writing;
- resolved returns definition/session and 400 for unknown refs;
- compatibility `GET /api/agent-definitions` lists compiled agents and `POST` returns 410.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/routes/presets.test.ts server/agent-definition-routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the routes and mount them**

Required details:
- Use `safeJson` from `server/routes/index.ts`; use `HttpError`/`createErrorHandler`.
- `POST /` with `{ yaml }`: `store.write(doc.name, yaml)` needs the name; parse first, then call write with `doc.name`.
- `POST /` with minimal: `store.createFromMinimal`.
- `GET /:name/resolved`: call `resolver.resolve(name)`; `{ ok: false, reason: 'not-found' }` → 404; `{ ok: false, reason: 'invalid' }` → 400 with the returned diagnostics; `{ ok: true }` → 200 `{ preset }`.
- Mount in `app.ts`: `if (opts.presetStore) app.route('/api/presets', buildPresetsRouter(...))`. Add `presetStore` and `presetResolver` to `AppOptions`; keep `agentDefinitionStore` as an alias to the same object if needed to minimize churn.
- `agent-definition-routes.ts`: `buildAgentDefinitionsRouter(store: AgentStoreReadSurface)` only registers `GET /` returning `store.list()`; all other methods return 410. Update its tests accordingly.
- `routes/index.ts` passes the preset store to sessions; Task 7 uses the resolver.

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/routes/presets.test.ts server/agent-definition-routes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/routes/presets.ts server/routes/presets.test.ts server/app.ts server/routes/index.ts server/agent-definition-routes.ts server/agent-definition-routes.test.ts
git commit -m "feat(presets): expose YAML preset CRUD and resolution routes"
```

---

### Task 7: Session create with `preset`, meta snapshot, resume semantics

**Files:**
- Modify: `server/routes/sessions.ts`
- Modify: `server/routes/index.ts`
- Modify: `server/session-manager.ts`
- Modify: `server/persistence.ts`
- Test: `server/routes/sessions-presets.test.ts`
- Test: `server/session-manager-preset.test.ts` (focused, using a fake store / existing harness)

**Interfaces:**
- `POST /api/sessions` body gains `preset?: string`.
- `PresetResolver` passed to `buildSessionRouter`.
- `PersistedSessionMeta` gains `preset?: string` and `presetRevision?: string`.
- `snapshotMeta` copies `preset`/`presetRevision` from options; add them to `createOptionsFromMeta`/resume paths where `agent` is copied.
- The create route resolution:
  1. If `preset` present, call `resolver.resolve(preset)`.
  2. `{ ok: false }` → 400 `{ error, diagnostics }` (404 semantics are only for the preview route; create is always 400).
  3. If `resolved.preset.definition.enabled !== true` → 400 `agent "<name>" is disabled`.
  4. If body `agent` is present and !== preset → 400.
  5. `body.agent = preset`; `body.preset = preset`; `body.presetRevision = store.getPreset(preset)?.hash`.
  6. Apply preset session fields only when the body field is `undefined`:
     - `enabledPlugins`, `enabledMcpServers`, `thinking`.
     - `firstPartyTools`: merge `{ ...resolved.preset.session.firstPartyTools, ...body.firstPartyTools }`.
  7. Strip `preset`/`presetRevision` before `narrowCreateBody` (or allow them in the narrowed type).
- `narrowCreateBody` allowlist gains `preset`, `presetRevision`? They are app-level; add them to the allowed fields and `snapshotMeta`.

- [ ] **Step 1: Write the failing route tests**

Create a Hono app with a fake `SessionManager` whose `create` captures its argument, and a real `PresetStore` with one preset. Assert:
- `POST /sessions` with `{ preset: 'reviewer' }` calls `create` with `agent: 'reviewer'`, `firstPartyTools: { 'git-tools': true }`, `enabledPlugins: [...]`, `enabledMcpServers: [...]`, `thinking: 'adaptive'`, and `presetRevision`.
- explicit body `enabledMcpServers: []` wins over the preset.
- explicit `firstPartyTools: { 'skills-tools': false }` merges with the preset's `git-tools: true`.
- unknown preset → 400 with diagnostics.
- disabled preset → 400.
- `preset` + a different `agent` → 400.

**Fake manager shape:** use the existing session route test harness; if none, stub only the methods the router touches (`create`, `list`, `get`, `mergeMcpServersAsync`, `getContributionRegistry`). Follow `server/routes/sessions-messages.test.ts` patterns.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/routes/sessions-presets.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement resolution and meta**

Required details:
- Add `preset?: string` to `Options`-adjacent create type via a local `PresetCreateBody` type; do not modify the vendored SDK shapes.
- `snapshotMeta`: add `preset` and `presetRevision` fields; they are app-level and must be stripped from SDK options like `enabledPlugins`/`enabledMcpServers` (the native provider already strips unknown keys; ensure `delete sdkOptions.preset`/`presetRevision` near the existing strips at `session-manager.ts:3715-3732`).
- `createOptionsFromMeta` (or the resume path) must copy `preset`/`presetRevision` back so the UI label survives resume. The actual composition values are already copied (`enabledPlugins`, `enabledMcpServers`, `firstPartyTools`, `thinking`).
- Do not re-resolve the preset on resume; the stored values are the contract.
- `agentUnusableReason` continues to validate the compiled definition by name; the preset store serves it.
- If the preset was deleted after the session started, resume still uses the `session/agent` snapshot and stored meta; add a test that a session meta with `agent: 'deleted-preset'` resumes without consulting the preset store (or assert the existing native behavior).

- [ ] **Step 4: Run the route and manager tests**

Run: `npx vitest run server/routes/sessions-presets.test.ts server/session-manager-preset.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck`
Expected: PASS.
```bash
git add server/routes/sessions.ts server/routes/index.ts server/session-manager.ts server/persistence.ts server/routes/sessions-presets.test.ts server/session-manager-preset.test.ts
git commit -m "feat(presets): compose new sessions from presets and snapshot the result"
```

---

### Task 8: Client `usePresets` + settings list + minimal create

**Files:**
- Create: `src/hooks/usePresets.ts`
- Test: `src/hooks/usePresets.test.ts`
- Create: `src/components/agent-definitions/AgentPresetsSection.tsx`
- Test: `src/components/agent-definitions/AgentPresetsSection.test.tsx`
- Modify: `src/components/agent-definitions/AgentDefinitionsTab.tsx`
- Modify: `src/hooks/useAgentDefinitions.ts` (point at `/agent-definitions` compatibility GET; keep the persona picker working)
- Modify: `shared/i18n/dictionaries/zh/settingsPanel.ts`
- Modify: `shared/i18n/dictionaries/en/settingsPanel.ts`

**Interfaces:**
- `usePresets(): { presets: PresetSummary[]; error: string | null; refresh(): Promise<void>; toggle(name, enabled): Promise<void>; remove(name): Promise<void>; createMinimal(input): Promise<PresetSummary> }`
- `PresetSummary = { name: string; description: string; enabled: boolean; source: 'builtin' | 'custom'; diagnostics: AgentPresetDiagnostic[] }`
- The settings tab renders `AgentPresetsSection`; the new-agent button opens a minimal dialog with name/description/prompt and submits `POST /api/presets` with the minimal shape.

- [ ] **Step 1: Write failing hook tests**

Mock `useApi` and `subscribeSettingsChanged`; assert:
- fetch `/presets` on mount;
- error is formatted;
- `createMinimal` posts `{ name, description, prompt }` and refreshes;
- `toggle` PUTs the full YAML? The toggle route should be a dedicated `PUT /:name` with `{ yaml }`; to toggle enabled without YAML, add `PATCH /:name` with `{ enabled }` or have the hook fetch the YAML, modify it, and PUT. Simpler: add `PATCH /:name` to the route for `{ enabled }`; the store gains `setEnabled(name, enabled): Promise<void>` (parse YAML, set `enabled`, write). Add this to Task 6/8.
- `remove` calls DELETE.

- [ ] **Step 2: Write failing component tests**

Render the section with two presets (one builtin, one broken); assert:
- both names render; builtin has a read-only marker;
- broken preset shows its diagnostic;
- “新建” opens the minimal form; filling name/description and submitting calls the create callback;
- builtin has no edit/delete controls.

- [ ] **Step 3: Implement the hook, section, and i18n**

Keep the existing visual language (`settings-group`, `settings-card`, `btn` classes). Use `useT('settingsPanel')` and add keys:
- `panel.agents.presetsTitle`, `panel.agents.presetsDesc`, `panel.agents.newPreset`, `panel.agents.builtin`, `panel.agents.diagnostic`, `panel.agents.createMinimal`, `panel.agents.name`, `panel.agents.description`, `panel.agents.promptOptional`, `panel.agents.promptHint`, `panel.agents.brokenBadge`, etc.
Do not rename the existing keys used by the old form until Task 9 removes it.

- [ ] **Step 4: Run tests and lint**

Run: `npx vitest run src/hooks/usePresets.test.ts src/components/agent-definitions/AgentPresetsSection.test.tsx`
Expected: PASS.
Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hooks/usePresets.ts src/hooks/usePresets.test.ts src/components/agent-definitions/AgentPresetsSection.tsx src/components/agent-definitions/AgentPresetsSection.test.tsx src/components/agent-definitions/AgentDefinitionsTab.tsx src/hooks/useAgentDefinitions.ts shared/i18n/dictionaries/zh/settingsPanel.ts shared/i18n/dictionaries/en/settingsPanel.ts
git commit -m "feat(presets): manage YAML presets from settings"
```

---

### Task 9: Settings YAML editor + resolved preview

**Files:**
- Create: `src/components/agent-definitions/AgentPresetEditor.tsx`
- Test: `src/components/agent-definitions/AgentPresetEditor.test.tsx`
- Modify: `src/components/agent-definitions/AgentPresetsSection.tsx`
- Modify: `shared/i18n/dictionaries/zh/settingsPanel.ts`
- Modify: `shared/i18n/dictionaries/en/settingsPanel.ts`

**Interfaces:**
- Editor loads `GET /presets/:name` → `{ yaml, diagnostics }`; textarea; “校验” calls `POST /presets/validate`; “保存” calls `PUT /presets/:name` with `{ yaml }`; on success refresh and close.
- Preview tab loads `GET /presets/:name/resolved` and renders sections: persona/description, tools, skills, MCP servers, tool servers, contribution sources, model/effort/permissionMode, diagnostics.
- Built-in: read-only YAML view, no save.
- The editor replaces the old `AgentDefinitionForm` for custom presets; keep the old form file until the new editor passes, then delete it and its tests if unused.

- [ ] **Step 1: Write failing component tests**

Cover:
- textarea shows the YAML from the API;
- invalid YAML from validate shows the diagnostic and does not call PUT;
- valid YAML save calls PUT with the edited text;
- preview renders the resolved tool servers and contribution sources;
- built-in has no save button.

- [ ] **Step 2: Implement the editor**

Use `useT('settingsPanel')`; keep the `settings-stack`/`settings-section` structure. A simple tab row with “YAML” and “解析结果” is enough; do not add a structured composition editor in this task.

- [ ] **Step 3: Run tests and typecheck**

Run: `npx vitest run src/components/agent-definitions/AgentPresetEditor.test.tsx`
Expected: PASS.
Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/components/agent-definitions/AgentPresetEditor.tsx src/components/agent-definitions/AgentPresetEditor.test.tsx src/components/agent-definitions/AgentPresetsSection.tsx shared/i18n/dictionaries/zh/settingsPanel.ts shared/i18n/dictionaries/en/settingsPanel.ts
git commit -m "feat(presets): edit preset YAML and preview the resolved composition"
```

---

### Task 10: New-session preset picker and prefill

**Files:**
- Modify: `src/types.ts` (`NewSessionForm.preset?: string`)
- Modify: `src/components/session-list/NewSessionDialog.tsx`
- Test: `src/components/session-list/NewSessionDialog.preset.test.tsx`
- Modify: `src/hooks/useAgentDefinitions.ts` or add `usePresets` usage in the dialog
- Modify: `shared/i18n/dictionaries/zh/chat.ts`/`en/chat.ts` or `nav.ts` for the label

**Interfaces:**
- The existing agent `FieldPicker` becomes a preset picker (value = preset name; options include “无”).
- On selection, call `GET /presets/:name/resolved` and apply:
  - model/effort/permissionMode to the existing fields (same `agentPrefillsRef` pattern);
  - `enabledMcpServers` → set the selected MCP set;
  - `enabledPlugins` → set the selected source set;
  - `firstPartyTools` → set the diffs against the global defaults.
- On submit, send `preset: selectedPreset` and omit `agent` (the server sets it). If no preset, keep the current behavior (`agent` undefined).
- Manual edits after selection win; changing/deselecting the preset reverts only fields still holding the preset's value.

- [ ] **Step 1: Write the failing test**

Mock `api.get`:
- `/agent-definitions` returns one compiled preset (or `/presets` returns summaries);
- `/mp/enabled-plugins` returns two sources;
- `/mcp-config` returns two servers;
- `/presets/reviewer/resolved` returns `{ preset: { session: { enabledMcpServers: ['github'], enabledPlugins: ['a@m'], firstPartyTools: { 'git-tools': true }, thinking: 'adaptive' }, definition: { ... }, diagnostics: [] } }`.

Render, select `reviewer`, create, assert the submitted form has `preset: 'reviewer'`, the model prefilled, `enabledMcpServers: ['github']`, `enabledPlugins: ['a@m']`, `firstPartyTools: { 'git-tools': true }`.
Add a second case: user changes MCP selection after choosing the preset; the explicit selection wins.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/session-list/NewSessionDialog.preset.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement the picker and prefill**

Use the existing `FieldPicker` and `agentPrefillsRef` pattern. Keep the option label `t('newSession.agent')` or add `newSession.preset`; if adding, update both dictionaries. The resolved prefill is async; ignore stale responses with an AbortController keyed by the selected name.

**Critical:** the dialog always sends `enabledMcpServers` (currently pre-selected to every globally-enabled server) and `enabledPlugins`. Under the server's body-wins rule that would override the preset. When a preset is selected, the resolved values MUST be applied to those controls before submit; the dialog must not send the global-default array instead of the preset's selection. The test at Step 1 is the regression gate for this.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/session-list/NewSessionDialog.preset.test.tsx src/components/session-list/NewSessionDialog.agent.test.tsx`
Expected: PASS (update the old agent test if the label changes; keep the agent behavior as a fallback when no preset is selected).

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/components/session-list/NewSessionDialog.tsx src/components/session-list/NewSessionDialog.preset.test.tsx src/hooks/useAgentDefinitions.ts shared/i18n/dictionaries/zh shared/i18n/dictionaries/en
git commit -m "feat(presets): pick and prefill a preset when creating a session"
```

---

### Task 11: Session label, docs, note, verification

**Files:**
- Modify: the session card/header component that renders `meta.agent` (find via `grep -rn "meta.agent" src/components`)
- Modify: `src/types.ts` session meta type
- Modify: `src/utils/new-like-this.ts` (`buildRestartSessionBody`) and its call site so restart preserves `preset`/`presetRevision` and the stored composition; add a test.
- Create: `.agents/notes/implemented/architecture/2026-12-14-declarative-agent-presets.md`
- Modify: `.agents/docs/native-provider.md`, `.agents/docs/client.md`, `.agents/docs/ws-rest-protocol.md`, `.agents/docs/server.md`
- Modify: i18n dictionaries for the label/tooltip.

- [ ] **Step 1: Add the session preset label**

Render the preset name where the session currently shows the agent name. If `meta.preset` exists, show it; otherwise fall back to `meta.agent`. Add a tooltip when `meta.presetRevision` differs from the current store hash: “preset has changed since this session started”.

Restart/“New like this” must carry `preset` and `presetRevision` in the create body (`buildRestartSessionBody`), not only the composition fields; otherwise a restarted session loses its label. Add a unit test that the restart body preserves both fields and the stored composition values.

- [ ] **Step 2: Write the agent note**

Explain: YAML truth vs old JSON, create-time composition, snapshot semantics, why no per-session plugin tree, migration, built-in/custom precedence, and the known limitation that assets (tool servers/sources/MCP) are global and only selected per session.

- [ ] **Step 3: Update docs**

- `native-provider.md`: the agent read surface is now preset-backed; `StoredAgentDefinition` is compiled.
- `client.md`: settings preset editor and new-session prefill.
- `ws-rest-protocol.md`: `/api/presets` routes; `POST /sessions` `preset` field.
- `server.md`: bootstrap constructs `PresetStore`; session meta fields.

- [ ] **Step 4: Run full verification**

Run:
```bash
npm run typecheck
npm run test
npm run lint
npm run verify:agent-notes
```
Expected: all pass. If the full suite has a known pre-existing failure, record the exact failing test and confirm it fails on the base commit too (use the worktree's HEAD before the first commit).

- [ ] **Step 5: Commit**

```bash
git add src .agents shared server
git commit -m "docs(presets): document YAML presets and session composition"
```

---

## Self-Review

- Spec coverage: YAML truth (Tasks 1-3), full runtime composition (Tasks 4, 7, 10), minimal create + advanced YAML (Tasks 8-9), migration (Task 3), API (Task 6), session snapshot/resume (Task 7), docs (Task 11). Covered.
- Type consistency: `AgentStoreReadSurface` is defined in Task 2 and used in Tasks 5-7; `ResolvedPreset`/`PresetCatalogPorts` in Task 4 and used in Tasks 6-7; `PresetSummary` in Task 8 and used in Tasks 9-10. Names match.
- Placeholder scan: no TBD placeholders; UI tasks specify behavior and test queries rather than full JSX, which the implementer writes in the TDD loop. This is the one intentional deviation from the writing-plans code-in-every-step rule; the review gate will enforce the behavior.
- Risk: Task 5 and Task 6 both touch the `/agent-definitions` route; implementer must run the covering tests after each and keep the compatibility GET working until Task 8.