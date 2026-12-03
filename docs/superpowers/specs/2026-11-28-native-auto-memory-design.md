# Native auto-memory subsystem — design

Date: 2026-11-28
Status: proposed
Owner: native provider

## Intent

Bring the native provider to full parity with the claude CLI's **auto-memory**
subsystem — the learned-memory layer (storage / write / recall / consolidation),
not the CLAUDE.md instruction chain native already has. A native session should
remember facts across turns and sessions, recall relevant memories into context,
and periodically consolidate them, with the same three settings controls claude
exposes. The user explicitly chose the full scope: write memory **and** dream
consolidation, not just the read-side settings unlock.

Ground truth: `docs/research/2026-11-27-memory-systems-research.md` (CLI binary
forensics + CRW gap analysis, cited throughout as §N). The host settings layer,
REST, persistence, lifecycle carry, UI controls, and `memory_recall` frame
rendering are ALL already provider-agnostic and complete (§3.1–3.4); native only
needs to consume the settings and emit the frames. The work is the learned-memory
subsystem itself (§4.3).

## Current state

- **Instruction memory (exists, distinct):** native's 7th host port
  `NativeMemoryPort.read(cwd)` reads the CLAUDE.md chain into a per-turn system
  overlay (`native-session.ts:2447-2455`), host impl `native-host-memory.ts`
  (worktree-aware, 1 MiB/file cap, mtime cache). This is human-written rules, NOT
  learned memory. It stays.
- **Auto-memory (gap):** `supportsMemory:false`; `applyFlagSettings` supported set
  is `['skillOverrides','effortLevel','fastMode','agent','hooks']`
  (`native-session.ts:3560-3565`) — the three memory keys throw. No memory dir,
  index, write trigger, recall, or dream. No memory event in the v3 vocabulary.
- **Host ready (§3.1–3.4):** `SessionMemorySettings`
  (`shared/session-info.ts:58-68`), `coerceMemory` (`persistence.ts:339-349`),
  `POST /sessions/:id/memory` → `setMemorySettings` → `applyFlagSettingAndPersist`,
  fork/resume/clear carry, UI three controls (`SettingsPanel.tsx:629-651,1302-1376`,
  locked by `memorySupported===false`), and the `memory_recall` render path
  (allowlist `transcript-format.ts:91`, disk passthrough `history-reader.ts:705`,
  render `frame-views.tsx:407-474`). The adapter already lists `memory_recall` as
  its responsibility (`native-host-frame-adapter.ts:42`).

## Goals

- Unlock the three settings on native: `autoMemoryEnabled` (gate read+write),
  `autoMemoryDirectory` (configurable root, `~/` expansion), `autoDreamEnabled`
  (gate consolidation). `supportsMemory:true`; UI auto-unlocks.
- **Storage:** per-cwd memory directory with `MEMORY.md` index + frontmatter topic
  files (`name`/`description`/`metadata.type: user|feedback|project|reference`),
  CLI-compatible layout (§2.2).
