# Agent Note: Composer quote cards — quotes leave the draft text (opencode composer model)

Status: implemented

## Problem

The placeholder model ([select-to-quote](2026-11-24-select-to-quote.md)) kept
each quote as a `[Quote #N]` inline chip inside the draft string, with the run
and comment in the `PastedTextMap` side map. That coupled quotes to the text
editing machinery (atomic chip stops, copy/cut substitution, placeholder
splicing, draft migration), and the comment lived on a side-map entry instead
of on the quote itself. The transcript already rendered sent quotes as cards
([prompt comment metadata](2026-12-30-prompt-comment-metadata.md)); opencode's
composer puts the same unit above the editor — comment as the primary line,
quote as the secondary line — and leaves the text box pure prose.

## Decision

Pending quotes are cards above the editor, not tokens in the draft string.

- **Composer strip**: `usePendingQuotes` owns `PendingQuote[]` (`key`, `text`,
  optional `comment`) per session; `ComposerQuoteCards` renders the strip
  above the editor (before image thumbnails and file chips). Each card shows
  the comment (or the quote excerpt when there is no comment) as its title and
  the quote excerpt (or the source label) as its subtitle; hovering/focusing
  swaps the subtitle to an add/edit-comment hint and reveals a round `×` in the
  top-right corner. The tooltip is `comment\n\nquote`. Clicking the card opens
  the shared `.annotation-popover` (`AnnotationCommentPopover`): Save edits the
  comment (empty Save clears it, keeping the card), Delete removes the whole
  card (quote + comment). The quote text itself is immutable. Card count is
  capped by `PROMPT_COMMENTS_MAX` (a toast reports the cap).
- **Draft text stays prose**: `[Quote #N]` labels are no longer produced and
  the quote kind was removed from the rich-editor tokenizer, DOM bridge, chip
  rendering and the quote side-map writes. `[Pasted text #N]` placeholders for
  long pastes are unchanged. Composer copy/cut is plain text slicing again
  (there are no quote runs in the draft to substitute).
- **Draft persistence**: pending cards persist under `DRAFT_QUOTES_KEY_PREFIX`
  in sessionStorage (text + comment; keys are reassigned on restore);
  `readDraft` returns `{ text, texts, quotes, migratedQuoteDraft }`.
  Legacy drafts (`[Quote #N]` labels + `kind:'quote'` side-map entries) migrate
  once via `migrateLegacyQuoteDraft`: resolvable labels become cards in
  document order, the labels are stripped from the text, the quote entries are
  dropped from the map; unresolvable labels — and labels past the per-message
  cap — stay verbatim. Stored cards and legacy labels may coexist: the
  migration runs under the shared cap. The caller writes the cleaned shape
  back once. `useResetConfig` clears the new key too.
- **Send**: `composePromptModelText(bodyExpanded, quotes)`
  (`src/utils/prompt-comments.ts`) renders each card as a `> …` blockquote
  (plus a blank line and the comment when present), joins the blocks with a
  blank line, then appends a blank line and the expanded prose — opencode's
  `model_text` layout. `buildPromptMetadata(bodyExpanded, quotes)` builds the
  structured `metadata.body` (the prose) and `metadata.comments` (one quote
  record per card, in card order); undefined when there are no cards, so
  ordinary sends stay on the text-only path. The scheduled-send path
  (`buildScheduledBody`) composes the same text and metadata. A slash
  invocation sends its body alone and leaves the cards for the next message;
  a successful prompt/schedule consumes them.
- **Selection and `@` quote sources**: selecting transcript text opens the
  shared popover; Save appends a pending card. Picking a `@` Quotes row removes
  the `@query` word and appends a card (no mention token, no server resolver).
  Hand-typed `> …` lines stay plain composer text; the sent side still
  recognizes them as legacy quote runs.
- **Sent rendering**: unchanged — metadata-driven comment cards.

## Alternatives considered

**Small change: keep the inline `[Quote #N]` chip and swap comment/quote on
it.** Keeps the text-editing coupling, the side-map lifecycle and the
placeholder splice rules for a purely visual gain; rejected when the user
chose the opencode composer model.

**Keep placeholders as the source of truth and render a parallel card strip.**
Two representations of the same list (inline tokens + cards) would need
bidirectional sync on every edit, delete and draft restore; rejected.

**Put quote blocks at the placeholder's position in the prose.** The draft has
no placeholder anymore, so there is no position to anchor to; opencode puts all
quote blocks before the prose, which is also what the model reads most
reliably. Accepted as the model-text layout change.

**Chipify hand-typed `> …` in the composer.** Already declined in the
placeholder model; remains plain text.

## Consequences

- **Bought**: the draft is ordinary prose; quote/comment editing has one home
  (the card + shared popover); composer quote machinery (token kind, DOM
  bridge chip, side-map quote writes, copy/cut substitution, chip remove
  registration) is deleted.
- **Model text changed**: quote blocks now precede the prose (previously they
  sat at the placeholder position). The display bubble is metadata-driven, so
  the transcript is unaffected; only the model-facing text order changed.
- **Cards are append-only** (selection, `@` quotes and restores append; no
  drag reorder), and a legacy draft's unresolvable labels ship as plain text.
- **Copy/cut** in the composer no longer expands quote runs — quotes are not
  part of the selected draft text; the clipboard gets exactly the selected
  prose.
- Composer-only behavior change: no server protocol change; the existing
  `metadata.comments` persistence, edit/delete route and sent cards still
  apply.

## Testing

- `src/hooks/usePendingQuotes.test.tsx` — add/setComment/remove/clear, cap,
  keys after restore.
- `src/components/ComposerQuoteCards.test.tsx` — title/subtitle, tooltip,
  click vs ×, empty list.
- `src/utils/prompt-comments.test.ts` — model text layout, metadata build,
  legacy draft migration.
- `src/components/chat-drafts.test.ts` — draft quotes persistence, legacy
  migration, scheduled body.
- `src/utils/pastedText.test.ts`, `src/utils/richPromptDom.test.ts`,
  `src/hooks/usePastedTexts.test.ts` — paste-only placeholder model.
- `tests/browser/select-to-quote.spec.ts` — rewritten for the card strip
  (selection → popover → card → send wire text + sent card; legacy draft
  migration; hand-typed `> …` stays plain).
- `src/styles/design-language.test.ts`, `shared/i18n/dictionaries.test.ts`.
