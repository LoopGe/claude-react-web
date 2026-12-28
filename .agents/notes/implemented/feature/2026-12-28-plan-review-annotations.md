# Agent Note: Plan review annotations — pinned comments, one floating popover

Status: implemented

## Problem

The plan-review dialog offered only a free-form feedback box. To object to one
sentence of a long plan the reviewer had to describe its location in prose, and
there was no way to point at a passage — the thing Plannotator's browser review
surface makes effortless with inline, anchor-pinned comments. The review needed
an annotation layer that still rides the existing `revise` feedback contract.

## Decision

The plan body in `PlanReviewDialog` is annotatable; annotations are ephemeral
drafts that compose into the existing `revise` feedback string.

- **Annotation model** (`src/utils/plan-annotations.ts`): `PlanAnnotation =
  { id, blockIndex, quote, comment }`. Nothing is persisted server-side and no
  protocol field was added — `composePlanReviewFeedback` renders the commented
  annotations as `1. On: "<quote>"\n<comment>` blocks under `Plan annotations:`
  and appends the overall box under `Overall feedback:`; with no commented
  annotation the overall text passes through trimmed, byte-identical to the
  pre-annotation contract.
- **Anchoring** (`src/components/PlanAnnotations.tsx`): every top-level
  rendered markdown block is stamped `data-plan-block` after render; a
  selection becomes `(blockIndex, quote)` plus the first selection-line rect.
  Saved annotations show as numbered **pins** in a real-button layer in the
  plan body's right gutter (positions measured from each block's `offsetTop`,
  re-measured by a `ResizeObserver`, so they stay inside the content's scroll
  flow). The quoted text is painted with the CSS Custom Highlight API, derived
  from `(block, quote)` via `findQuoteRange` rather than a stored DOM `Range`,
  so it survives the dialog unmounting on minimize → reopen (callers no-op where
  the API is unavailable).
- **Interaction**: selecting plan text raises the shared
  `QuoteSelectionToolbar` (still lazy-loaded, now also from `PlanAnnotations`;
  it gains optional `label`/`ariaLabel`/`icon` and an `onQuote(text, { range,
  source })` context); its Comment action opens `PlanAnnotationPopover` through
  the shared `AnchoredPopover` shell (fixed portal, viewport clamp, re-measure
  on scroll, Escape + outside-mousedown dismissal, registered floating surface
  so the modal's focus trap lets focus into it). New/edit share one popover:
  quote, auto-focused textarea, Cancel / Save (Save disabled until non-empty;
  Ctrl/Cmd+Enter saves), Delete when editing. Clicking a pin toggles its
  popover; re-selecting an already annotated passage (whitespace-normalized)
  reopens its editor instead of adding a duplicate. Pins anchor-right
  (`align="end"`) so the box stays inside the dialog, selection anchors grow
  right. A hint line under the plan says text can be selected to comment; there
  is no bottom annotation list — editing lives next to the passage only.
- **Escape**: the popover's own floating surface takes Escape while its text
  field has focus, closing only the popover. `PlanReviewDialog`'s
  `canCloseOnEscape` also returns false while focus sits in an input/textarea
  inside the dialog card, so Escape while typing the overall feedback is
  swallowed instead of dismissing the review (the pre-annotation dialog
  dismissed on that Esc).
- **Draft retention**: annotations + the overall feedback survive minimize →
  reopen via Chat's `planDrafts` map keyed by pending id (mirrors
  `questionDrafts`, cleared when the review settles); the dialog still unmounts
  on minimize.
- **Limits**: the plan-review route's feedback cap moved from 4000 to
  `PLAN_REVIEW_FEEDBACK_MAX_CHARS = 16000` (`shared/permission-request.ts`),
  since several quoted annotations plus overall feedback can exceed the old
  free-text bound; each composed quote is capped at 600 characters (ellipsis)
  while the pin highlight still uses the full stored quote. The next
  annotation id resumes past the highest id restored from a draft, so a
  minimize → reopen never collides with existing annotations.
- The popover is a registered floating glass surface (`design-language.registry.ts`,
  `glass-v2.css`, `.agents/docs/design-language.md`), mirroring the
  monitor/todo detail popovers.

## Alternatives considered

- **An inline annotation list under the plan (the first build).** Rejected: the
  comment field sat far from the passage it commented on; the user asked for a
  floating window and for the list to disappear. Pins + one popover keep the
  dialog at its original height and put editing where the passage is.
- **Auto-creating an annotation on the Comment click and editing it in place.**
  Rejected: an empty annotation would linger as a pin even if abandoned; an
  explicit Save/Cancel popover keeps saved pins meaningful.
- **A new structured field on the plan-review protocol / persisted
  annotations on the plan card.** Rejected for now: the feedback string already
  carries everything the model needs, and persisting review records would need
  store/protocol extensions for little gain. `PlanAnnotation` is deliberately
  draft-only.
- **Clicking the highlighted text to reopen its popover.** Not built: pins are
  the single, keyboard-accessible affordance, and plain text selection stays
  dedicated to making new annotations.
- **A server-side anchor (markdown block ids computed on the host).** Rejected:
  the plan string is static while the pending is open, so client-side block
  ordinals + quote matching are enough and need no contract change.

## Consequences

Reviewers can point at any passage of a proposed plan, attach several comments,
and send them together with (or without) overall feedback through the unchanged
approve / revise / dismiss route; the model receives a citable, numbered list.
The web/server protocol and session store are untouched; the route's feedback
cap is 4× larger.

What it costs / does not do: annotations are not persisted — after sending they
exist only as part of the revise message, and minimizing mid-edit loses an open
popover's unsaved text (saved annotations and the overall draft survive).
Cross-block selections anchor at their starting block and get no text highlight
(`findQuoteRange` only matches inside one block; the quote still reaches the
feedback message), repeated identical quotes in one block highlight at the
first occurrence, and a selection-anchored popover uses the captured rect (it
does not follow scrolling; pin-anchored popovers do). The Team approvals card's
read-only `PlanPreview` does not get the annotation layer — only the main
`PlanReviewDialog` does.

Related: [plan review is one workflow tool](2026-12-09-plan-review-submit-tool.md),
[select-to-quote](2026-11-24-select-to-quote.md).
