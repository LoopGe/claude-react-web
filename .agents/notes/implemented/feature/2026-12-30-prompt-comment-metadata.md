# Agent Note: Structured prompt comments — unified quote/annotation metadata

Status: implemented

## Problem

Select-to-quote shipped as pure text: the composer held a `[Quote #N]` chip whose
exact blockquote run lived in the client-side `PastedTextMap`, and sending
spliced `> …` straight into the message text. There was no place for a comment
on a quote, and the sent bubble could only re-discover quoted passages by
parsing the wire text. That cannot render a quote-and-comment as one unit, cannot
carry file/line or note annotations, and has no structured record to persist or
replay. The plan-review annotations (`2026-12-28-plan-review-annotations.md`) had
already established a structured model plus the anchored comment popover; quotes
needed the same first-class treatment.

## Decision

A user message may carry `metadata.comments` — a bounded list of `Quote | File |
Note` records (`PromptComment`), modelled on opencode's `PromptComment` — plus a
human display body. The model-facing text is unchanged (the expansion is still
`> …` + blank line + comment); the metadata is the structured, persisted, replayable
record the transcript renders from.

- **Model + validation (`shared/prompt-comments.ts`)**: `QuoteComment { type:
  'quote'; text; comment?; source? }` (plain quote text, no `> ` markers),
  `FileComment { path; selection?; comment; preview? }`, `NoteComment { origin;
  label; subject; comment; title?; subtitle?; href? }`, plus
  `PromptCommentMetadata { body?; comments }`. One normalizer
  `normalizePromptCommentMetadata` bounds untrusted input (≤20 comments per
  message, quote text ≤20 000 chars, comment ≤4 000, body ≤50 000; invalid
  entries dropped, oversize fields sliced). `coerceMessageMetadataMap` bound the
  per-session map (≤200 entries, newest kept). An explicit empty `body` is a
  valid value: a quote-only message has an empty display body, and after its
  last card is deleted the body-only entry survives so the bubble never falls
  back to parsing the raw expanded text.
- **Wire + send path** (composer side updated by
  [composer quote cards](2026-12-30-composer-quote-cards.md): quotes are pending
  cards above the editor, `composePromptModelText` puts the `> …` blocks before
  the prose, and `buildPromptMetadata(bodyExpanded, quotes)` builds the display
  body + one quote record per card): `POST /sessions/:id/messages` accepts optional
  `metadata` alongside `text` / `content`; `validateSendBody` normalizes it (the
  scheduled-send route shares the validator). `outgoing.prepare` preserves it
  through the mention rewrite; `createScheduledSendPlan` forwards it on fire.
  `SessionManager.send/sendContent` → `SessionTurnController` attach it to the
  host user message (`userMsg.metadata`, never model input). The composer
  builds it from the draft: `buildPromptMetadata(bodyExpanded, quotes)`
  (`src/utils/prompt-comments.ts`) yields the display body (paste placeholders
  expanded, quote cards excluded) and one `QuoteComment` per pending card in
  card order.
- **Persistence + replay (`SessionMeta.messageMetadata`)**: keyed by user
  message uuid, recorded at dispatch (`recordMessageMetadata` → `updateMeta`),
  projected into `SessionInfo.messageMetadata` (base field, broadcast on the
  existing `session-update` channel), re-coerced on disk load, and cleared only
  by the map cap. The client renders metadata from `session.messageMetadata[uuid]`
  (or the live frame's `msg.metadata`) via `MessageMetadataProvider` — no log
  format change, no new WS frame type, no server read-path change. Star
  topology: `metadata` is excluded from transcript-projection semantic
  comparison (`PROVENANCE_KEYS`) because the live frame carries it and the disk
  line does not.
- **Post-send edit/delete**: `PUT /sessions/:id/messages/:messageUuid/comments`
  replaces the entry's comment list (the display body is kept; a bodyless +
  commentless entry drops out; 404 when the message never carried metadata).
  The edit is metadata/display only — the model-visible log text is immutable,
  so the model does not see the edit on later turns.
