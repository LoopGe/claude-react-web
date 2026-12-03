# Native Auto-Memory Foundation Implementation Plan (Plan 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Native auto-memory foundation — unlock the three settings, add a host storage port + per-cwd memory dir, a `# Memory` write-contract prompt section, MEMORY.md index content loading, and a scoped memory-dir write permission carve-out. After this plan a native session can write/read learned memory and the settings UI unlocks. (Plan 2 = persistent recall; Plan 3 = server-level dream.)

**Architecture:** A new host-side `NativeAutoMemoryPort` (sibling to the instruction-memory `NativeMemoryPort`, which stays untouched) owns fs/index; the neutral core consumes settings + neutral shapes via the port. The `# Memory` write-contract section is prefix-stable (spawn-time); MEMORY.md index CONTENT rides a durable message-tail injection (history-resident, after the cache breakpoint). The write carve-out adds the resolved memory root as an in-scope root + sensitive exemption in the broker AND the tool-side path validation.

**Tech Stack:** TypeScript (Node server), vitest, native provider ports/prompt/permission subsystems, `encodeCwd`/`claudeConfigDir`.

**Spec:** `docs/superpowers/specs/2026-11-28-native-auto-memory-design.md` (sections A, B, C, D2; D-recall and E-dream are Plans 2/3).
**Ground truth:** `docs/research/2026-11-27-memory-systems-research.md` (§2 CLI semantics, §3 CRW state).

## Global Constraints

- Neutrality: native core (`server/providers/native/**`) imports only neutral vocabulary/shared/Node builtins/sibling core; fs via the new host port; the host impl lives OUTSIDE native/ (like `native-host-memory.ts`). Pins: `native/host-free.test.ts` (HOST_SERVICE_MODULES ban list — add the new host module), `native/vocabulary/neutrality.test.ts`.
- The instruction-memory port (`NativeMemoryPort.read(cwd)`, CLAUDE.md chain) is UNTOUCHED — auto-memory is a separate subsystem.
- Memory dir default = `join(claudeConfigDir(), 'projects', encodeCwd(cwd), 'memory')` (share with claude); `autoMemoryDirectory` overrides with `~/` expansion + NFC + trailing-sep strip; containment enforced (writes confined to the resolved root).
- `autoMemoryEnabled` defaults true when unset (CLI `oM()`).
- Prompt-cache: the `# Memory` write-contract section is prefix-stable (spawn snapshot); volatile index CONTENT must NOT ride the single cached system block (`anthropic-stream.ts:163-165`) — it rides a durable message-tail.
- Carve-out is scoped to the resolved memory dir ONLY; other `.claude` paths stay guarded; containment preserved.
- Diagnostics via `createLogger(scope)`; metrics finite-enum labels. Never commit unreviewed code; `code-review` the full diff before the final commit.
- COORDINATION: shared live tree (other sessions land PRs). Targeted per-task commits only, never `git add -A`, never `git stash`. Re-fetch + reconcile origin before push.

## Review Focus

1. **Memory write escapes the resolved dir** (path traversal / symlink) → tool-side realpath containment + broker in-scope check both enforce the root. → Task 4 test.
2. **Carve-out over-broad**: a non-memory `.claude` path auto-approved → the exemption is keyed on the exact resolved memory root, other `.claude` still prompts. → Task 4 test.
3. **Index content invalidates the prompt cache** (rides the system block) → index rides a message-tail, system block stays stable. → Task 5 test.
4. **Settings not durable across resume/fork** → manager SessionMeta carry already exists; native consumes spawn intent + live field. → Task 1 test.
5. **Disabled auto-memory still writes/loads** → enabled gate on prompt section + index loading + (Plan 2/3) recall/dream. → Tasks 3/5 test.
6. **Instruction-memory regression** → the CLAUDE.md chain port/overlay is untouched. → Task 2 test.

## File Structure