- **Write:** prompt-driven main-model Write/Edit into the memory dir + index
  maintenance (the CLI's primary personal-memory path, §2.3-1).
- **Index loading:** MEMORY.md content loaded into context each session (the CLI's
  primary read layer, §7.2.5), gated by auto-memory-enabled, refreshed after writes.
- **Recall:** turn-start retrieval (index + relevance floor + top-5) **persisted
  into model history** (durable v3 event, survives compact/resume), mirrored as a
  `system/memory_recall` frame (select mode) so the existing render path lights up
  (§2.4, §3.3).
- **Dream:** SERVER-LEVEL background consolidation (≥24h + ≥5 sessions threshold,
  shared CLI PID lock, hidden tool-capable run with read-only-shell +
  memory-`.md`-write constraints) reviewing touched sessions and tidying memory
  files (§2.5), surfaced via a notification + abortable.
- Settings intent survives resume/fork/clear (host carry already exists; native
  consumes it).

## Non-goals

- Team/org shared memory (`memory_list/read/write` tools, `/v1/code/memory/` sync),
  account-memory, `extract_memories` server-config background pass — these are
  CLI server-driven advanced layers with no local single-user counterpart (§4.3-2).
- Agent-memory (`Options.agents[].memory`, a separate CLI subsystem, §2.2).
- Synthesize recall mode (CLI trigger undetermined, §5.3); select mode only.
- A memory-file browse/read REST API (CRW-global gap, §3.3; recall cards show
  filename for file-backed entries, content for synthesized — inherited as-is).
- Managed enterprise policy memory, AGENTS.md, additional-working-directories
  memory (the instruction-memory note's existing deferrals).

## Anti-goals

- Memory writes escaping the memory directory (path containment).
- Recall/dream running for subagents, compact, or the dream/extract runs themselves
  (querySource exclusion, §2.4/§2.5).
- Dream concurrent runs (PID lock) or writing outside memory `.md` files.
- Neutral core importing fs/host services directly (ports discipline).
- Polluting the model's prompt-cache prefix with volatile per-turn recall content
  placed before the cache breakpoint.

## DSH comparison

DSH has **no built-in auto-memory** (§1): it outsources storage/write/recall to
third-party memory MCP servers (default-off), plus an instruction-file loader and
explicit cross-session references. The CLI has a full built-in subsystem (§2).
This design builds the **CLI-style** subsystem in native (prompt discipline +
turn-start auto-recall + background dream), NOT the DSH MCP-outsourced model —
because the goal is native↔claude experience parity (auto-recall injection +
settings surface), which the MCP route does not provide (§4.5). Native already
supports MCP, so a memory MCP server remains a zero-core-change alternative for
users who prefer it, but it is a different product shape and not this design.

Borrowed discipline from the CLI forensics: index/topic two-layer storage;
frontmatter `description` drives recall relevance; session byte budget; dream
tool constraints + PID lock + threshold. Rejected: server-side GrowthBook gating
(native owns its recall timing自主, §9.2 — local claude recall is actually OFF by
default flag, so native building its own is more functional, not less).

## Architecture

Five layers, each respecting the host-free neutral core + ports discipline
(the `NativeMemoryPort` / `native-host-memory.ts` precedent, §3.6/§4.3):

```
settings (host ready) ──> native applyFlagSettings + spawn intent
                              │
        ┌─────────────────────┼──────────────────────┐
   storage port          write prompt          index content load (D2)
   (host fs/index)       (core prompt节)       MEMORY.md → durable msg-tail
        │                     │                      │
   memory dir +          existing Write/Edit    recall supervisor (D)
   MEMORY.md index       + memory-dir carve-out  turn-start, host search
        │                     │                      │
        │                write permission        durable v3 session/memory-recall
        │                carve-out               → model history (replay/compact)
        │                                        + adapter memory_recall mirror frame
        │
   SERVER-LEVEL dream orchestrator (E)
   project-level trigger + hidden tool-capable run + shared CLI lock
   + host log scan + consolidation notice/abort
```

### A. Settings unlock (host ready, §4.2-1)

- Add the three memory keys to native `applyFlagSettings` supported set; map them
  to a neutral per-session memory-settings state (core does not know SDK key names).
- Consume spawn intent: `NativeSessionOptions.memory` (the manager already carries
  `SessionMeta.memory` through fork/resume/clear; native opts gains it). Default
  `autoMemoryEnabled` true when unset (CLI `oM()`, §2.1).
- Flip `supportsMemory:true`. The `/memory` route + `setMemorySettings` need no
  change (the rejection point is the handle, single-point unlock, §4.2-1).
- Directory resolution: `autoMemoryDirectory` with `~/` expansion + normalization;
  default to the CLI's `~/.claude/projects/<sanitized-cwd>/memory/` so native and
  claude sessions **share** memory (cross-provider continuity, the parity goal).
  Containment: the resolved dir is the write/recall/dream root; reject escapes.

### B. Storage + index (host port, §4.3-1)

Extend the memory port (or a sibling `NativeAutoMemoryPort`) with host-side fs:
- `ensureDir(root)`, `readIndex(root)` (MEMORY.md, truncated 200 lines / 25000
  bytes, §7.3), `scanMemories(root)` (`.md` topic files, exclude MEMORY.md + skills
  dirs, frontmatter parse, mtime; cap 200, §2.1), `readMemoryFile(path)` (4096
  bytes / 200 lines truncation, §7.3).
- A retrieval index for recall (BM25-style term-posting, §2.4) — host-side,
  incremental by hash+mtime. This is the largest host piece; a simpler
  substring/term scan is an acceptable first cut if BM25 is scoped out (builder
  call, flagged).
- Core receives neutral shapes only; never touches fs.

### C. Write trigger (core prompt + existing tools, §4.3-2)

- A `# Memory` prompt section (core `prompt/` precedent) rendered when
  auto-memory enabled: the memory dir path, the index format
  (`- [Title](file.md) — hook`, no frontmatter, one line ≤~200 chars), the topic
  frontmatter contract (`name`/`description`/`metadata.type`), the "save in the
  same reply" discipline, and `[[name]]` wiki-links (§2.2/§2.3-1).
- The model writes via the **existing Write/Edit tools** — no new memory tool
  (CLI's personal-memory path). The prompt instructs writing directly to the dir
  (no mkdir/existence check) and maintaining the MEMORY.md index pointer.
- Write containment + **permission carve-out (user decision, builder-check #4):**
  the default memory dir (`~/.claude/projects/<sanitized-cwd>/memory/`) sits in the
  broker's bypass-immune `.claude` sensitive zone (`permission-broker.ts:150-159,
  489-496`), and native tools hard-reject paths outside cwd. A targeted carve-out
  auto-allows writes to the **resolved memory dir only** (a controlled exception to
  the sensitive-path guard, scoped to that one root, containment preserved) so the
  "save in the same reply" discipline is usable without a prompt-per-save. The
  carve-out is keyed on the resolved memory dir (settings-driven), not a blanket
  `.claude` hole. The dream permission-rule gate (§2.5) reads this policy.

### D. Recall supervisor (core timing + host search, §4.3-3) — PERSISTENT

User decision: recall persists into the model's history (full CLI parity — the
CLI lands `relevant_memories` attachments with full content, §7.1/§9.4, so the
model still sees what was recalled after compact/resume).

- Turn-start hook in the core turn engine: when auto-memory enabled, not a
  subagent, querySource not in the exclusion set (compact/dream/extract/
  prompt-suggestion), take the last non-meta user message as query, retrieve top-5
  above a relevance floor from the host index, respect a **session** byte budget
  (CLI 61440, §7.3) accumulated over history-resident recall (not per-turn).
- **Carrier = a durable message-tail injection**, NOT a system overlay segment.
  Rationale (builder-check #2): native model history replays exclusively from v3
  events (`session-log/replay.ts`); an overlay leaves zero history trace, and
  `buildRequestBody` projects the whole system string as ONE cached block
  (`anthropic-stream.ts:163-165`), so volatile system content invalidates the
  prefix. A message-tail carrier (the `session/supplement` durability precedent)
  is both history-resident and after the cache breakpoint.
- **New v3 event `session/memory-recall`** (payload: mode + memories list with
  content) is now MANDATORY: vocabulary member + parser validation +
  `projectNativeEventToSdkLine` projection + replay/compact integration (recall
  survives compact/resume in context; compact input includes recalled content).
- The adapter ALSO emits the SDK `system/memory_recall` mirror frame
  (`mode:'select'`, `memories:[{path,scope:'personal'}]`, file-backed no content,
  §9.3) for the existing card render path + sidecar disk (§8). The durable v3
  event carries content for model history; the mirror frame carries path+scope for
  the card — two consumers, like the CLI's attachment-vs-mirror split (§7.1).
- Surfacing timing is native's own (turn-start injection, §9.2).

### D2. MEMORY.md index content loading (CLI primary read layer, §7.2.5)

Builder-check #3: the CLI has TWO read layers — the index CONTENT is always loaded
into context each session (gated only by auto-memory-on; this is the layer that
works on the author's machine today), and top-5 topic recall is a second,
separately-gated layer. The original design specified only the second. Full parity
requires the first:

- Load MEMORY.md content (truncated 200 lines / 25000 bytes, §7.3) into context
  each session, gated by auto-memory-enabled (independent of recall).
- Carrier/refresh: implemented (2026-12-03) as the `# Memory` section's index
  snapshot — refreshed at the head of each main user turn by re-reading MEMORY.md
  and swapping the snapshot only when its bytes differ. Content changes therefore
  surface on the NEXT turn, and an unchanged index keeps the prefix byte-stable.
  Trade: one prompt-cache miss per index change (accepted — a memory write is a
  low-frequency, user-visible learning moment). The earlier plan to ride a
  durable message-tail segment was not implemented; the `# Memory` section is the
  only index carrier in the current native core.
- This is distinct from the `# Memory` prompt section (C), which carries the
  write FORMAT contract (prefix-stable), not the index content.

### D3. Memory audit surface (read-only, added 2026-12-03)

The store is model-owned, so the user needs a way to see what it actually
contains. This is a READ-ONLY projection; it never creates, writes or mirrors
settings:

- `GET /sessions/:id/memory` → `MemoryStoreResponse` (`shared/memory-store.ts`):
  MEMORY.md stats (size, lines, truncated, mtime — from one bounded 25 KB / 200
  line read) plus one entry per topic file with source (`own` writable vs
  `claude` read-only compat), frontmatter type/description, real size and mtime.
  Unknown id → 404; no live handle or no host-managed store →
  `available:false` with `reason:'dormant'|'unsupported'`.
- `GET /sessions/:id/memory/file?source=own|claude&name=<bare .md filename>` →
  bounded content (64 KiB, no line cap), `truncated`, real `bytes`. The route
  decodes once then enforces the bare-filename grammar; the handle re-checks it
  (400) and the host read realpath-checks the file inside its memory root, so a
  symlink escaping the store is refused before any bytes return. Absent file /
  absent claude root → 404.
- The audit list is one level deep (nested files are not listed, because the
  read resolves by bare filename), and symlinked entries are never advertised.
- UI: Session Settings → Memory renders the list under the memory controls;
  rows open a read-only preview modal. The list re-reads after every settings
  write; model-written files appear on the next manual open/refresh.

### D4. Deterministic recall prefilter (added 2026-12-03)

The aux selector is an LLM call whose input grows linearly with the store. Above
the pool size, a deterministic lexical pass narrows the candidate list BEFORE the
selector, so cost and selector confusion stay bounded without giving up exact
matches:

- `memory-prefilter.ts`: `tokenizeMemoryQuery` (NFKC + lowercase; latin/digit runs
  ≥2 chars; CJK runs → character bigrams, single char → unigram; dedup, cap 32
  terms) and `prefilterCandidates` (idf-weighted lexical score over
  filename ×3 / description ×2 / excerpt ×1, per-term count capped at 3;
  score desc → filename asc → original order; top `PREFILTER_POOL = 20`).
- At or below 20 candidates the SAME array is returned, so small stores (and their
  aux request bytes) are unchanged. With >20, all-zero scores fail open to the
  full list — no new recall blind spot.
- `MemoryCandidate.excerpt` comes from the already-read 8 KiB frontmatter head
  (`bodyExcerpt`: strip frontmatter, trim, ≤1024 chars) — no extra I/O.
- Wiring: `runMemoryRecall` applies it after `excludeCandidates` and before
  `selectMemories`; the filename→candidate map and the `memory/recall` frame are
  unchanged. Log line `recall prefilter kept N/M` is the tuning signal; the pool is
  a constant, not a settings key.

### E. Dream orchestrator (SERVER-LEVEL background, §4.3-4)

User decision: server-level background orchestration (project-level, CLI-like).
Builder-check #1: native subagents live only inside a live session's turn and
`NativeAuxLlmPort` is single-round no-tool-loop — neither carries a project-level
background dream. (DSH has no dream/auto-memory subsystem to borrow — research §1,
it outsources to MCP; this orchestrator is native-designed.)

- A **server-level dream orchestrator** (host service, not bound to a tab/session)
  owns the trigger + run. It spawns a hidden internal run (a dedicated dream
  session kind, or a host-owned forked query) with the tool constraints below.
  New lifecycle concerns: session-list visibility (hidden/internal), GC/sleep
  interaction (a running dream blocks idle GC like a background task), abort.
- Trigger policy: auto-memory enabled + `autoDreamEnabled` + ≥24h since
  `lastConsolidatedAt` + ≥5 sessions touched since (excluding current) + scan
  throttle + permission-rule check + PID lock (§2.5). Thresholds 24h/5 (CLI
  defaults). The orchestrator evaluates triggers on a schedule / session-activity
  events (project-level, survives dormant tabs).
- Host port: `listSessionsTouchedSince(ts)` scans native session logs in stateDir;
  `readLastConsolidatedAt`/`writeLastConsolidatedAt` + PID lock.
- **Shared-dir interop (builder-check #5):** the memory dir is shared with claude
  sessions, which run their OWN dream against it. Native REUSES the CLI's lock +
  `lastConsolidatedAt` file format (`holderPid + lastConsolidatedAt`, §2.5) so the
  two consolidators mutually exclude and share the 24h clock — avoiding concurrent
  rewrite/delete of the same memory files. (Ordinary prompt-driven write races
  across providers are the same race the CLI has with itself; accepted. Dream is
  the acute case because it deletes.)
- Execution: forked run, querySource `auto_dream`, skipTranscript, tool constraints
  (read-only shell `ls/find/grep/cat/stat/wc/head/tail` + delete memory `.md`
  outside protected subdirs; other writes denied), write tracking (§2.5). Prompt
  carries the session list. Uses a tool-capable run loop (NOT the single-round
  auxLlm port) — the dream run needs Read/Write/delete tools.
- Completion: count filesTouched, emit a consolidation notice (surfaced via the
  notification path, visible regardless of which tab is focused); failure rolls
  back the lock timestamp; user-abortable (the orchestrator exposes an abort).

## Constraints

- Neutrality: core imports only neutral vocabulary/shared/Node builtins/sibling
  core; fs/index/log-scan via ports; SDK projection in the adapter. Pins:
  `neutrality.test.ts`, `host-free.test.ts`.
- Prompt-cache: recall + index content ride a durable message-tail carrier (after
  the cache breakpoint), NOT the single cached system block; the `# Memory` write
  prompt section (stable format contract) stays prefix-stable.
- Containment: memory writes confined to the resolved memory dir (the carve-out is
  scoped to that root); dream shell read-only + memory-`.md` delete only.
- querySource exclusion: no recall for subagent/compact/dream/extract runs.
- Dream mutual exclusion: shared CLI lock format in the shared dir; a running dream
  blocks idle GC; abortable.
- Diagnostics via `createLogger`; metrics finite-enum labels.
- The instruction-memory port (CLAUDE.md chain) is untouched — auto-memory is a
  separate subsystem sharing the port pattern, not replacing it.

## Decisions made here (builder calls + user answers)

User answers (builder-check forks):
- **Dream ownership = server-level background orchestrator** (project-level,
  hidden tool-capable run, notification + abort). DSH has no dream to borrow
  (research §1); native-designed, CLI-like.
- **Recall persists into model history** — durable v3 `session/memory-recall`
  event (mandatory) + replay/compact integration; message-tail carrier (resolves
  the single-cached-system-block constraint).
- **Write permission = targeted memory-dir carve-out** (auto-allow the resolved
  memory dir only, containment preserved, scoped exception to the sensitive-path
  guard).

Builder calls:
- Build CLI-style auto-memory (not DSH MCP-outsourced) — parity goal.
- Memory dir defaults to the CLI's `~/.claude/projects/<sanitized-cwd>/memory/`
  (share with claude); `autoMemoryDirectory` overrides with `~/` expansion.
- **MEMORY.md index content loading IS in scope** (CLI primary read layer, §7.2.5)
  — per-session durable message-tail injection, refreshed after writes.
- Write via existing Write/Edit + prompt discipline (no new personal-memory tool).
- Recall select mode only; native-owned turn-start surfacing; session byte budget
  over history-resident recall.
- **Dream reuses the CLI lock + lastConsolidatedAt format** in the shared dir for
  mutual exclusion + shared 24h clock (builder-check #5).
- Retrieval index: BM25-style preferred; term/substring scan acceptable first cut.
- Team/org/account/extract_memories/synthesize/agent-memory out of scope.

## Left to the builder

- Port decomposition: extend `NativeMemoryPort` vs a sibling `NativeAutoMemoryPort`;
  exact method signatures (fs/index/log-scan/lock).
- The retrieval index implementation (BM25 vs simpler scan) and its host module.
- The memory-dir carve-out mechanism in `permission-broker.ts` + native tool path
  validation (scoped to the resolved dir).
- The `session/memory-recall` v3 event payload shape + replay/compact integration
  details; the message-tail injection point in the turn engine.
- The server-level dream orchestrator: dream session/run kind, trigger scheduling
  (timer vs session-activity events), notification/abort surface, GC/sleep
  interaction, hidden-run lifecycle.
- Index-content refresh mechanism (re-read after write).
- Test fixture memory dirs + e2e assertion shapes.

## Test plan

- Settings: applyFlagSettings accepts three keys; spawn intent consumed;
  supportsMemory:true; UI unlock; directory ~/ expansion + containment; lifecycle
  carry (resume/fork/clear).
- Storage port: index read/truncation; scan excludes MEMORY.md/skills; frontmatter
  parse; file truncation; dir containment.
- Write: prompt section rendered when enabled; model Write lands in memory dir +
  index pointer; disabled → no memory prompt/write; **carve-out auto-allows the
  resolved memory dir in default/acceptEdits/bypass, rejects escapes, leaves other
  `.claude` paths guarded**.
- Index loading: MEMORY.md content injected each session when enabled (truncation
  200 lines/25000 bytes); refreshed after a write; disabled → not loaded.
- Recall: turn-start retrieves top-5 above floor; session budget over history;
  querySource exclusion (subagent/compact/dream); **durable v3 event survives
  compact/resume in model history**; memory_recall mirror frame shape (select,
  path+scope, no content); render + sidecar disk survival (cold restart).
- Dream: server-level trigger gating (24h/5); **shared CLI lock excludes a
  concurrent CLI/native dream**; tool constraints (read-only shell + memory-.md
  delete); filesTouched notice; failure rollback; autoDreamEnabled gate; abort;
  running dream blocks idle GC.
- Neutrality/host-free pins extended for the new port(s).
- E2E: a native session writes a memory, a new session recalls it, dream
  consolidates — parity with the claude path's enabled-set/settings surface.

## Files touched

- `server/providers/native/ports.ts` — auto-memory port(s) (fs/index/log-scan/lock).
- `server/providers/native-host-memory.ts` (or sibling) — host fs/index/log-scan/lock.
- `server/providers/native/native-session.ts` — settings state, recall supervisor,
  index loading, applyFlagSettings keys, spawn intent.
- `server/providers/native/native-provider.ts` — supportsMemory:true, memory opts.
- `server/providers/native/prompt/` — `# Memory` write-contract section.
- `server/providers/native/vocabulary/session-event.ts` — `session/memory-recall`
  event (+ parser validation); `session-log/replay.ts` + compact input integration.
- `server/providers/native-host-frame-adapter.ts` — memory_recall mirror projection
  + `projectNativeEventToSdkLine` for the new event.
- `server/permission-broker.ts` (+ native tool path validation) — memory-dir
  write carve-out.
- A server-level dream orchestrator (host service) + dream session/run kind +
  notification/abort surface; GC/sleep interaction.
- Tests alongside each; e2e; decision record on implementation:
  `.agents/notes/implemented/feature/2026-11-28-native-auto-memory.md`.