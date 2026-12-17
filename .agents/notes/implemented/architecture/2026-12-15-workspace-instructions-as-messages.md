# Agent Note: Workspace instructions ride durable sourced user messages

Status: implemented

## Problem

Workspace instructions (`AGENTS.md` / `CLAUDE.md` chains) were injected as a
per-turn system-prompt overlay (`# Memory Files`). That model had four gaps:

- The system prefix changed whenever an instruction file changed, invalidating
  the cached prompt prefix for every turn.
- The overlay refreshed only at turn start; instructions for nested directories
  (`AGENTS.md` in a subtree the agent touches) never entered context.
- The host merged whole chains from separate sources without per-directory
  candidate ordering, content dedupe (this repository's `CLAUDE.md → AGENTS.md`
  symlink was injected twice), or any chain-level budget.
- What the model actually saw was not recorded as a session event, so exact
  instruction history could not be replayed from the log.

The [native memory note](../feature/2026-11-27-native-memory-and-behavior.md)
chose the per-turn overlay over a reminder message; this decision supersedes
that injection-vehicle choice while keeping its chain shape, worktree-aware
resolution and per-file 1 MiB cap. (Its behavior sections were later removed —
see [Remove native behavior prompt sections](../simplification/2026-12-17-remove-native-behavior-sections.md).)

## Decision

1. **Instructions are durable, sourced user messages.**
   `NativeInstructionController` (`server/providers/native/instructions.ts`)
   folds the visible instruction state out of model history (latest baseline +
   change batches), reconciles it against the host instruction read, and emits
   at most one `UserMessage` per round with source
   `{ kind: 'agent-instructions', form: 'instructions', baseline?, baselineIdentity?, changes }`.
   The session persists it as a `user/message` log event and flushes before
   delivery; the loop's round-top drain (`LoopDeps.drainInstructionContext`)
   appends it to history after the entering user prompt. The controller is
   stateless across instances: history is the state, so compaction, resume and
   fork need no persisted shadow.
2. **Hidden from the transcript read path.**
   `projectNativeEventToSdkLine` maps an instruction-source user message to
   `null` (the same null projection operational context events use); no live
   conversation frame is emitted. History paging, search, cache and the
   transcript render face never see the message, while the model history
   replay (`historyFromEvents`) preserves its typed source. Fresh and forked
   logs are v3 and a resumed v1/v2 log migrates eagerly at open, so the legacy
   projection never drops the source in practice; `eventRequiresV3` marks the
   event as v3-only for the migration detector.