- `server/providers/native/native-session.ts` — memory settings live state + resolved dir, applyFlagSettings keys, index injection. (Tasks 1, 5)
- `server/providers/native/native-provider.ts` — supportsMemory:true, pass opts.memory, renderSystem memory input. (Tasks 1, 3)
- `server/providers/native/ports.ts` — `NativeAutoMemoryPort` + NativeHostPorts key. (Task 2)
- `server/providers/native-host-auto-memory.ts` (new) — host fs/index impl + dir resolution. (Task 2)
- `server/providers/native-host-adapters.ts` + `default-providers.ts` — port threading + test seam. (Task 2)
- `server/providers/native/prompt/memory.ts` (new) — `# Memory` write-contract section. (Task 3)
- `server/permission-broker.ts` + `server/accept-edits-bash.ts` — memory-root in-scope + sensitive exemption. (Task 4)
- `server/providers/native/tools/{write,read,edit}.ts` + `tools/types.ts` + `file-read.ts` + `loop.ts` — ToolContext memory root + path validation. (Task 4)
- Tests alongside each; e2e; decision record. (Task 6)

---

### Task 1: Settings unlock + live memory state

**Files:**
- Modify: `server/providers/native/native-session.ts` (NativeSessionOptions ~:394-518, applyFlagSettings :3851-3961)
- Modify: `server/providers/native/native-provider.ts` (supportsMemory :210, createSession new NativeSession ~:393-436)
- Test: `server/providers/native/native-session.test.ts`, `server/session-manager.test.ts`

**Interfaces:**
- Consumes: `CreateSessionOptions.memory?: SessionMemorySettings` (types.ts:56, exists); `SessionMemorySettings {autoMemoryEnabled?, autoMemoryDirectory?, autoDreamEnabled?}` (shared/session-info.ts:64-68); manager carry (session-manager.ts:3702 resume, :2844 fork, :5803 clear, :3897 spawn).
- Produces: `NativeSessionOptions.memory?: SessionMemorySettings`; a live `memorySettings` state on NativeSession + `autoMemoryEnabled` getter (default true); applyFlagSettings accepts the three keys (live field update; manager persists SessionMeta). `supportsMemory:true`.

- [ ] **Step 1: Write the failing test**

Assert: a native session created with `memory:{autoMemoryEnabled:false}` reflects disabled; `applyFlagSettings({autoMemoryEnabled:true, autoMemoryDirectory:'~/x', autoDreamEnabled:false})` succeeds (no throw) and updates the live state; an unknown key still throws; `supportsMemory` projects `memorySupported:true` (live + dormant); resume/fork carry the settings. Mirror the existing effortLevel/fastMode applyFlagSettings tests.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native/native-session.test.ts -t "memory settings"`
Expected: FAIL (memory keys throw / no memory field).

- [ ] **Step 3: Implement**

Add `memory?: SessionMemorySettings` to NativeSessionOptions (mirror the effortLevel comment "Only the starting point: applyFlagSettings keeps a live field"). In createSession pass `memory: opts.memory`. In the ctor seed a live `memorySettings` from opts.memory. Add the three keys to the applyFlagSettings supported set (:3852); on apply, update the live field (null clears a key → inherit default). Add an `autoMemoryEnabled` accessor defaulting true when unset. Flip `supportsMemory:true` (native-provider.ts:210). The manager already persists SessionMeta.memory + carries it; no manager change.

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run server/providers/native/native-session.test.ts server/session-manager.test.ts` then `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/native-session.ts server/providers/native/native-provider.ts server/providers/native/native-session.test.ts server/session-manager.test.ts
git commit -m "feat(native): unlock auto-memory settings (applyFlagSettings + spawn intent + supportsMemory)"
```

---

### Task 2: Auto-memory storage port + dir resolution

**Files:**
- Modify: `server/providers/native/ports.ts` (NativeHostPorts :175-187)
- Create: `server/providers/native-host-auto-memory.ts`
- Modify: `server/providers/native-host-adapters.ts` (:118 area), `server/providers/default-providers.ts` (:51-57)
- Modify: `server/providers/native/host-free.test.ts` (ban list)
- Test: `server/providers/native-host-auto-memory.test.ts`

