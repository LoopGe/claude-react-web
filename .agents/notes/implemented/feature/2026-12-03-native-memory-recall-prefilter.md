# Agent Note: Deterministic lexical prefilter for memory recall

Status: implemented

## Problem

Recall handed every eligible memory file to the aux LLM selector: the prompt is
`query + Available memory files` with one line per candidate, so the store's
whole size (up to 200 index lines, and every topic file enumerated from disk)
became input tokens and selector noise. Large stores therefore paid more per
turn and pushed exact lexical matches into a crowd, with no deterministic floor.

## Decision

Superseded by [auto-memory as a bundled App Plugin](../architecture/2026-12-18-auto-memory-as-plugin.md): the prefilter now lives in the bundled `memory` App Plugin's recall handler (`plugins/memory/`).

Add a pure, deterministic narrowing pass ahead of the selector — no I/O, no
aux call, no new setting:

- **Tokenizer** (`tokenizeMemoryQuery`): NFKC + lowercase; latin/digit runs of
  length ≥2; CJK runs → character bigrams (a single character stays a unigram);
  dedup and cap at 32 terms. Empty query → no terms → fail-open.
- **Scorer** (`prefilterCandidates`): idf `log(1 + N/df)` × field weight
  (filename 3, description 2, excerpt 1) × min(count, 3), summed over terms.
  Order: score desc → filename asc → original index, so it is stable and
  independent of input order.
- **Pool** `PREFILTER_POOL = 20`. At or below the pool the SAME array reference
  is returned, guaranteeing small-store byte-identical aux input. Above it, the
  top 20 are kept. If no term matches anything, the FULL list is returned
  (fail-open) instead of dropping recall silently.
- **Excerpt** is sliced from the already-read 8 KiB frontmatter head
  (`bodyExcerpt`: strip frontmatter, trim, ≤1024 chars) — the prefilter adds no
  file I/O.
- **Wiring**: `runMemoryRecall` computes `pool` after `excludeCandidates` and
  passes it to `selectMemories`; the filename→candidate map and the
  `memory/recall` frame still use the full eligible list, so nothing downstream
  changes shape. One `log.debug` line (`recall prefilter kept N/M`) is the
  tuning signal; the pool stays a constant.

## Alternatives considered

- **Truncate by recency (newest 20 files):** cheapest to code, but drops old
  files that still match the query, and makes recall depend on write time rather
  than relevance.
- **Embedding / rerank pass:** better semantic recall, but adds a model call,
  index storage, cold-start work and another network dependency inside the 2 s
  recall deadline; the selector already provides the semantic layer.
- **No prefilter, raise the selector's context budget:** unbounded cost growth
  and worse selector focus on large stores; this is the status quo the change
  fixes.
- **Silently dropping zero-score candidates:** would create invisible recall
  holes; rejected in favor of fail-open to the full list.

## Consequences

- Stores above 20 candidates pay a bounded selector prompt (≤20 lines); small
  stores are byte-identical to before.
- A semantically relevant file with no shared lexical term can miss the pool
  when the store is large — accepted, because the alternative was unchecked
  cost; the `kept=N/M` log is the signal for raising `PREFILTER_POOL`.
- Excerpts are capped at 1024 chars from the existing head read, so scoring
  never adds I/O, but very long bodies only contribute their opening prose.
- No new settings key or persisted field; rollback is deleting the
  `prefilterCandidates` call.

## Files

- `server/providers/native/memory-prefilter.ts` (new), `memory-prefilter.test.ts` (new)
- `server/providers/native/ports.ts`, `native-host-auto-memory.ts`,
  `native/native-session.ts`, `native/memory.test.ts`
- `server/providers/native/e2e-memory.test.ts`

## Verification

- `memory-prefilter.test.ts` (8) — pass-through reference at ≤20, zero-match
  fail-open, CJK bigram exact hit, latin case-insensitivity, filename weight
  over excerpt, determinism, idf ordering, tokenizer dedup/cap.
- `memory.test.ts` + `e2e-memory.test.ts` (40) — selector contract unchanged.
- `native-session.test.ts` + `e2e-memory.test.ts` (307) — full session chain;
  the new e2e seeds 25 generic files plus `needle.md`, asserts the selector saw
  ≤20 lines including `- needle.md`, and that the recalled supplement contains
  the needle body.
- `tsc -p tsconfig.node.json` clean; eslint clean on all touched files.
