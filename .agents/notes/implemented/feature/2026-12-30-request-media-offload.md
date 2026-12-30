# Agent Note: Request media budget offload — oldest-first placeholders instead of refusal

Status: implemented

## Problem

The native provider sends images and PDF `document` blocks inline as base64 in
every model request. The API caps the base64 payload of one request at
28,000,000 characters shared by all media, so `PdfBudgetLedger` enforced this
ceiling at ingest: once a history partition (main plus each sidechain) held
28M base64 characters, `ingestImageBytes` refused any new image or PDF with
`the request media budget of 28,000,000 base64 characters is exhausted`.

A long screenshot-driven session hits that ceiling quickly: after the last
compact, 60 images from a `cua_screenshot` / `cua_watch` loop (57 screenshots
at 1400×840 plus three watch frames, 27.98M of the 28M characters) made every
following screenshot fail with the budget error until `/compact` or a new
session — the model could not take any more screenshots at all. DSH solves
the same problem differently: at request time it computes the media total and,
when over budget, permanently replaces the oldest image occurrences with text
placeholders (its `compaction-image-offload` executor and `image/offload`
events), so new images keep flowing.

## Decision

Move the budget from ingest to the request funnel and turn the over-budget
outcome from "refuse the new image" into "offload the oldest media".

- **Pure planner** — `native/media-offload.ts` (neutral, host-free):
  `mediaBlockBase64Chars(block)` prices one block (store-backed image ref
  `4*ceil(bytes/3)`, legacy inline base64 image `source.data.length`, PDF
  `document` file block `4*ceil(size/3)`, everything else 0);
  `planMediaOffload(messages, maxBase64Chars)` scans the neutral
  `RequestMessage[]` in order (messages without a durable string id are
  skipped) and selects the OLDEST media occurrences until the remaining total
  fits the budget; `offloadedIndexesByMessage(events)`,
  `offloadReplacementFor(block)` and `withOffloadedBlocks(message, indexes)`
  apply a selection to messages. `nativeFileHandleText` moved here from
  `attachment-projection.ts` (which re-exports it) so the planner and the
  projection share the exact handle text.
- **Placeholder text**: an offloaded image block becomes a one-line text block
  naming its type, dimensions, size, short `sha256` and telling the model to
  take a fresh screenshot or re-read the file if it needs the image again; an
  offloaded PDF `document` block becomes its existing handle text
  (`nativeFileHandleText`), which already explains how to `AttachmentRead` it.
- **Durable selection** — new v3-only neutral event `session/media-offload`
  (`{ occurrences: [{ messageId, blockIndex }], timestamp }`). Coordinates are
  the durable neutral message id and the block index in that message's neutral
  `content` array. `format.ts` parses/validates it and marks it v3-only
  (`eventRequiresV3` true, legacy projection throws); the host adapter
  projects it to `null` (never a transcript row); fork copies it (it is not a
  fork anchor). `replay.ts` `activeEpochEntries` collects selections after the
  compact floor and applies `withOffloadedBlocks` to the referenced user/tool
  messages, so `historyFromEvents`, context usage and compaction input all see
  the exact blocks the model saw while the log messages and browser transcript
  keep the original image blocks.
- **Request funnel** — `NativeSession.streamFor` calls
  `reconcileMediaBudget(req)` before `protocol.prepare` and before the
  suggestion snapshot (it covers main, subagent, background and hook rounds):
  - main durable history (`req.messages === this.history`): when over budget,
    append the `session/media-offload` event (mapping live message ids to their
    durable log ids through `durableMessageIds`), flush, rebuild the budget
    ledger from the log, splice `this.history` from replay (same in-place
    splice as `compactInPlace`), bump `historyRevision` and defensively
    re-check the plan is empty;
  - ephemeral histories (nested subagent/background/hook in-memory histories,
    plus a `req.appendMessages` tail): replace the messages in the array in
    place via `withOffloadedBlocks`, never logging an event (their histories
    are rebuilt per run, not from the log);
  - a within-budget request is a no-op (no log write, no splice), and
    offloaded blocks never reach `attachment-projection`, so no bytes are read
    and no prepared slot is consumed for them.
  An internal `mediaBudgetChars` option (provider constructor / session options,
  default `PDF_MAX_BASE64_CHARS`) exists only as a test seam.
