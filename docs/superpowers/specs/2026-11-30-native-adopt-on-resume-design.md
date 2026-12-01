# Native adopt-on-resume design (native-only plan Phase 3b)

> 2026-11-30. Decision record: the
> [native-only provider removal plan](../../../.agents/notes/implemented/architecture/2026-11-30-native-only-provider-removal.md)
> Phase 0 verdict — lazy adopt-on-resume, the DSH read/write-split precedent
> (read open migrates in memory, write open publishes a non-overwriting
> successor, lossless-by-refusal). This spec is the implementation design.

## Goal

The first resume/fork of a claude-provider session — when native is usable —
converts its CLI JSONL transcript into a native v3 successor log and routes
the session to native. The CLI JSONL stays **byte-identical** (it is the
source of truth until Phase 4 decides its fate). Unconverted sessions stay
browsable/searchable through the existing history-reader projection. A
conversion that cannot be faithful **refuses loudly** and the session stays
claude — never a lossy or partial successor.

## Non-goals

- Eager bulk migration (converts only what is used, when it is used).
- Converting tokenless users' sessions: while the claude provider exists,
  tokenless resume keeps riding the CLI (native has no credential for them).
  The gate is the same auth fact `effectiveDefaultProvider()` reads.
- Deleting the CLI JSONL reader — it stays for unconverted sessions (a
  bounded, shrinking reader).
- Live reload / two-way sync: adoption is one-way, once.

## Architecture

### 1. Converter — `server/providers/native-adopt.ts` (host-side)

Input: the CLI transcript's parsed JSONL lines. Path resolution reuses
history-reader's `findTranscriptFile` (the `CLAUDE_CONFIG_DIR`-aware scan);
the line parse is the trivial JSONL split in the adopt module (the converter
validates every structure itself — render-normalize is NOT applied, model
history needs the raw blocks). Output: neutral `NativeSessionEvent[]`, or a
refusal `{ reason, index }`.

