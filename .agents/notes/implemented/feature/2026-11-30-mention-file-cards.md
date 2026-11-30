# Agent Note: Mention cards under sent messages probe live disk state

Status: implemented

## Problem

A sent user message renders its `@path` mentions as inline chips woven into the
prose (`UserMentionChip` inside `UserProseRun`). The user wanted the compact
two-line file-card look the Write tool card got
([Write renders a compact file card](../simplification/2026-11-29-write-compact-file-card.md))
applied to the files a message references — and, deliberately, the one signal
that card skipped: whether the referenced path still exists on disk. The
mention grammar makes every `@non-space` token a path reference the model
receives as one, so prose like `@bob` reaches this surface too, and a card row
must be honest about that rather than pretend to classify intent.

## Decision

Display duplication on purpose: the inline prose chips stay exactly as they are
(sentence flow, search ordinals, composer behavior untouched); a new
`MentionCardRow` renders BELOW the message body in `MessageView`'s user branch,
next to the attachments row, one compact card per mention (deduped by path,
first occurrence's `dir` marker wins; zero mentions renders nothing). The row
is transcript chrome: `data-text-interaction-exclude` so the select-to-quote
projection never swallows card text, and its strings are NOT in the
`countMatches` search space (the serialized mention inside the prose stays the
searchable surface — display duplication, no indexer change, nothing here was
ever indexed). Quote-internal `@tokens` never produce cards: they live inside
an opaque quote segment, not a mention one; the bash-mode branch returns before
the list is built. Both exclusions are pinned by wiring tests.

`POST /api/sessions/:id/mention-stat` (`server/routes/sessions.ts`, next to the
read-file / file-search pair) is the probe: `{ paths: string[] }` →
`{ stats: Array<{ path, exists, isDir }> }`, each input path echoed verbatim,
order preserved. Resolution is against `meta.cwd` through `sm.get` — pure fs,
no live Query, so dormant and hibernated sessions answer. Absolute paths, `..`
segments, empty strings and >200 paths are 400s (the client grammar forbids
them; this is the server-side re-check, defense in depth). `fs.promises.stat`
follows symlinks; `ENOENT`/`ENOTDIR` and every other stat error report
`exists: false` (a local single-user server's EACCES is an operator condition,
debug-logged, never a UI state).

State lives in ONE session-level cache, `useMentionStatValue`
(`src/hooks/useMentionStat.ts`), instantiated at MessageList (one per Chat
panel, exposed through `MentionStatCtx`; rows outside a provider render the
unknown fallback and never fetch). Paths requested inside a 50 ms window go out
as ONE POST; known / in-flight / parked paths never re-enter the queue. A
failed batch parks its paths until the next invalidation or a fresh mount, so a
downed endpoint cannot become a request loop. Invalidation rides the session's
`git-snapshot` frames — the broadcast that follows every Bash/Edit/Write/
NotebookEdit tool result, i.e. exactly the filesystem-mutating moment, so there
is no polling and no TTL guesswork — through `hub.addSessionListener` WITHOUT a
`hub.subscribe` of its own (the panel host's `useChatStream` / session
synchronizer already owns the channel ref-count, which `ChatPanel.side-chat.test`
pins). The listener is deliberately mounted in the LAYOUT phase: React flushes
passive effects child-first, so a passive-phase reset ran AFTER the same
commit's `MentionCardRow` effects had enqueued their paths, silently swallowing
the first probe batch of every mount and every session switch — the bug the
MessageList-level integration test exists to pin.

Two fences make the invalidation sound. **Generation fence:** every snapshot
bumps a counter and each batch stamps it at dispatch; a batch that settles after
the generation advanced (success OR failure) is stale by construction and is
DROPPED, never merged — clearing `inFlight` alone would let a late `.then`
resurrect pre-mutation rows into the post-clear map (and clobber a fresher
re-probe that landed first). **Session-switch reset:** MessageList is memo'd
per panel and does NOT remount when the panel swaps sessions (panel-cache keys
are bare paths, so cross-cwd same-name paths would carry stale state), so a
`sessionId` change clears stats / in-flight / parked / queue / pending timer
and bumps the generation, gated on an ACTUAL id change (a hub identity blip
must not fence fresh results). The hub is read through `useOptionalWsHub`:
provider-less harnesses get null → fetch-only cache.

The card itself
(`src/components/message-list/MentionCardRow.tsx`) reuses the Write-card family
verbatim — `.file-card-name` / `.file-card-sub` / `.file-glyph` classes and
`fileGlyphOf`, no second glyph system — with four states: existing file →
letter glyph + `shortenDir` subtitle; existing dir → `IconFolder` + parent-dir
subtitle; missing → fully muted + `Not found`; unknown (in flight / parked /
outside provider) → normal tint + dir fallback, replaced when the answer
lands. `'.'` is the cwd-root subtitle fallback (a path with no dir segment
still needs a non-empty second line). Whole-card click dispatches
`openMentionResource` — identical to the chip — and `Not found` cards stay
clickable ON PURPOSE: the preview's read-failed frame IS the answer to a dead
reference. No resource-link context → inert div (the chip's degradation rule).
CSS is `.msg-mention-row` + `.mention-card` in `chat.css`: fit-content,
max-width 320 px like `.msg-file-chip` — deliberately NOT the full-width Write
card — flex-wrap side by side; radius role card `md` (new row in
`radius-roles.test.ts`); the missing state mutes name/glyph/border.

### Why probe here when the Write card stays static

The two cards answer different questions, and the opposite subtitle policies
follow from that, not from inconsistency. A **mention is a reference**: its
value is its CURRENT validity — "the file I pointed the model at, can it be
opened now?" — which is a disk fact, stale the moment the disk moves, so the
probe plus the git-snapshot invalidation are what make the card worth its
cost. A **Write card is a record**: its value is a past fact — "this tool call
wrote these bytes" — which no disk state can amend; re-probing it would
rewrite history and answer a question nobody asked. The Write note rejected
the dynamic subtitle for exactly that reason
([alternatives](../simplification/2026-11-29-write-compact-file-card.md));
this feature adopts it because the question here is about the present. Same
glyph system, same card face, deliberately opposite subtitle policy.

## Alternatives considered

- **Per-message (per-card) probes.** Each card fetching its own stat on mount
  is the naive shape, but the transcript virtualizes: Virtuoso remounts rows
  on every scroll, so the probe storm scales with scroll traffic, not with
  distinct paths, and two messages mentioning the same file fetch it twice.
  Lost to the session-level cache: one coalesced batch per 50 ms window,
  dedupe across the whole transcript, survives row unmount/remount because it
  hangs at MessageList level.
- **Git-status-only inference** (ask `git status` and infer existence). Free on
  the repo-group channel, but blind in exactly the sessions that have mentions:
  a non-repo cwd answers nothing, `.gitignore`d paths never appear, and git
  says nothing about whether a tracked path currently exists. Lost to a
  direct `fs.stat` probe that answers everywhere.
- **Restyle the inline chips into cards (chip-only).** One visual, no
  duplication. Rejected by the user in the design dialogue: the chips carry
  the sentence flow, the search-ordinal surface, and the composer's settled-
  chip machinery; replacing them would move all three contracts for a look.
  Double display was chosen explicitly — chips stay load-bearing, cards are
  pure display chrome with their own opacity pins.
- **Distinguish deleted-since-the-message from never-existed** (e.g. via
  transcript history: was this path ever written here?). `stat` cannot tell
  them apart, and the inference needs a per-path scan of tool history plus a
  rule for paths written before this session. The user chose one honest
  `Not found` label for both; the cost is recorded in Consequences.
- **Static subtitles** (the Write-card policy applied uniformly). The
  consistent-looking default; rejected by the user on intent grounds — a
  reference card that lies about a dead path is the failure this feature
  exists to prevent. See the why-probe subsection above.

## Consequences

Given up / accepted knowingly — the staleness windows are honest, not hidden:

- **Sibling-session blind spot.** A `git-snapshot` frame is stamped with the
  TRIGGERING session's id and the client hub routes session listeners by
  `frame.sessionId`, so session Y mutating the same repo does NOT invalidate
  session X's cards — even though the server fans the frame out group-wide.
  This is the same shape the GitPanel chip has; mention cards inherit it
  rather than inventing a group-keyed client feed. Cards self-heal on X's own
  next snapshot or a panel remount.
- **Manual external deletions** (no tool event anywhere) leave subtitles
  stale until the next filesystem-mutating turn or a reload. No polling, no
  TTL — the invalidation feed is deliberately the only trigger.
- **`@bob` renders a `Not found` card.** The grammar makes every `@token` a
  path reference and the model receives it as one; the row is consistent with
  that contract instead of pretending to classify intent.
- **Scroll reveals cost requests:** each batch of newly-visible unknown paths
  is one coalesced ≤200-path POST. Bounded and local.
- **Symlink semantics:** dangling symlink → missing, symlink-to-directory →
  dir. Both are the honest "what clicking will do" answers.
- **E2E fixture deviation:** there is no real shell in the fake handle, so the
  second turn performs the mutation itself — `rmSync` at frame-emit time
  (strictly earlier than the debounced broadcast + fetch round-trip, which the
  re-probe then observes). That is the fixture's honest fake-shell simulation
  of `Bash rm docs/kept.md`, approved in review as the deviation that keeps
  the real invalidation chain under test.

Bought:

- Sent messages show, at a glance, whether each referenced path still exists,
  what it is (file/dir), and where it lives — with dir subtitles settling
  within 50 ms of reveal and flipping live on the next mutation.
- One request path, one cache, one invalidation trigger for the whole feature;
  the Write card's visual family extended for free (classes reused verbatim,
  one new radius-role row).
- The generation fence makes the invalidation correct under races (late batch,
  stale failure, session switch), and each race is pinned by a named test
  rather than trusted.

## Testing

- `server/routes/sessions-mention-stat.test.ts` — resolution against
  `meta.cwd`, the 400 matrix (absolute / `..` / empty / >200 / non-string /
  non-array), 404 unknown session, the exists/isDir/ENOENT matrix, and the
  dormant-session-answers-with-no-live-Query guarantee.
- `src/hooks/useMentionStat.test.ts` — 50 ms coalescing into one POST, known /
  in-flight dedupe, failed-batch parking, snapshot cache-clear, the
  generation fence on both settle paths (stale success dropped and re-probed
  fresh; stale failure does NOT park past the invalidation), full
  session-switch reset (state dropped, in-flight s1 batch fenced, same paths
  re-probe under s2), stable `request` identity.
- `src/components/message-list/MentionCardRow.integration.test.tsx` —
  MessageList-level real-commit tests; the fresh-mount case caught the
  passive-phase swallow bug (exactly one fetch, not zero), the switch case
  proves the layout-phase reset end-to-end, and the third pins that the
  mount-order fix must not drop the git-snapshot feed.
- `src/components/message-list/MentionCardRow.test.tsx` — the four-state
  subtitle/glyph matrix, path dedupe with first-occurrence dir marker,
  request-once-per-path-key, click dispatch for present AND missing, inert
  without link context, the exclude mark, the full-path `title`.
- `src/components/message-list/MessageView.mention.test.tsx` — wiring: row
  under the prose, no row without mentions, bash-mode messages render none,
  quote-internal `@tokens` stay opaque (the parser-opacity regression pin),
  plus the untouched chip/search-ordinal suite. `radius-roles.test.ts`
  carries the `.mention-card` row.
- E2E: `tests/browser/file-reference.spec.ts` "mention card row shows dir,
  flips to Not found after a Bash rm turn" — the full live chain (real pick →
  send → probe settles to `docs` → Bash tool_use/tool_result pair → pump
  `scheduleGitBroadcast` → `git-snapshot` frame → generation bump → re-probe →
  `Not found`) with no reload, plus double-display survival of the inline
  chip and a zero-page-error guard.

## Related

- Design spec: [mention-file-cards-design](../../../../docs/superpowers/specs/2026-11-30-mention-file-cards-design.md)
- Implementation plan: [2026-11-30-mention-file-cards](../../../../docs/superpowers/plans/2026-11-30-mention-file-cards.md)
- The visual + glyph parent: [Write renders a compact file card](../simplification/2026-11-29-write-compact-file-card.md)
- The opacity contracts this row must not break: [select-to-quote](2026-11-24-select-to-quote.md)
