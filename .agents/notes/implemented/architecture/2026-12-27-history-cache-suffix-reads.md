# Agent Note: History cache suffix reads and event-folded compact verdicts

Status: implemented

## Problem

The history page caches (`server/providers/native/session-log/cache.ts` and the
legacy CLI reader's `server/jsonl-cache.ts`) refreshed on append by calling
`readFile` on the whole transcript and slicing past the parsed offset. A large
session therefore paid full-file I/O and UTF-8 decode on every refresh just to
inspect a few appended lines.

The native reader (`server/providers/native/session-log/reader.ts`) paid a
second full read on every stat change: `loadCompactVerdict` re-read the entire
log and scanned backwards for the last legacy compaction to rebuild the
renderable floor/marker verdict, even though the line cache had already parsed
every `session/compact` event in that same pass.

## Decision

- `server/read-file-range.ts` provides a positioned read (`open` + `fstat` +
  `read`) returning the actual file stat. Append refreshes call it starting at
  the cached byte offset of the last complete line; the whole file is read only
  on a cold parse or a shrink/same-size rewrite. `jsonl-cache.ts` tracks
  `parsedBytes` (byte domain) instead of character offsets; complete lines end
  at `\n` so every suffix starts on a UTF-8 boundary.
- The native cache folds the compact verdict (`NativeCompactVerdict`: legacy
  floor + retain markers) from the neutral events it already parsed, extending
  the cached verdict on append (a new legacy compact replaces the floor and
  clears earlier retain markers). `NativeHistoryLoad` carries that verdict, so
  the reader's separate compact memo/file scan is gone.
- Reconcile's torn-tail probe reads the log's last line in a 64 KiB tail window
  (widening backwards until the final non-empty line is complete) instead of
  reading the whole file.

## Alternatives considered

**Keep whole-file `readFile` and slice the string.** Rejected: the I/O and
decode cost scales with the transcript, which is exactly the wrong dimension
for an append-only log; on Windows and network/virtualized filesystems the
cost is even less page-cache friendly.

**Keep the reader's separate compact scan but memoize it.** Rejected: the
memo key still changes on every append, so it still re-reads the whole log on
every refresh — and the events were already available in the cache parse.

**Move parsing to a worker thread now.** Deferred: the single-file esbuild
bundle (and tsx/vitest dev paths) would need a separately shipped worker entry,
and structured-clone costs offset raw `JSON.parse` savings unless the worker
owns the whole cache. The suffix read and duplicate-read removal are
independent wins and keep this change small.

## Consequences

- Append refreshes read only the appended suffix in both history caches; a warm
  hit remains a stat-only check.
- The compact verdict updates incrementally from already-parsed events, with no
  extra read on cold load or growth.
- `npx tsx scripts/bench-history-cache.ts` (`npm run bench:history`) measures
  cold/warm/incremental loads on a synthetic log; `jsonl-cache.test.ts` pins
  that an incremental refresh reads only the suffix bytes, and
  `cache.test.ts` pins incremental compact folding.
- The cache entry still holds the full renderable transcript in memory; tail
  parsing / worker offload remain future steps.