**Real disk format** (verified against the repo's own CLI-format readers —
history-reader's normalization contract, transcript-sidecar's duplicate-row
repair, tasklist-state's boundary scan): the dominant assistant shape is ONE
LINE PER CONTENT BLOCK sharing `message.id` (coalesced into one
assistant/message; usage once, last stop_reason wins); CLI lines LACK
`parent_tool_use_id` (live-wire-only) — sidechain lines carry `isSidechain:true`
and the parent axis is reconstructed from the nearest preceding main-thread
Agent/Task/Explore tool-call (deterministic synthetic fallback keeps replay
exclusion correct when the spawn is unrecorded); `last-prompt` (around every
turn), `attachment`, `ai-title` join the non-content skip set. Block order
within a user line is preserved exactly (a tool_result emits at its position;
a plain user message never closes a tool-result group ahead of a later
result). Malformed blocks REFUSE (no fabricated signature/media_type/input).
The parse/convert loop yields the event loop every 500 lines (the resume hot
path must not stall WS fan-out).

Mapping table (CLI line → v3 event):

| CLI line | v3 event | notes |
| --- | --- | --- |
| `user`, main thread, human content | `user/message` | uuid preserved as message id; envelope `parentToolUseId: null`; `isCompactSummary` lines route to the compact row below instead |
| `user` carrying `tool_result` blocks | `tool/result` (one per block) | v3 splits tool results out of user content; envelope parent = the line's sidechain axis, NOT the tool_use_id |
| `assistant` | `assistant/message` | content blocks text/thinking/tool_use → neutral blocks; thinking signature preserved; `stream: []` (CLI JSONL has no chunk timing); usage/stop_reason carried |
| `system` `compact_boundary` + the adjacent `isCompactSummary` user line | `session/compact` | legacy (forward-fence-free) compact: replay floors at it; `retainHistory` absent; uuid = boundary uuid |
| sidechain lines (`isSidechain` / `parent_tool_use_id`) | same events, envelope `parentToolUseId: <string>` | null-vs-string is load-bearing; sidechain excluded from main model history by replay, rendered via projection |
| `summary` | skip (known) | title policy unchanged — adoptDiskSession never derives titles from content |
| `file-history-snapshot`, `queue-operation`, `progress`, non-compact `system` subtypes | skip (known, explicit rule table) | non-content metadata |
| **anything else** | **REFUSE the whole conversion** | lossless-by-refusal; no native log written; source intact; claude resume still works |

Envelope facts: `seq` contiguous from 0; `time` from the line timestamp
(fallback: file mtime / now, monotonic); message ids = CLI uuids (the
migration's uuid-preserving precedent).

### 2. Successor publication (DSH write-open discipline)

Convert in memory → publish through the native writer's OWN fresh-seed path
(`NativeSessionLog.open` with a neutral seed): it serializes header + events
and writes with `flag: 'wx'` — **non-overwriting** (EEXIST →
`NativeSessionStorageError('exists')`). The seed renumbers seq contiguously.
The fresh-seed write is a single writeFileSync, NOT temp+rename — so a crash
mid-publish can leave a TORN file. Adoption therefore VALIDATES an existing
successor (load + completeBytes === totalBytes): a valid one is the idempotent
outcome; a torn/corrupt one is a failed adoption artifact (never user data) —
deleted and re-converted from the intact CLI source. The CLI JSONL is only
ever READ.

### 3. Routing (resume/fork funnel)

Insertion points: `doResume` and `doFork`, in both cases AFTER the refusal
gates (tombstone/cwd for resume; mutable/rebuild/Side-Chat/completed-turn for
fork) and BEFORE the transcript probe + provider selection — a refused
operation must never convert/flip its source as a side effect. A live source
forks on its own provider (no adoption). When native is usable
(`effectiveDefaultProvider() === 'native'` — the live auth fact):

1. Attempt adoption (convert + publish).
2. Success → `meta.provider = 'native'`, upsert, resume/fork through native.
3. Refusal → log the reason, fall back to the claude path (today's behavior).
4. Tokenless → claude path unchanged (no conversion attempt).

Fork of an unconverted session adopts the SOURCE first, then native fork
seeds from the successor (fork inherits the converted history; the source
JSONL still untouched).

### 4. Picker dedup — rides the existing guards

The manager's `listResumable` merge already skips a provider row whose
persisted `meta.provider` disagrees (the provider-consistency guards). Once
adoption flips the meta, the claude row is skipped and the native row wins —
no new dedup code. The crash window (successor published, meta not yet
flipped) self-heals: the picker shows the claude row, and its resume hits the
idempotent `hasNativeSessionLog` branch and flips. Adding a native-log skip
on the claude row WITHOUT the flip would hide the session from both listings
— deliberately not done.

### 5. Load coercion — deferred to Phase 4

While the claude provider exists, the missing-provider coercion to `claude`
is valid. The idempotent flip already covers the practical stale-meta case
(claude meta + existing successor → resume flips). The coercion edit itself
belongs to the deletion phase, when `claude` stops resolving.

## Fidelity checkpoints (testing)

- **Model-history round-trip**: for a fixture CLI corpus (human turns,
  tool_use/tool_result pairs, thinking blocks, a compact boundary + summary,
  sidechain lines, an interrupt), `historyFromEvents(converted)` equals the
  history the CLI resume constructs: compact floor, sidechain exclusion,
  tool_result grouping, retained-thinking filter.
- **Render parity**: `projectNativeEventToSdkLine` over the converted events
  yields the same renderable rows (uuid-stable) as history-reader over the
  source.
- **Refusal**: an unknown line type → no native log, source byte-identical,
  claude resume unaffected; the refusal reason names the line.
- **Idempotence / non-overwrite**: second resume reuses the successor; a
  pre-existing native log is never rewritten.
- **Auth gate**: tokenless resume never converts; with a token, converts
  once and flips meta.
- **Picker**: one row per converted id.

## Resolved implementation decisions

- **Sources**: the closed union's existing kinds — user turns `{kind:'user'}`,
  assistant `{kind:'model', provider:'claude', model:<line model>}` (honest
  provenance: the CLI produced them), tool results `{kind:'tool', callId}`.
  No new source kind invented.
- **Compact context**: `userText('')` DOES inject an empty user message, so
  the adopted compact carries `contextSnapshot(cwd)` — native's standard
  context line, the same one native's own compacts replay. A documented
  inherent vocabulary difference (the CLI injected its env context separately).
- **Tool-result identity**: one CLI user line may carry several results; each
  gets the deterministic derived id `<lineUuid>:<tool_use_id>` (stable across
  re-conversion; the uuid-preserving precedent extended, not broken).
- **Thinking**: blocks map verbatim (signature/redacted data preserved);
  replay's `isRetainedThinkingBlock` filter applies uniformly — unsigned
  thinking drops on replay exactly as native's own.
- **Images**: legacy inline base64 preserved verbatim (the migration
  precedent — no conversion-time offload); a normalized ref rides through.
- **Unpaired compact boundary** (transcript ends mid-compact, or a non-summary
  line follows): REFUSE — a faithful floor cannot be constructed. A summary
  WITHOUT a boundary (older CLI format) synthesizes the compact from its own
  uuid — identical floor semantics.
- **isMeta user lines**: mapped as ordinary user text (model-visible context
  in the CLI); empty-content user lines emit nothing.
