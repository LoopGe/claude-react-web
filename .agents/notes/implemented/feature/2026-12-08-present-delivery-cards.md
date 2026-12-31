# Agent Note: Present tool and turn-tail delivery cards

Status: implemented

## Problem

The previous overview surface tried to infer Agent-referenced files from
`@` tokens in message text. That source is ambiguous (timestamps, handles,
log fragments and fenced/quoted examples all look like mentions), and the
iteration exposed two false fixes: a user-message existence gate and a
tool-input extractor that was not the requested `@` semantics. DSH's answer
is explicit: a model-facing `present` tool records final deliverables, and
the turn tail renders delivery cards from those recorded declarations. The
product needs a concrete "files this turn delivered" surface without prose
guessing.

## Decision

The native provider registers a `Present` tool and the transcript renders a
per-turn delivery card.

- `server/providers/native/tools/present.ts` exposes `Present` with the DSH
  tool description and parameter guidance: 1-2 most important files, at most
  4 recommended per call, 8 enforced; `path` must name an existing regular
  file; `description` is optional. It is `readOnlyHint` (it only declares
  paths) and uses prompt order 200.
- Execution validates with `lstat` first (rejects directories and final
  symlinks) and then `resolveNativeReadTarget` (cwd plus `extraRoots.read`
  containment, realpath escape check, regular-file check). Relative paths
  resolve against the session cwd. Successful results render one
  `Presented <absolute path>` line per file; file bytes are never read or
  copied. `shared/present.ts` owns the tool name, the 8-file ceiling, the
  `PresentedFile` shape, and the tolerant input reader shared by the client.
- `src/components/message-list/presented-files.ts` derives per-turn deliveries
  from the transcript: main-thread `Present` tool_use blocks whose merged
  `tool_result` is not an error. It pairs the result's absolute `Presented`
  paths with the input descriptions, dedupes by path (first position, last
  description), and keys the list by the closing result frame's uuid.
- `MessageList` computes that map once into `TurnDeliveriesProvider`;
  `MessageView` renders `TurnDeliveriesCard` immediately above the turn-tail
  action row. The card is absent when a turn presented nothing.
- The card follows DSH's delivery-card shape: a single file fills one row;
  multiple files use a 2-column grid; four cards show before a
  `Show N more` fold. Each card is a file-glyph tile plus basename and
  description/type; the whole card previews the file in the right Sidebar.
  The v1 card is preview-only; native open is deferred. There is no side-panel
  delivery summary.
- **The Present tool card is hidden from the transcript.** Present has no
  dedicated view, so the generic unknown-tool card rendered its raw JSON input
  permanently (a "default expanded" card duplicating the delivery card). The
  row model projects hidden tool_use blocks out of the message before
  visibility, splitting, tool-grouping and Work Run summaries
  (`src/components/message-list/hidden-tool-uses.ts`,
  `isTranscriptHiddenToolName` in `shared/present.ts`), so a Present-only
  message drops its row and a mixed message keeps its remaining blocks. A
  FAILED call is never hidden — it stays an ordinary tool-error row
  (fail-visible; the delivery card only exists for a successful call). The
  same projection feeds the split search route (`resolveSplitRoute`) and the
  server search index + cross-session catalog skip the successful Present
  `tool_result` segments (`extractMessageSearchSegments` takes the hidden
  tool_use ids; both callers track them), so no search hit points at a card
  that is not rendered.

The superseded side-panel Agent `@` card and its `mentionedPaths`/mention-stat
groundwork were removed.

## Alternatives considered

**Keep the Agent `@` mention card with an existence gate.** Rejected: prose
`@` runs are not provably file references, and the fix needed a stack of
heuristics (human frames, path shape, cwd-relative probeability, mention-stat
confirmation). The user's final semantic is explicit delivery, not prose.

**Scan Agent reply prose for `@` tokens.** Rejected for the same reason; this
was explicitly the wrong semantic in the iteration.

**Introduce a `<mention>` tag.** Rejected: a new inline protocol would need
streaming, escaping, transcript hiding, copy/export, search and renderer
plumbing, and model compliance would still be probabilistic. DSH uses a tool
call for structured delivery instead.

**Extract `file_path`/`notebook_path` from Read/Edit/Write tool calls.**
Rejected: that lists files the agent's tools touched, not files the agent
delivers; the user rejected this semantic.

**Add a durable `presented` event/projection now.** Deferred. The v1 card
derives from the transcript, so it is window-limited and replay-safe without
a new session event. A durable projection is the later DSH-parity upgrade if
deliveries must survive outside the loaded window.

**Put a delivery summary in the side panel.** Deferred. The turn-tail card is
the DSH-shaped surface and keeps each delivery tied to its turn; a session
summary would duplicate it without adding turn context.

**Native open/reveal in v1.** Deferred by request. The card opens the Sidebar
preview only; DSH's shared native opening control can be added later.

**Collapse the generic raw-JSON card by default instead of hiding Present.**
Rejected: it would still leave a noise row in tool groups and Work Runs, and
would not match the delivery-card model. Hiding only the Present call (with
the failed call kept visible) keeps the transcript free of the duplicate card.

## Consequences

The card is fact-based and synchronous: it never flashes a placeholder and
never needs a stat probe or mention grammar. It shows only successful
main-thread `Present` calls; failed calls remain ordinary tool-error rows
(their Present card stays visible too), and subagent-internal calls are not
surfaced (the parent must present). A successful Present call has no tool
card anywhere in the transcript, and its `Presented <path>` result text is not
searchable (the delivery card text is not indexed either). The
data is limited to the loaded transcript window. A file deleted after a
successful declaration keeps its card; previewing it surfaces the read-failed
frame. Declared paths are absolute at call time, so a later cwd switch does
not redirect the preview. No file content is copied, exported, or attached.

## Testing

`server/providers/native/tools/present.test.ts` pins the schema/guidance,
absolute-path result, extra-root acceptance, and directory/missing/empty/
over-limit rejection. `src/components/message-list/presented-files.test.ts`
pins successful-only grouping, absolute path pairing, dedupe/last-description,
subagent exclusion, turn reset and result-text fallback.
`src/components/message-list/TurnDeliveriesCard.test.tsx` pins single-card and
2-column layouts, the four-card fold, preview click and the empty case.
`src/components/message-list/hidden-tool-uses.test.ts` pins the projection and
its row-model effect (Present-only row dropped, mixed message trimmed, group
summary without Present, failed Present kept, split-run identity for the search
route). `MessageList.test.tsx` ("Present tool card is hidden from the
transcript") pins the rendered outcome — no unknown-tool card, delivery card
intact, failed card kept. `SessionSearchPreview.test.tsx` pins the result-hit
ordinal conversion in the projected member space when a parallel Present call
is hidden. `shared/search/extract.test.ts`, `server/session-search-index.test.ts`
and `server/session-catalog.test.ts` pin the search exclusion (successful
result skipped, failed result searchable).

## Related

DSH references: `packages/deliverables/tool-present` (tool description,
parameters, lstat/stat validation, `deliverables/presented`) and
`packages/client/ui-deliverables` (turn-tail delivery cards, fold after four,
sidebar preview, native opening deferred here). Repo: `LastTurnCard` remains
the recorded changed-files surface; `MentionCardRow` remains the per-message
user-`@` surface.