**Interfaces:**
- Consumes: `encodeCwd` (subagent-watcher.ts:95-97), `claudeConfigDir` (claude-config-dir.ts:55-57); `createMemoryReader` precedent (native-host-memory.ts:101).
- Produces: `interface NativeAutoMemoryPort { resolveDir(cwd: string, settings?: SessionMemorySettings): string; ensureDir(root: string): Promise<void>; readIndex(root: string): Promise<string | null>; scanMemories(root: string): Promise<AutoMemoryFile[]>; readMemoryFile(path: string): Promise<string | null> }` (signatures builder-final); `AutoMemoryFile {path, name?, description?, type?, modifiedMs}`. Host impl `createAutoMemoryReader(deps?: {configDir?, fsRoot?})`. NativeHostPorts gains `autoMemory: NativeAutoMemoryPort`. ALSO: a `memoryDir` accessor on NativeSession resolving `this.opts.ports.autoMemory.resolveDir(this.opts.cwd, this.memorySettings)` — the single resolved-root source consumed by Task 3 (renderSystem), Task 4 (ToolContext.memoryRoot), Task 5 (readIndex).

- [ ] **Step 1: Write the failing test**

Assert: `resolveDir(cwd, undefined)` = `join(claudeConfigDir(),'projects',encodeCwd(cwd),'memory')`; `autoMemoryDirectory:'~/foo'` expands `~` + NFC + trailing-sep strip; `readIndex` returns MEMORY.md content truncated to 200 lines / 25000 bytes (null if absent); `scanMemories` lists `.md` topic files excluding MEMORY.md + skills dirs, parses frontmatter (name/description/metadata.type), caps 200, sorted by modifiedMs; `readMemoryFile` truncates 4096 bytes / 200 lines; a path escaping root is rejected. Use the fsRoot test seam (native-host-memory precedent).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native-host-auto-memory.test.ts`
Expected: FAIL (module not defined).

- [ ] **Step 3: Implement the host port + impl**

`NativeAutoMemoryPort` in ports.ts (neutral types only). `native-host-auto-memory.ts` mirrors createMemoryReader (mtime cache, fsRoot seam, isAbsent silent-skip, containment). resolveDir applies the default + override + normalization. readIndex/scanMemories/readMemoryFile with the CLI truncation constants. Add `autoMemory` to NativeHostPorts; wire in native-host-adapters (`autoMemory: deps.autoMemory ?? createAutoMemoryReader()`) + makeNativePorts test stub; default-providers threads it. Add the new host module to host-free.test.ts HOST_SERVICE_MODULES.

- [ ] **Step 4: Run tests + pins + typecheck**

Run: `npx vitest run server/providers/native-host-auto-memory.test.ts server/providers/native/host-free.test.ts server/providers/native/vocabulary/neutrality.test.ts` then `npm run typecheck`
Expected: PASS (instruction-memory port untouched).

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/ports.ts server/providers/native-host-auto-memory.ts server/providers/native-host-auto-memory.test.ts server/providers/native-host-adapters.ts server/providers/default-providers.ts server/providers/native/host-free.test.ts
git commit -m "feat(native): auto-memory storage port + per-cwd dir resolution (host-side)"
```

---

### Task 3: `# Memory` write-contract prompt section

**Files:**
- Create: `server/providers/native/prompt/memory.ts`
- Modify: `server/providers/native/native-provider.ts` (renderSystem :133-167, createSession :341-342)
- Test: `server/providers/native/prompt/memory.test.ts`, `native-provider` render test

**Interfaces:**
- Consumes: `PromptSectionRegistry`/`PromptSection` (prompt/sections.ts:6-32); BEHAVIOR_SECTIONS precedent (behavior.ts:71-79); resolved memory dir + enabled state (Tasks 1/2).
- Produces: `memoryWriteSection(dir: string): PromptSection` (name `memory:write`, order between behavior 70 and tool guidance 80). renderSystem gains a memory input; registers the section when auto-memory enabled (parent + subagent variants).