- **Ledger slimmed** — `PdfBudgetLedger` is now a per-partition active digest
  index: `reserveImageBudget` / `reservePdfBudget` only return `ok` or
  `duplicate` (no `exhausted`); `rebuildFromEvents` skips occurrences listed in
  a `session/media-offload` event (matched by `messageUuid` plus the additive
  `contentIndex` on neutral occurrences), so an offloaded digest leaves the
  active set and re-reading the same bytes is a fresh occurrence. `ingestImageBytes`,
  `pdfOutcomeFromBytes` and the MCP result projector never fail on the budget;
  per-result caps (8 images, 20 MiB decoded, 5 MiB per image), image caps and
  digest dedupe remain. Prepared stores keep the reservation lifecycle
  (confirm at persistence; release unpersisted holds on release/clearHistory/
  retained drop; MCP results release earlier holds when a later image fails).
  `assignPdfModelForms` always assigns `pdf-document` to eligible PDFs (no
  budget-driven handle fallback).
- **Context detail** — `session-context-usage.ts` renders offloaded blocks as
  their placeholder text in the Context tab preview instead of exposing the
  original image bytes.

## Alternatives considered

- **Pure projection-time recompute (no durable event).** A deterministic
  planner could be re-run on every request without logging the selection (the
  budget is a fixed constant, so replay would derive the same plan). That
  leaves the ledger's digest dedupe out of sync — after an offload the old
  digest would still read as `duplicate`, blocking exactly the re-read the
  placeholder tells the model to do — and context usage/compaction would each
  need to re-derive the plan. The durable event keeps replay, dedupe, context
  usage, compaction and both wire protocols on one source of truth (DSH logs
  its `image/offload` for the same reason).
- **Offload at ingest time.** Deciding inside `ingestImageBytes` would need
  history coordinates for older occurrences in the tool layer, which has no
  access to the session log, and subagent histories are not event-sourced. The
  request funnel already holds the exact `RequestMessage[]` that will be sent.
- **Files-API remote offload or server-side image downscaling (DSH's other
  tools).** Native wire adapters have no provider Files API, and image
  normalization (resizing instead of refusing over-cap images) is a separate
  product decision. Placeholder offload solves the budget without a decoder.
- **Keep refusal and raise the constant.** 28,000,000 base64 characters mirrors
  the API's request payload cap; raising it only moves the cliff and can break
  the API request limit.
- **Offload only images.** PDF `document` blocks draw from the same base64
  payload, so an old PDF document must be offloadable too; it degrades to its
  already-supported handle text.

## Consequences

- New screenshots, `cua_watch` frames, reads and MCP images never fail on the
  media total; every request stays within 28M base64 characters by construction.
- Offloaded blocks stay placeholders for the active epoch (the prefix change
  breaks prompt cache from the oldest offloaded message; compact clears them
  with the floor). The model sees what was omitted and how to re-acquire it;
  re-reading the same bytes is allowed again because the digest left the active
  index.
- Browser transcript and log messages are unchanged; `session/media-offload` is
  log-only (not rendered, not searchable, not importable). Older builds cannot
  read a v3 log containing the new event (v3-only, like `session/title`).
- Ephemeral (subagent/background/hook) histories offload in memory without a
  log event; their digest index is not offload-aware, so a re-read of an
  offloaded sidechain image may still answer `duplicate` (documented edge).
- Live history ids can differ from durable log ids; the session maps them
  (`durableMessageIds`) before logging occurrences.

## Related

- [Native media reads — images and working-directory PDFs](2026-11-28-native-media-reads.md)
- [Computer Use model-visible screen watch (`cua_watch`)](2026-12-28-computer-use-model-visible-watch.md)