- **Interaction**: selecting transcript text raises the shared
  `QuoteSelectionToolbar`; its action opens the shared
  `AnnotationCommentPopover` (extracted from `PlanAnnotationPopover`, same
  `AnchoredPopover` shell, `.annotation-popover` surface class) anchored to the
  selection. Save (Ctrl/Cmd+Enter) adds a pending quote card with the comment;
  Cancel/Esc/outside click discards. Empty comments are allowed (pure quote).
  Composer quote cards show the comment over the quote and reopen the same
  popover on click (quote text stays immutable); the card's `×` removes quote +
  comment. Quotes are not tokens in the draft text, so copy/cut is plain text
  slicing (see [composer quote cards](2026-12-30-composer-quote-cards.md)).
- **Sent rendering**: when a message has metadata, the bubble shows
  `metadata.body` as prose and `UserCommentCards` after it — one card per record
  (quote: muted clamp + comment; file/note: compact source row), clickable to
  reopen the popover for edit/Delete (writes the PUT route, optimistic local
  override until the broadcast lands). Messages without metadata keep the
  legacy text-parsed path unchanged.
- **Plan annotations**: still stored in `SessionMeta.planAnnotations`; the two
  surfaces only share the popover component, the popover CSS surface, and the
  annotation-highlight idioms.

## Alternatives considered

**Keep comments as plain text (no metadata).** Zero server changes, and the sent
bubble would show the comment as the next paragraph — but there is no
structured record to replay, no way to render quote + comment as one unit, no
post-send edit, and no extension point for file/line or note annotations. It
also could not satisfy the "render sent messages from metadata, not by parsing
text" requirement.

**Persist `metadata.comments` inside the native `user/message` log event.**
Closest to opencode's `metadata.comments` on the prompt record, but the neutral
event vocabulary is append-only and provider-neutral: adding fields touches the
v3 event map, legacy projection, log cache, transcript reconcile, and edits/
deletes would need a patch event with reverse-paging hazards. `SessionMeta` +
`SessionInfo` already provides persistence, broadcast, and replay for
`planAnnotations`; reusing it adds no new protocol surface.

**Allow editing without a display body (strip text at render).** Deriving the
display prose by removing the expanded quote/comment literals from the wire text
is fragile (user prose can repeat the quoted text) and breaks once a card is
deleted (the stale comment would resurface from the text). Carrying the display
body in the metadata makes rendering and deletion deterministic.

**Fold file/line comments and browser notes into capture UI now.** The model,
validation, persistence, and sent rendering accept `FileComment`/`NoteComment`
records, but the capture surfaces (file-preview line selection, plugin/browser
notes) are deliberately deferred.

## Consequences

- **Known limits**: editing/deleting a sent comment does not change the model's
  input (the log text is immutable). Fork/discard do not carry
  `messageMetadata` (same as `planAnnotations`; entries are pruned only by the
  per-session cap). In-session search counts card text after the body in display
  order, so a match's active ordinal can drift from the raw-text index when a
  quote chip sits mid-body and the query matches both body and quote/comment.
  File/Note cards have no capture entry point yet.
- **Bought**: quotes, comments, and future file/note annotations share one
  structured model; sent messages replay as comment cards from persisted
  metadata instead of reparsing text; composer draft persistence of the comment
  rides the pending quote card list (`DRAFT_QUOTES_KEY_PREFIX`); model text
  stays the same `> …` + comment layout, now emitted before the prose.
- **Interaction with plan annotations**: both now use one shared popover
  component; the `.plan-annotation-popover` surface was renamed to
  `.annotation-popover` and registered in the design-language roster and docs
  together with the new `.prompt-comment-card` paper surface.

## Testing

- `shared/prompt-comments.test.ts` — normalizer bounds, coercion, empty-body
  survival.
- `src/utils/pastedText.test.ts` — paste-only placeholder model.
  `src/utils/prompt-comments.test.ts` — model text composition, metadata
  building, legacy draft migration. `src/hooks/usePendingQuotes.test.tsx`,
  `src/components/ComposerQuoteCards.test.tsx`, `src/components/chat-drafts.test.ts`.
- `src/components/message-list/MessageView.comments.test.tsx` — body + cards
  rendering, file/note rows, legacy fallback, edit/delete PUT calls.
- Server: `server/send-body.test.ts`, `server/routes/sessions-messages.test.ts`,
  `server/outgoing-message.test.ts`, `server/session-meta.test.ts`,
  `server/session-info-projection.test.ts`, `src/app/app-helpers.test.ts`.
- `src/styles/design-language.test.ts`, `radius-roles.test.ts`,
  `scrollbar-coverage.test.ts`, `shared/i18n/dictionaries.test.ts`.
