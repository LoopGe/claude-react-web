# Mention File Cards — Design

Date: 2026-11-30
Status: implemented
Decision record: [.agents/notes/implemented/feature/2026-11-30-mention-file-cards.md](../../../.agents/notes/implemented/feature/2026-11-30-mention-file-cards.md)

## Intent

Sent user messages render `@path` mentions as inline chips woven into the prose
(`UserMentionChip` inside `UserProseRun`). The user wants the compact file-card
look of the Write card (`97b951b6`) applied to the files a message references —
including the live signal the Write card deliberately skipped: whether the
referenced path still exists on disk.

A mention is different from a Write record: its value is the CURRENT state of
the reference ("the file I pointed the model at — is it still there?"), so a
disk probe is worth its cost here even though the Write card stays
static-facts-only.

## Decided by the user

- **Double display**: the prose chips stay exactly as they are (sentence flow,
  search ordinals, composer behavior untouched); a NEW card row below the
  message body lists the referenced files as compact two-line cards.
- **Dynamic existence detection**: card state reflects live disk state —
  dir-path subtitle for present files, folder badge + parent-dir subtitle for
  present directories, `Not found` when the path is missing. Chosen
  explicitly over the static-subtitle default; the probe endpoint and cache
  are accepted costs.
- **Unified `Not found`**: `stat` cannot distinguish "deleted since the
  message" from "never a file" (prose `@bob` is a mention too), and the user
  accepted one honest label for both instead of transcript-history inference.
- **Approach A** (session-level batched probe + `git-snapshot` invalidation)
  over per-message probes (remount storms) and over git-status-only inference
  (blind to non-repo sessions and ignored files).

## Non-goals