3. **Rendering and budget** (`server/providers/native/prompt/instructions.ts`):
   `<system-reminder>` templates for baseline, complete replacement,
   additional, updated and removed instructions; a precedence intro
   ("more specific instructions take precedence… do not override system,
   developer, or direct user instructions"); `</system-reminder>` escaping;
   and a per-chain byte budget (user-global and project budgeted separately at
   64 KiB: broader files are omitted before the most specific file is
   truncated, and a visible notice names omitted/truncated paths).
4. **Host composer** (`server/instructions/compose.ts`; exposed as
   `NativeMemoryPort.readInstructions`, implemented by `createHostMemoryPort`
   in `server/memory-sources/registry.ts`): the built-in reader
   (`server/providers/native-host-memory.ts`, now `AGENTS.md` +
   `AGENTS.local.md` plus the fixed user-global roots in item 10,
   worktree-origin aware) and plugin memory sources are
   classified into per-directory candidates, ordered broad→specific with
   candidate order `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`,
   `AGENTS.local.md`, `CLAUDE.local.md`, content-deduped by trimmed digest per
   directory group, and emitted with project-relative display paths and a
   stable discovery identity (`cwd` + base + resolved `workspaceInstructions`
   config; content changes surface as per-file digest transitions, not
   identity changes). A port that only implements the legacy flat `read` still
   works through an adapter with the same candidate classification and
   trimmed dedupe (its identity keys on cwd + `maxBytes` so file-set changes
   surface as change batches).
   `readInstructions(cwd, { activeDirs? })` forwards those active directories
   to the built-in reader's `readDirs` (`AGENTS.md` + `AGENTS.local.md`) and to
   plugin memory sources through the optional `MemorySourceReadParams.dirs`
   (`plugins/claude-plugins` probes its CLAUDE.md candidates in them), so nested
   directories are read from disk, not only reordered.
5. **Touches discover nested scopes.** Successful first-party
   `Read`/`Write`/`Edit` results report their path (`LoopDeps.onToolTouch`);
   relative paths resolve against the session cwd. The controller marks the
   next read dirty and records the directories between cwd and the touched
   file. The next round's drain re-reads and emits
   `Additional instructions from:` / `Updated instructions from:` /
   `Instructions removed:` changes. Subagent touches bubble into the same
   session controller (`AgentToolDeps.onToolTouch`), and each nested run
   reconciles its own nested history so it receives the current baseline and
   deltas.
6. **Lifecycle.** Turn-start `prepare(history)` force-re-reads the chain so
   edits land on the next turn (and keeps the `# Environment` repository fact
   fresh); after `session/compact` the spliced history has no baseline, so the
   next round re-emits the baseline; a changed discovery identity (cwd/base/
   config) emits a complete replacement baseline plus removals; resume
   reuses a compatible baseline from replayed history without a duplicate;
   fork copies instruction messages with the rest of the prefix.
7. **Pricing and hooks.** Instruction messages count as history tokens; the
   `Memory Files` breakdown row is carved out of the conversation residual
   from visible instruction messages (clamped so rows still sum to the total).
   `InstructionsLoaded` fires from injected messages: `session_start` on the
   first baseline, `compact` on the post-compact reload, and
   `nested_traversal` for touched-scope loads and updates.
8. **Unreadable candidates are unavailable, not absent.** Non-absent stat/read
   errors and over-cap files are reported through `unavailable` on the read
   result (plugins through `MemorySourceReadResult.unavailable`); a source
   that throws, times out, is denied or returns a malformed top-level result
   is reported in `unavailableSources`. Files carry their contributing
   `source` id and changes persist it, so failed-source visible scopes can be
   mapped to directory groups. The controller computes blocked directory
   groups from `unavailableScopes` and failed-source visible scopes and
   suppresses set/replace/remove for them: fresh baselines still emit readable
   files, replacement baselines are deferred until every directory group is
   readable again (no partial replacement), and a genuinely absent file still
   emits `Instructions removed:`. Budget suppression (`suppressed`) is
   unchanged. Unreadable candidates still claim their repo-relative key in the
   reader chain, so a lower-precedence worktree/origin copy cannot silently
   take their place.
9. **Configuration surface.** `config.json` gained `workspaceInstructions`
   (`maxBytes`, `maxSourceBytes`, `projectRootMarkers`,
   `instructionFileCandidates`, `localInstructionFileCandidates`; defaults
   equal the previous constants, documented in `CONFIG.md`). The resolved
   config is read live through `NativeConfigPort.workspaceInstructions` (the
   controller reads it each round and includes it in its read-cache key) and
   participates in the host composer's baseline identity, so a config edit
   emits a complete replacement baseline on the next turn (resume
   compatibility follows the same identity); `maxBytes: 0` disables loading
   while existing visible instructions stay in history. Candidate lists filter
   and order conventional candidates without taking ownership from sources:
   removed conventional names are filtered out, the bundled `claude-plugins`
   plugin's memory source receives `candidates` + `maxSourceBytes` through
   `MemorySourceReadParams` and skips unlisted/over-cap probes (the built-in
   reader reads the same live config through its own getter), and custom names
   contributed by other memory-source plugins remain allowed
   (sorted after configured ones unless listed). User-global files are not
   filtered. `projectRootMarkers` selects the display base and identity only;
   the ancestor walk still reaches the filesystem root. Invalid fields warn
   and fall back per field.
10. **Fixed user-global AGENTS.md roots.** The built-in reader loads
    `<stateDir>/AGENTS.md` (logical dir `user-global`, harness home) then
    `~/.agents/AGENTS.md` (logical dir `agents-global`, the shared root used
    by `agents-user` skills) before the project chain; each root contributes
    the fixed `AGENTS.md` only (no user-level local overlay). User-scope files
    from every source — both built-in roots plus `claude-plugins`'s
    `~/.claude/CLAUDE.md` — share one candidate/dedupe/rollback group
    (`user-global`, precedence state dir → `~/.agents` → plugin user file)
    while keeping distinct persisted scope keys (`user-global\0AGENTS.md`,
    `agents-global\0AGENTS.md`, `user-global\0CLAUDE.md`); the shared group
    means an unreadable `~/.agents` root holds state-dir/plugin user changes
    back too, matching DSH group-rollback semantics. Roots are host policy
    resolved in `server/instructions/user-roots.ts` and injected by
    `native-host-adapters.ts` (`NativeHostPortsDeps.userRoots` test seam) —
    not `workspaceInstructions` config, no env override. User files stay
    exempt from project candidate lists and `projectRootMarkers`, but count
    against `maxBytes` (user-global chain) and `maxSourceBytes`. Project
    directory keys colliding with the reserved user keys are escaped to
    `./<dirKey>` in scope keys only (display scope keeps the real relative
    name). A port implementing only the legacy flat `read` does not gain user
    roots.
11. **Root-marker metadata failures reject the read.** Marker discovery follows
    DSH's root-marker semantics: only confirmed absence (`ENOENT`/`ENOTDIR`)
    continues upward / counts as no marker; every other stat or read error
    (permission, I/O) is rethrown unchanged and rejects that instruction read
    — neither falling back to cwd nor selecting an ancestor base/identity.
    Covers the composer's configured `projectRootMarkers` walk
    (`server/instructions/compose.ts`) and the built-in reader's `.git` marker
    / worktree-pointer reads (`server/providers/native-host-memory.ts`); the
    bundled `claude-plugins` plugin's memory source applies the same rule, where the
    memory-source contract turns the throw into `unavailableSources` + warning
    + last-good rollback instead of failing the whole read. Instruction
    candidate files keep their separate `unavailable` policy; a malformed
    worktree pointer stays a warn + boundary stop. Turn-start `prepare` /
    round-top reconcile failures surface through the existing turn error
    result (no instruction event is written), and a later healthy read
    reconciles normally.

## Alternatives considered

**Keep the per-turn system overlay (the superseded 2026-11-27 choice).**
Rejected: no nested-touch discovery, no per-file update without rewriting the
system prefix, no durable provenance of what the model saw, and the host had
no place to dedupe or budget the merged chain.

**Add a dedicated `session/instructions` durable event (B2).** Rejected: the
v3 log accepts only the closed `V3_EVENT_TYPES` set, so a new event type
requires a session-format version change and touches every exhaustive switch
(format, migration, fork, replay, host adapter). A sourced `user/message`
already exists, replay already preserves its source, and DSH uses the same
sourced-user-message shape.

**Only move the review/convention rules into root `AGENTS.md`.** Rejected as
the engine fix: it helps the in-context rules but leaves nested discovery,
dedupe and budgeting unsolved.

**Keep the baseline in the system overlay and inject only nested deltas as
messages.** Rejected: two carriers for one instruction set made ordering,
precedence and compaction handling harder to reason about.

**Roll back only the failed candidate instead of its directory group.**
Rejected: a missing or unreadable sibling changes duplicate ownership inside a
directory (`AGENTS.md` vs `CLAUDE.md`), so the candidate group is held back as
a unit (DSH group-rollback semantics).

**Let the built-in reader own the configured candidate list (DSH-style).**
Rejected: the built-in reader reading `CLAUDE.md` would keep the Claude chain
alive when the bundled `claude-plugins` plugin's memory switch is off, breaking the
plugin-boundary decision. Candidate lists therefore filter and order source
contributions, and sources receive the list to skip probes.

## Consequences

- `# Memory Files` is gone from the system prompt; the system prompt stays
  byte-stable across instruction edits, and instruction messages are
  append-only until compaction.
- Subagent runs receive instruction messages in their ephemeral nested
  history; nested instruction messages are not persisted as sidechain log
  events (the nested run's existing transcript persistence is unchanged).
- An over-budget changed file is suppressed in memory until its content
  changes; after resume it is re-attempted once.
- Transient read failures and over-cap files never emit removals; a
  permanently over-cap candidate holds its directory group's delta updates
  until it is readable again.
- Configuration is global (`config.json` only — no settings-panel UI,
  `PUT /api/config`, `cli config set`, or per-profile override). Candidate
  lists cannot make a source read a brand-new conventional name; new names
  still come from memory-source plugins (listing a custom name only gives it
  an explicit precedence rank). A port implementing only the legacy flat
  `read` keeps its old shape (no candidate filtering or source cap; the host
  owns those on the `readInstructions` path).
- Source-level failure protection relies on visible entries carrying `source`;
  instruction messages written by older logs before this field existed cannot
  be mapped back to a failed source on the first post-upgrade failure.
- A non-missing stat/read error on a root marker fails the instruction read
  with the original error (surfaced as the turn's error result) instead of
  continuing with a possibly wrong ancestor identity; plugin-owned chains
  surface the same condition as `unavailableSources`, and already-visible
  instructions remain in history for the next healthy read to reconcile
  against.
- The host reads the chain at each turn start and on touched-scope rounds
  through the existing per-reader stat cache.
- Older binaries reading a v3 log with an instruction-source user message
  accept the event but would render it as a plain user message (they ignore
  the source).
- `renderMemorySection` and its overlay tests are deleted; `prompt/overlay.ts`
  keeps only the auto-memory and environment renderers.
- The [native memory note](../feature/2026-11-27-native-memory-and-behavior.md)
  keeps its chain shape, worktree resolution and per-file cap; its behavior
  sections were later removed ([Remove native behavior prompt
  sections](../simplification/2026-12-17-remove-native-behavior-sections.md)),
  and its "per-turn system overlay, not a reminder message" choice is
  superseded by this record.