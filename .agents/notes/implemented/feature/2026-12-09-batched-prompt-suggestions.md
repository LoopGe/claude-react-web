# Agent Note: one turn-end fork offers up to three prompt suggestions

Status: implemented

## Problem

The turn-end prompt suggestion was one predicted next message. The composer's
placeholder and bare-Tab fill were the only surface, so a turn with several
plausible next steps still offered one. KiroCrew's `[OPTIONS:]` chips show the
alternative: several candidates above the composer, the first also filling the
empty box on Tab. Reproducing that with a second and third suggestion fork
would pay the conversation prefix's cache read three times.

## Decision

1. **One fork, up to three lines.** `SUGGESTION_PROMPT` asks for the single
   best next input first and at most two more, only when each is a genuinely
   different kind of next step, never padding. `parseSuggestionLines` splits
   the fork's text on lines, strips list markers (`-`, `*`, `•`, `1.`, `1)`,
   `1、`, `(1)`, `（1）`), then runs the unchanged normalize → screen pipeline
   per line, drops exact duplicates and caps at three. An empty result is
   silence, not a failure. Input cost is the same prefix a single fork already
   read; the extra prompt text and the short lines are negligible.
2. **The batch is optional on the wire.** The neutral frame, SDK-shaped frame
   and WS frame keep `suggestion` as the first candidate and add `suggestions`
   only when there is more than one. A single answer keeps the historical
   byte-identical shape. The pump caches both the first string and the batch,
   and a reconnect snapshot replays the same frame.
3. **Two or more candidates get a strip; one stays the placeholder.** The
   client's `promptSuggestions` array drives `PromptSuggestions`; the strip
   renders only for a batch and only while the draft is empty. One candidate
   therefore keeps the existing placeholder and Tab behavior with no duplicate
   chip. A chip fills the composer through the same `recall` path Tab uses; it
   never sends. The chips are hidden from the a11y tree and removed from the
   tab order while the strip is closed.
4. **The strip grows upward and stays mounted at height 0.** `AnimatedCollapse`
   owns the open/close and row-count height; `animateResize` tweens a batch
   that wraps to a second row. It is deliberately `unmountOnExit={false}`:
   reopening a measured body after an unmount would start from its natural
   height and snap. Each chip rises with a 55ms staircase; the
   `prompt-suggestion-enter` class is present only while open so the same
   chips replay the rise on the next open. Spacing follows the stack's
   ownership contract — a surface pays only the gap BELOW itself — so the
   strip owns `--chat-row-gap` between the chips and the composer only,
   inside the animated height so it folds away with the strip. The gap above
   belongs to whatever precedes the strip (the transcript's last-row padding
   or a bottom card's margin, both the same token), so no open-state release
   rule is needed. `--space-1-5` separates the chips; the settled-open body
   lifts its clip so the chip focus ring can paint into the gap above.

5. **An open strip un-docks the collapsed bottom cards.** The strip is a
   sibling of `.composer-card` inside `.chat-composer`, so while it is open it
   — not the composer card's solid glass — lands in the 24px dock-fold overlap
   band of a collapsed TaskList / MonitorBar; the translucent chips read as
   merged into the card's squared bottom band. `PromptSuggestions` marks its
   open body with `prompt-suggestions-open`, and the existing error-bar
   un-dock counter-rule in `messages.css` (restore base margin / padding /
   radius on both cards) now also keys on it. The strip folds as the tuck
   returns, so both directions animate on the base cards' transition.

## Alternatives considered

- **Three separate forks.** Rejected: three cache reads of the same prefix for
  the same candidates.
- **Always render three, generating third-best filler.** Rejected: live probes
  showed the model padding with weak repeats ("改第一个", "改 settings.json").
  The prompt and the parser both allow 1–3.
- **In-band `[OPTIONS:]` marker.** Rejected for this feature: it changes the
  agent's visible reply and makes the candidates agent-authored choices, not
  predictions of the user's next message. The cost advantage is real; the
  semantics are not the same.

## Consequences

- The parser is line-based; a candidate containing a sentence break is dropped
  by the existing screen, as it always was for a single suggestion.
- The model must be told the output language explicitly (`Write in the SAME
  LANGUAGE...`); an English prompt over a Chinese conversation otherwise
  produced English candidates.
- The strip is only a batch surface: one plausible next step still appears as
  the placeholder, so the UI does not grow for every turn.