- [ ] **Step 1: Write the failing test**

Assert: when enabled, the rendered system prompt contains the `# Memory` write contract (the dir path, MEMORY.md index format `- [Title](file.md) — hook` one line ≤~200 chars no frontmatter, topic frontmatter name/description/metadata.type, "save in the same reply" discipline, `[[name]]` links, "write directly with Write, no mkdir"); when disabled, absent. The section is prefix-stable (no volatile index content).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native/prompt/memory.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`memoryWriteSection(dir)` returns the contract text (CLI §2.2/§2.3-1 wording, neutral). Thread the resolved dir + enabled into renderSystem (createSession computes them from settings + port.resolveDir); register the section in both variants when enabled. The section carries the FORMAT contract only — not index content (Task 5).

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run server/providers/native/prompt/memory.test.ts server/providers/native/native-session.test.ts` then `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/prompt/memory.ts server/providers/native/prompt/memory.test.ts server/providers/native/native-provider.ts
git commit -m "feat(native): # Memory write-contract prompt section (prefix-stable, enabled-gated)"
```

---

### Task 4: Memory-dir write permission carve-out

**Files:**
- Modify: `server/permission-broker.ts` (:425-467 acceptEdits, :475-518 guard, :554-584 auto)
- Modify: `server/accept-edits-bash.ts` (isInScopeEditTool :260-266, isAutoApprovableEditPath :217-219)
- Modify: `server/providers/native/tools/types.ts` (ToolContext :14-23), `tools/write.ts`, `tools/read.ts`, `tools/edit.ts`, `file-read.ts` (:96-115), `loop.ts` (ToolContext build :328/417/487/534)
- Test: `server/permission-broker.test.ts`, `server/providers/native/tools/write.test.ts`

**Interfaces:**
- Consumes: `Session.memory` (session-types.ts:346) + `Session.cwd` → resolved memory root reaches the broker; `resolveDir` (Task 2).
- Produces: the resolved memory root is an additional in-scope root (broker `isInScopeEditTool` + tool-side `resolveAgainstCwd`/`resolveNativeReadTarget`), exempt from the sensitive-path check, scoped to that root. ToolContext gains an optional `memoryRoot?: string` threaded from LoopDeps.

- [ ] **Step 1: Write the failing test**

Assert: a Write/Edit to a path INSIDE the resolved memory dir is auto-allowed in default/acceptEdits/auto modes (no prompt) and bypass (already auto-allow); a path OUTSIDE the memory dir but inside `.claude` still prompts/guards; a symlink escaping the memory dir is rejected (realpath containment); a non-memory cwd-external path still rejected. Tool-side: write.ts/read.ts/edit.ts accept the memory root via ToolContext, reject escapes.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/permission-broker.test.ts -t "memory"`
Expected: FAIL.

- [ ] **Step 3: Implement the carve-out**