- Replacing or restyling the inline prose chips.
- Distinguishing deleted vs never-existed.
- Deduplicating across messages (each message's card row is independent).
- Content previews from the cards beyond the existing click-to-open path.
- Invalidating on non-filesystem signals (manual external edits show stale
  until the next mutating tool run or a reload — accepted).

## Architecture

### Server: `POST /api/sessions/:id/mention-stat`

Body `{ paths: string[] }`, response `{ stats: Array<{ path: string, exists:
boolean, isDir: boolean }> }` (`path` echoes the input verbatim, order
preserved; every input path appears exactly once in the response).

- Resolution: every path is resolved against the session's `meta.cwd` — the
  same server-side resolver shape as `GET /sessions/:id/file-search`
  (`sm.get(id)`, 404 for unknown sessions, **no live Query required**, so
  dormant and hibernated sessions answer).
- Validation: absolute paths, `..` segments and empty strings are rejected
  with 400 (the mention grammar forbids them client-side; this is the
  server-side re-check, defense in depth). `paths.length > 200` → 400.
  `paths: []` → `{ stats: [] }`.
- Probe: `fs.promises.stat` (follows symlinks — a dangling symlink reads as
  missing, which is the honest answer for "clicking this will fail to
  read"). `ENOENT`/`ENOTDIR` → `exists: false`; any other stat error also
  reports `exists: false` with a `log.debug` line (a local single-user
  server's EACCES is an operator condition, not a UI state).
- Placement: `server/routes/sessions.ts` next to the `read-file` /
  `file-search` pair; no new router.

### Client: `useMentionStat(sessionId)` (`src/hooks/useMentionStat.ts`)

One instance per Chat panel (MessageList level), exposed through a small
context consumed by card rows; mirrors the existing per-session context
pattern (`result-consumed-context.tsx`).

- State: `Map<rawPath, 'unknown' | { exists, isDir }>`. `'unknown'` is the
  pre-probe state.
- Batching: render-phase requests collect into a queue; a 50 ms debounce
  flushes all unknown paths of that session as one or more POSTs chunked to
  the server's 200-path cap (a wave over 200 dispatches several independent
  requests; a rejected chunk parks or re-queues only its own paths, never the
  whole wave). In-flight paths are marked so a second request cannot duplicate
  them.
- Invalidation: the session's WS channel is subscribed to `git-snapshot`
  frames (the same sink shape `useGitStatus` uses). A frame clears the map
  and re-probes the paths currently referenced: rows re-register on the next
  render (the context identity churns), and a batch still in flight when the
  frame lands is fence-dropped AND re-queued by the hook itself at settle
  time — the rows' own re-register would dedupe against that batch's still
  live inFlight membership, so without the re-queue the re-probe would wait
  for the next external event. A session switch also bumps the generation but
  drops for good: the old transcript's paths must not auto-probe against the
  new cwd. `git-snapshot` fires after Bash/Edit/Write/NotebookEdit tool
  results — exactly the filesystem-mutating moment — so there is no polling
  and no TTL guesswork.
- Failure: a POST error at the current generation returns its paths to
  `'unknown'` (subtitle keeps showing the directory fallback — the graceful
  pre-state) but they are NOT re-requested by mere re-render: a failed
  batch's paths are parked until the next invalidation or a fresh mount, so a
  downed endpoint cannot become a request loop. A failure whose generation
  already advanced is stale and re-queues instead of parking. The map is the
  only cache, bounded naturally by the transcript's distinct mention count.

### Component: `MentionCardRow` (`src/components/message-list/MentionCardRow.tsx`)

Rendered in `MessageView`'s user branch next to the attachments row
(`UserFileAttachments` site), from the message's mention segments
(`UserContentSegment` type `mention` already carries `path` + `dir`).

- Input: the message's segments. Mentions are deduped by `path` (first
  occurrence's `dir` marker wins). Zero mentions → renders nothing.
- Layout: `.msg-mention-row` (flex wrap, same arrangement semantics as the
  existing `.msg-file-row`); each card is fit-content, `max-width` ~320 px
  like `.msg-file-chip` — NOT the full-width Write card.
- States:

  | probe state | glyph | subtitle |
  |---|---|---|
  | exists, file | `FileGlyph` letter, normal family tint | `shortenDir(dir)` middle-ellipsis |
  | exists, dir | `IconFolder`, doc tint | parent dir via `shortenDir` |
  | missing | letter badge, fully muted | `Not found` |
  | unknown (in flight) | normal tint | dir fallback, replaced when the answer lands |

- Interaction: whole card click calls `openMentionResource` (identical to
  the chip — a missing path surfaces the existing read-failed frame;
  `Not found` cards stay clickable on purpose). No resource-link context →
  inert `div` (the `UserMentionChip` degradation rule). `title` = original
  full path.
- Isolation contracts (comments state these at the site):
  - The card row is transcript chrome: `data-text-interaction-exclude`
    (select-to-quote projection must not swallow card text).
  - Card text is NOT in the search text space: `countMatches`/ordinals keep
    counting the serialized mention inside the prose; the card row renders
    redundant visible strings. This is display duplication, not a new
    searchable surface — unlike the Write diff-body removal, no indexer
    change is required because nothing here was ever indexed.

### CSS (`src/styles/chat.css`)

`.msg-mention-row`, `.mention-card`, `.mention-card-missing`, `.mention-card`
folder glyph sizing. Reuses `.file-glyph` family tint classes and the
`fileGlyphOf` mapping unchanged; the only new declarations are neutral
muted/transparent `color-mix` compositions over existing tokens (defined in
both `:root` and `[data-theme="light"]` blocks — same rule as the Write
card). Radius roles: `.mention-card` = card tier `md` (new row in
`radius-roles.test.ts`'s table), glyph = existing tile row `sm`.

## Testing

- Server route: resolution against `meta.cwd`; 400 on absolute/`..`/empty/
  >200; 404 unknown session; exists/isDir/ENOENT matrix; **dormant session
  answers** (no live Query).
- `useMentionStat`: two messages one shared path → one request; debounce
  coalescing across rows; in-flight dedupe; `git-snapshot` frame → clear +
  re-probe referenced paths; POST failure → stays unknown.
- `MentionCardRow`: four-state subtitle table; dedupe by path (dir marker
  from first occurrence); click dispatches `openMentionResource` including
  the missing state; inert without link context; exclude-mark present.
- MessageView wiring: mentions produce a row; zero mentions produce none;
  quote segments stay opaque (an `@token` inside a blockquote yields no
  card — regression pin of the parser-opacity contract).
- E2E (`tests/browser/file-reference.spec.ts`, one new case): create file →
  send message mentioning it → card shows dir subtitle → a Bash `rm` turn →
  `git-snapshot` arrives → subtitle flips to `Not found` without reload.
  This is the end-to-end proof of the invalidation chain.

## Risks / known costs

- A transcript scroll reveals new mentions → small batched probe requests
  (50 ms coalesced, ≤200 paths each). Bounded and local; accepted.
- Manual external deletion (no tool event) leaves `Not found`/dir subtitles
  stale until the next filesystem-mutating turn or a reload. Accepted and
  stated.
- `@bob`-style prose mentions render as `Not found` cards. The grammar makes
  every `@token` a path reference and the model receives it as one; the card
  row is consistent with that contract rather than pretending to classify
  intent. Accepted via the unified-`Not found` decision.
- Symlink-to-missing reads as missing; symlink-to-directory counts as `dir`.
  Both are the honest "what clicking will do" answers.
- Fold-placement asymmetry: the card row renders OUTSIDE the `FoldableBody`
  while the attachment chips fold with the message body — deliberate, so the
  live-validity row (a `Not found` reference especially) stays reachable when
  a long message collapses.
