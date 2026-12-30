# Agent Note: Zstandard-compressed native session logs

Status: implemented

## Problem

The authoritative native conversation log (`native-sessions/<id>/session.v1.jsonl`)
kept every neutral event verbatim as JSONL. That made the log line-readable, but
the session log directory reached >1 GB on the dev machine because repeated JSON
keys and model text are stored uncompressed. Compression had to preserve the
existing append/fsync commit boundary, torn-tail repair, single-writer lease,
header-only metadata reads, and every existing reader (history cache/reader,
resumable listing, import publisher, memory plugin) — rewriting the whole file
per turn would give those up.

## Decision

### Artifact, encoding, and Node floor

- New sessions write `native-sessions/<id>/session.v1.jsonl.zstd`; legacy
  plaintext `session.v1.jsonl` stays readable and appendable in its own encoding.
  A session with both artifacts present is `corrupt` (never silently pick one).
  Explicit legacy v1/v2 seeds also keep the plaintext encoding for the writer
  compat contract; production v3 logs always use zstd.
- Compression uses Node's built-in `node:zlib` zstd (no new dependency).
  `package.json` raises the Node floor to `>=22.15.0`; `build.mjs` targets
  `node22`, and the memory plugin bundle also targets `node22`. CI runs Node 22
  and Electron 45's Node 24.23 was verified to expose the zstd API.
- Format: a concatenation of independent RFC 8878 Zstandard frames, each with
  the checksum flag enabled. The first frame contains exactly the header line;
  each writer flush batch is compressed into one frame (oversized seeds/imports
  split on line boundaries into bounded frames). There is no compression-level
  knob and no cross-append streaming compressor.

### Codec and log semantics

`server/providers/native/session-log/zstd.ts` owns frame scanning/encoding/
decoding (Node's one-shot `zstdDecompress` stops after the first frame, so the
scanner walks the frame structure itself). A malformed complete frame or a
checksum/decompression/JSON/seq failure is `corrupt`; an incomplete final frame
is a torn tail (`totalBytes > completeBytes`), ignored by readers and truncated
at the frame boundary on resume. `NativeSessionLogSnapshot` carries `encoding`
and the actual path; `completeBytes`/`totalBytes` remain file-byte offsets.

`NativeSessionLog.writePending` writes pending lines as checksummed frames. On a
partial write failure it closes the handle, truncates back to the pre-write frame
boundary, syncs rollback, and re-buffers the plaintext lines so a later flush
writes a complete frame; a sync failure follows the legacy contract (bytes stay,
error surfaces). `appendDurable`'s pre-size rollback therefore lands on a frame
boundary. `migrateToV2`/`migrateToV3` rewrite in the source's encoding. Fresh
materialization encodes the header as its own frame.

### Readers, consumers, and compatibility

- `paths.ts` adds the compressed/legacy candidate paths plus
  `locateNativeSessionLogPath(Sync)` (missing → null, both → corrupt).
- `loadNativeSessionLog(Sync)` locates and decodes either encoding; `fork`,
  `repair`, session catalog, lifecycle resume, usage compaction and attachment
  reference indexing continue through these loaders unchanged.
- `cache.ts` keys entries by path/encoding/size/mtime and incrementally decodes
  only complete frames after its file-offset cursor, leaving a torn tail
  unconsumed; a path/encoding/size change does a full rebuild.
- `reader.ts` compact verdict and torn-tail scans use the decoded text/scan
  helper instead of raw `readFile`.
- `native-resumable-listing.ts` streams decoded lines frame by frame for zstd
  logs (legacy plaintext keeps the readline stream).
- `transcript-importers/publish.ts` publishes the v3 successor in compressed
  frames; `desktop/state.ts` recognizes either log filename.
- `storage-stats.ts` counts both log filenames as `sessionLog` and ignores
  `.migrating`/`.importing`/`.compressing` temp files.
- Memory plugin: `plugins/memory` decodes the header frame for touched-session
  discovery; because the dream subagent reads logs with the Read tool, compressed
  logs are decoded into temporary plaintext copies under the dream's own readable
  directory and removed after the dream settles. The bundled `dist/service.mjs`
  is rebuilt from source.

### Explicit migration

`claude-react-web sessions compress <id...> | --all [--json]` performs an
explicit, offline, lossless rewrite under the per-session exclusive lease: read
the plaintext log, verify it is complete, encode frames, verify the decoded text
equals the source, write/fsync a `.compressing` temp file, rename to the zstd
path, fsync the directory, then remove the legacy file. Failure keeps the source
and cleans the temp; both-formats and torn logs are refused; already-compressed
logs are skipped. There is no automatic background conversion.

## Alternatives considered

- **External native zstd dependency** — rejected: Node ≥22.15 already ships the
  codec, and another native artifact adds install and packaging risk without a
  new capability.
- **One whole compressed stream rewritten per append** — rejected: cost grows with
  log size and it gives up append/fsync rollback and torn-tail repair.
- **Keep `session.v1.jsonl` as the name and detect encoding by magic bytes** —
  rejected: an explicit `.zstd` suffix makes encoding unambiguous on disk, and
  the locate helper keeps mixed legacy/new sessions and ambiguous pairs honest.
- **Automatically convert legacy logs on resume / in the background** — rejected:
  a large rewrite on open surprises shared web/desktop hosts and interacts with
  writer takeover; the CLI conversion runs only under an explicit lease/command.
- **Compress the hook transcript artifact too** — rejected: hooks and their agent
  evaluators read `transcript.jsonl` as line-oriented JSONL.
- **Compress `transcripts/<id>.ndjson` in the same change** — deferred: the
  sidecar has its own batch commit, tombstone, v1-baseline and `recoverTail`
  byte semantics; it can reuse this frame codec as a follow-up with a separate
  design.

## Consequences

- New v3 session logs and imported successors are compressed frames; legacy
  plaintext logs remain fully supported until explicitly converted.
- Uncompressed `session.v1.jsonl` is no longer the only truth; readers that
  directly read the raw file must decode frames or use the session-log helpers.
  Hook transcripts remain raw, and older app versions cannot read `.zstd` logs.
- The Node engine floor is now 22.15; Node 20 installs are no longer supported.
- Compression is per durable flush batch, so frame/checksum overhead is bounded
  and header-only reads stay cheap; torn frames truncate cleanly on resume.
- The memory dream copies decoded compressed logs to temporary files, which adds
  transient disk usage for the dream window and is cleaned up afterward.