Broker: resolve the memory root from session.memory + session.cwd (resolveDir); add it as an in-scope root in isInScopeEditTool + exempt it from isSensitiveAutoEditPath (scoped to the exact root). Tool-side: add `memoryRoot?` to ToolContext + LoopDeps; resolveAgainstCwd / resolveNativeReadTarget accept the memory root as a second containment root (realpath-checked); write.ts (module singleton) reads memoryRoot from ctx; edit.ts assertEditable honors the memory root (read-first discipline satisfied or exempted for memory). Native bypass already short-circuits (:1518) — no change there.

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run server/permission-broker.test.ts server/providers/native/tools/write.test.ts server/providers/native/tools/read.test.ts server/providers/native/tools/edit.test.ts` then `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/permission-broker.ts server/accept-edits-bash.ts server/providers/native/tools/types.ts server/providers/native/tools/write.ts server/providers/native/tools/read.ts server/providers/native/tools/edit.ts server/providers/native/file-read.ts server/providers/native/loop.ts server/permission-broker.test.ts server/providers/native/tools/write.test.ts
git commit -m "feat(native): scoped memory-dir write carve-out (broker in-scope + tool containment)"
```

---

### Task 5: MEMORY.md index content loading (durable message-tail)

**Files:**
- Modify: `server/providers/native/native-session.ts` (index injection + refresh-after-write)
- Test: `server/providers/native/native-session.test.ts`

**Interfaces:**
- Consumes: `NativeAutoMemoryPort.readIndex` (Task 2); enabled state (Task 1); the durable message-tail precedent `injectSupplements` (:3219-3244) + loop drainSupplement (loop.ts:247-252) + replay (replay.ts:161-164); openFreshLog session/context seed (:1283-1328).
- Produces: a per-session first-turn durable injection of MEMORY.md content (truncated) when enabled, history-resident (survives resume), after the cache breakpoint; refreshed after a memory write.

- [ ] **Step 1: Write the failing test**

Assert: when enabled + MEMORY.md exists, the first turn's model history carries the index content as a durable user message (replayed on resume); truncated to 200 lines/25000 bytes; when disabled, not injected; after a memory Write the index re-reads (refresh); the system prompt block is unchanged (cache-stable). The injection is durable (a v3 event or supplement-style append+flush), not a transient overlay.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/providers/native/native-session.test.ts -t "memory index"`
Expected: FAIL.

- [ ] **Step 3: Implement index loading**

On the first turn (sessionStartTurnMessages precedent :3824-3833 shape, but DURABLE via supplement-style append+flush or a session/context-like seed), read the index via the port and inject it as a leading user message when enabled. Refresh after a memory-dir Write/Edit tool result settles (hook the tool-result path). Keep it out of the system block. Choose the durable carrier (supplement-style append+flush is the proven precedent; a dedicated event is Plan 2's recall pattern — for index, supplement-style suffices).

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run server/providers/native/native-session.test.ts` then `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/native-session.ts server/providers/native/native-session.test.ts
git commit -m "feat(native): load MEMORY.md index content as durable message-tail (refresh after write)"
```

---

### Task 6: E2E + decision record + final review

**Files:**
- Create: `server/providers/native/e2e-auto-memory.test.ts` + fixture memory dir
- Create: `.agents/notes/implemented/feature/2026-11-28-native-auto-memory-foundation.md`

**Interfaces:**
- Consumes: Tasks 1-5.
- Produces: e2e proving a native session writes a memory (prompt-driven Write into the dir + index pointer), a resumed session loads the index, settings toggle works; the decision record.

- [ ] **Step 1: Write the failing e2e**

Drive a native session through SessionManager with auto-memory enabled + a fixture cwd: the model Writes a memory file into the resolved dir (carve-out auto-allows) + a MEMORY.md index pointer; assert the file lands in the dir (containment), the index updates; a resumed session's first turn carries the index content; disabling auto-memory removes the prompt section + index injection. Settings POST /memory toggles live.

- [ ] **Step 2: Run to verify failure, then make it pass**

Run: `npx vitest run server/providers/native/e2e-auto-memory.test.ts`
Expected: FAIL → fix wiring gaps at the owning layer → PASS.

- [ ] **Step 3: Write the decision record**

Per notes-README: the foundation scope (settings/storage/write/index/carve-out), the dir-sharing choice, the carve-out scoped to the resolved root, the durable message-tail index carrier (cache-stable), what Plans 2/3 add (recall/dream). Durable prose, no stack narration.

- [ ] **Step 4: Gates**

Run: `npm run verify:agent-notes` then `npm run typecheck` then `npm run lint` then `npx vitest run server/providers/native server/providers/native-host-auto-memory.test.ts server/permission-broker.test.ts`
Expected: PASS (known e2e-mcp environmental flake passes isolated).

- [ ] **Step 5: Code review the full diff, fix confirmed findings, commit**

Run `code-review` on the feature diff; verify + fix; re-review non-trivial fixes. Then:

```bash
git add server/providers/native/e2e-auto-memory.test.ts .agents/notes/implemented/feature/2026-11-28-native-auto-memory-foundation.md
git commit -m "test(native): auto-memory foundation e2e + decision record"
```