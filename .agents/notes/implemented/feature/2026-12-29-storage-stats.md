# Agent Note: Read-only conversation storage statistics

Status: implemented

## Problem

Conversation storage under `~/.claude-react-web` grew to several GB with no
visibility into where the space went: authoritative native logs, the hook
transcript projection, transcript sidecars, file snapshots, task data and
attachments all live in separate folders, and the largest consumers (the
`snapshots/odb` tree) are tens of thousands of small files. Users could not
tell which categories or which sessions were responsible, and any future
cleanup work needed that measurement first.

## Decision

Ship a read-only statistics surface — nothing is deleted, compressed, or
rewritten, and no background timer is added. One scanner feeds three callers:

- **Scanner** (`server/storage-stats.ts`, types in `shared/storage-stats.ts`)
  walks the fixed conversation folder roster and emits a `StorageStatsSnapshot`
  with fixed-order category totals and per-session rows sorted by attributable
  bytes (top row cap `STORAGE_STATS_MAX_TOP = 200`, `sessionCount` and
  `sessionsTruncated` describe the full set).
- **Categories**: `sessionLog` (`native-sessions/<id>/session.v1.jsonl` and its
  compressed `session.v1.jsonl.zstd` form; in-flight `.migrating`/`.importing`/
  `.compressing` temp files are ignored), `hookTranscript` (other files in
  `native-sessions/<id>/`), `transcriptSidecar`
  (`transcripts/<id>.ndjson`), `snapshots` (`snapshots/{captures,meta,odb}/`),
  `taskResults`, `taskOutputs`, `sessionSidecars` (`result-frames`,
  `turn-anchors`, `prompt-uuids`, `client-operations`, `steered`, `fork-seeds`,
  `reset-journals`), and `attachments` (`claude-web-attachments` +
  `claude-web-uploads`). Attachments are shared content-addressed data and only
  count toward the totals; every other category attributes by the session id in
  its on-disk path. Non-conversation folders (`logs`, plugin data, memory, …)
  are out of scope.
- **Walk rules**: async `fs.promises` with bounded concurrency; `lstat` supplies
  kind and size and symlinks/junctions are never followed (a worktree junction
  can loop); missing directories count as empty; per-entry read failures become
  a capped warning list instead of aborting. Session titles/cwd come from the
  caller's metadata and are optional (orphaned snapshot directories still
  appear under their id).
- **REST** (`server/routes/storage-stats.ts`, mounted when `configDir` exists as
  `GET /api/storage-stats`): `top` 1–200 (default 20, invalid → 400),
  `refresh=1` bypasses the cache. A 5-minute in-process TTL cache plus a
  single-flight promise avoids rescanning on every settings open and collapses
  concurrent requests into one walk; `top` slices the cached rows. Scan errors
  surface as 500 and retry on the next request.
- **CLI**: `claude-react-web sessions stats [--top N] [--json]` always scans
  fresh, labels rows from `SessionStore`, and prints totals, the category table
  and the top sessions.
- **Settings UI**: a System-group `Storage` tab (`StoragePanel` +
  `useStorageStats`) shows the totals, category table and top sessions with a
  rescan button. The hook gives the request a 180 s timeout because a large
  snapshot tree takes seconds to scan; copy states that the statistics are
  read-only and that shared attachments cannot be attributed per session.

## Alternatives considered

**Scan synchronously on the settings open without a cache.** Rejected: the
snapshots tree alone exceeded 100k files; a fresh walk takes seconds and two
open tabs or repeated clicks would each duplicate the I/O. The cache keeps a
fresh result instant while `refresh=1` still offers an explicit rescan.

**Run the scan in a worker thread or persist a cached snapshot.** Rejected for
this read-only pass: the async walker already keeps the main thread responsive
enough for an on-demand settings tab, and persisting derived numbers would add
an invalidation contract the feature does not need. A background timer was
explicitly out of scope.

**Attribute attachments per session.** Rejected: attachment objects are
content-addressed and shared (several sessions can reference the same digest),
so any per-session split would invent ownership. They stay as a shared category
total.

**Make cleanup/retention part of the first change.** Rejected: deleting or
compacting conversation storage needs its own retention and crash-safety
decisions (DSH and opencode keep explicit deletion and short-lived temp-file
cleanup separate from history storage). Statistics give the evidence those
decisions need first.

## Consequences

- Conversation storage remains unbounded — this change adds visibility only.
- A scan on a large store is I/O-bound (several seconds; measured ~7 s for
  ~6.8 GB / 110k entries on the dev machine). The REST cache may be up to five
  minutes stale unless the user rescans; the CLI and `refresh=1` always see
  current sizes.
- The response carries at most 200 session rows; `sessionCount` and
  `sessionsTruncated` keep the truncation explicit.
- Category membership is a fixed code roster; any folder added to the
  conversation layout must be added to `STORAGE_CATEGORY_KEYS` and the scanner
  together or it silently stays uncounted.
