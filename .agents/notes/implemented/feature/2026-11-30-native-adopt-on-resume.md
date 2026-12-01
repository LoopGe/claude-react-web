# Agent Note: Lazy adopt-on-resume — claude sessions convert to native on first use

Status: implemented

## Problem

The [native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
deletes the claude provider in Phase 4; existing claude sessions (CLI JSONL
under `~/.claude/projects`) must survive. The Phase 0 verdict chose **lazy
adopt-on-resume** (the DSH read/write-split precedent): convert only what is
used, when it is used, source byte-identical, lossless-by-refusal.

## Decision

`server/providers/native-adopt.ts` (host-side; the neutral core never imports
it) converts a CLI transcript to neutral v3 events and publishes a successor
log; the resume/fork funnel flips the session's provider on success.

### Converter — the REAL CLI disk format

Verified against the repo's own format readers (history-reader's
normalization contract, transcript-sidecar's duplicate-row repair,
tasklist-state's boundary scan), not an idealized shape:

- **Per-block assistant coalescing**: the dominant disk shape is one line per
  content block sharing `message.id`; consecutive same-id lines coalesce into
  ONE assistant/message (usage once, last stop_reason wins). The coalesced
  message id is the LAST constituent line's uuid — the CLI turn-anchor cut
  point (`turnAnchorsFromJsonl`), so the last-turn fork anchor resolves.
- **Sidechain axis reconstruction**: CLI disk lines LACK
  `parent_tool_use_id` (live-wire-only); `isSidechain:true` lines get the
  nearest preceding main-thread Agent/Task/Explore tool-call id (constant
  synthetic fallback keeps replay exclusion + coalescing correct).
- **Skip set** (non-content): file-history-snapshot, queue-operation, summary,
  progress, last-prompt, attachment, ai-title, tool_use_summary,
  tool_progress; non-compact `system` subtypes skip as a class; `isMeta` user
  lines skip (CLI metadata, never model history).
- **Compact**: boundary + adjacent isCompactSummary user line → one
  `session/compact` (context = native's standard context line — the CLI has
  no snapshot; a documented inherent difference). Unpaired boundary refuses;
  a boundary-less summary (older format) synthesizes from its own uuid.
- **User content**: results-first emission (the API requires tool_result in
  the message right after the tool_use turn; the wire projection closes the
  result group on any plain user message), ONE user/message per line (uuid
  identity unique); empty-string turns and empty text blocks emit nothing;
  tool_result absent/null content is an empty result, other shapes refuse.
- **Strict refusal**: unknown line type, unknown block, malformed structure
  (thinking non-string, redacted without data, tool_use without object input,
  image ref failing the shared `isImageRefBlock` guard, unsupported MIME) →
  the WHOLE conversion refuses with the line index; nothing is written.
- Images: legacy base64 preserved verbatim (migration precedent); store refs
  ride through validated. Sources use the closed union's existing kinds
  (assistant provenance `provider:'claude'`).
- The parse/convert loop yields every 500 lines (resume hot path).

### Publication — atomic temp+fsync+rename

Serialize with yielding → async write to `<log>.adopting` → fsync on the
WRITE handle (Windows refuses read-only fsync; the attachment-store idiom) →
rename. A crash leaves the temp artifact, never a partial final file — the
completeness check cannot mistake a crash for a conversion. An existing
VALID successor is the idempotent outcome; a torn/corrupt one (a legacy
artifact) is deleted and re-converted from the intact CLI source. The CLI
JSONL is only ever READ.

### Routing

`adoptToNativeIfPossible` in `doResume` and `doFork`, AFTER the refusal gates
(tombstone/cwd; mutable/rebuild/Side-Chat/completed-turn) and BEFORE the
transcript probe — a refused operation never converts its source. The method
is a thin delegation: the policy (`adoptClaudeMetaToNativeIfPossible`, the
`meta.provider === 'claude'` + `defaultProvider === 'native'` gates, the
native credential mirror, the flip + upsert) lives provider-side in
`server/providers/native-adopt.ts` — seam item ④ (pinned by
`seam-neutrality.test.ts`) forbids provider-name comparisons inside
`session-manager.ts`, so the manager only passes its override-aware default
provider name as an opaque string. Tokenless users keep claude. Success flips
`meta.provider` + upsert. Picker dedup rides the existing
provider-consistency guards + the idempotent flip (no new code). Load
coercion stays Phase 4's (claude still resolves).

## Alternatives considered

- **Ride the native writer's wx fresh-seed path.** Tried first; rejected after
  review: a single writeFileSync is not atomic (a torn tail is detectable, but
  the batched-append variant left a header-only crash artifact the
  completeness check accepted — silent history loss). Temp+rename is the DSH
  discipline the plan originally specified.
- **Preserve per-block assistant events (no coalescing).** Rejected: splits
  thinking from its tool_use turn — the Anthropic API rejects that history.
- **Source-order emission for mixed user content.** Rejected: interleaved
  text closes the wire tool_result group; results-first is the valid
  normalization (and keeps one user/message per line).
- **Eager bulk migration / read-only retention / sunset.** Rejected by the
  Phase 0 verdict (recorded in the removal plan).

## Consequences

Known gaps — documented, loud, bounded:

- **Intermediate fork anchors**: `turnAnchorsFromJsonl` also emits anchors for
  intermediate per-block lines; coalescing keeps only the last uuid, so a
  fork/discard cut at an intermediate backfilled anchor throws
  `fork-boundary` (LOUD, not silent) on an adopted session. Last-turn fork
  works. The fix is provider-aware anchor backfill — a follow-up.
- **Parallel/nested sidechain attribution**: old inline-sidechain lines carry
  no per-agent id; fan-out attributes to the nearest spawner (main-history
  exclusion stays correct; per-agent drill-in is best-effort).
- **Modern subagent transcripts**: the CLI writes them to separate
  `subagents/` files; adoption converts the MAIN transcript only — an adopted
  session's subagent drill-in does not show the CLI-side inner conversations.
  Main model history is lossless.
- **tool_use_summary display cards** are skipped (no neutral event for them);
  the grouped-tool display differs from the claude render.

## Testing

`native-adopt.test.ts` (21): realistic fixtures (per-block lines, isSidechain
without parent, last-prompt/attachment/ai-title), coalescing + anchor uuid,
results-first + unique line uuid, isMeta skip, compact floor via
`historyFromEvents`, sidechain exclusion, strict refusals, publication
(byte-identical source, idempotence, torn replacement, refusal writes
nothing). `session-manager.test.ts` "adopt-on-resume": token converts+flips,
tokenless keeps claude, refusal keeps claude, native meta untouched. Full
manager + session-log suites pass; typecheck green.

## Related

- [Native-only provider removal](../../proposed/architecture/2026-11-30-native-only-provider-removal.md)
  — Phase 3b of the plan.
- [Design spec](../../../../docs/superpowers/specs/2026-11-30-native-adopt-on-resume-design.md)
  — the mapping table and resolved implementation decisions.
- [Settings-file hooks bridge](2026-11-30-settings-file-hooks-bridge.md) —
  Phase 3a, the sibling compatibility piece.