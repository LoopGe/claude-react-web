# Agent Note: Plan review annotations — pinned comments on the dialog and the plan card

Status: implemented

## Problem

The plan-review dialog offered only a free-form feedback box. To object to one
sentence of a long plan the reviewer had to describe its location in prose, and
there was no way to point at a passage — the thing Plannotator's browser review
surface makes effortless with inline, anchor-pinned comments. The first pass
kept annotations as dialog-local drafts that rode only the `revise` feedback
string: clicking **Approve plan** after writing them silently dropped every
comment, and the transcript plan card rendered only the plan markdown, so the
written annotations were nowhere to be seen and could not be recovered. The
review needed an annotation layer that reaches the model on approval and stays
visible on the plan card.

## Decision

The plan body in `PlanReviewDialog` is annotatable; annotations are recorded on
the session meta under the reviewed SubmitPlan tool_use id, rendered read-only
as numbered pins on the transcript `PlanCard`, and delivered to the model
according to the review outcome.

- **Annotation model**: the client draft is `PlanAnnotation = { id, blockIndex,
  quote, comment }` (`src/utils/plan-annotations.ts`); the persisted record is
  `PlanReviewAnnotation = { blockIndex, quote, comment }`
  (`shared/permission-request.ts`) — `coercePlanReviewAnnotations` /
  `coercePlanAnnotationsMap` bound untrusted JSON: ≥1 annotation with non-empty
  quote + comment, ≤20 annotations, quote ≤2000 chars, comment ≤4000 chars,
  newest 64 reviewed plans per session. `composePlanReviewFeedback` still
  renders commented annotations as `1. On: "<quote>"\n<comment>` blocks under
  `Plan annotations:` and appends the overall box under `Overall feedback:`;
  with no commented annotation the overall text passes through trimmed,
  byte-identical to the pre-annotation contract.
- **Anchoring** (`src/hooks/usePlanAnnotationPins.ts` +
  `src/components/PlanAnnotations.tsx`): every top-level rendered markdown
  block is stamped `data-plan-block` after render; a selection becomes
  `(blockIndex, quote)` plus the first selection-line rect. Saved annotations
  show as numbered **pins** in a real-button layer in the plan body's right
  gutter (positions measured from each block's `offsetTop`, re-measured by a
  `ResizeObserver`, so they stay inside the content's scroll flow). The quoted
  text is painted with the CSS Custom Highlight API, derived from `(block,
  quote)` via `findQuoteRange` rather than a stored DOM `Range`, so it survives
  unmounting (dialog minimize → reopen, transcript scroll-out). Highlights are
  published per surface owner (`setPlanHighlightRanges`) and unioned under the
  one registry name, so the dialog and transcript cards can coexist. Both the
  dialog and `PlanCard` use the shared `usePlanAnnotationPins` hook +
  `PlanAnnotationPins` component.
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
- **Recording on the session** (the follow-up): the dialog sends its non-empty
  commented annotations as `annotations` on `POST
  /sessions/:id/plan-reviews/:pid` for every outcome (approve / revise /
  dismiss); the route coerces them, and `SessionManager.resolvePlanReview`
  records them on `SessionMeta.planAnnotations[toolUseID]` through the normal
  meta update gateway (persist + `session-update` broadcast; the broker returns
  the pending's toolUseID). `planAnnotations` is a persisted SessionMeta key
  (parse coerces untrusted disk JSON) and a `base` SessionInfo field
  (`SESSION_INFO_SOURCE`); `sessionMetaEqual` compares it structurally so the
  sidebar render guard survives the per-frame nested-object rebuild. `Chat`
  provides it to the transcript through `PlanAnnotationsProvider` (wrapping
  `SessionMessageList`; the provider stabilizes the map by content so unrelated
  session updates do not churn the plan cards), and `PlanCard` renders the
  read-only pins, quote
  highlight, and a `PlanAnnotationViewPopover` (the same `AnchoredPopover`
  surface, quote + comment + Close) opened by clicking a pin. Annotations stay
  on the reviewed plan's card across reload / restart / resume; a revised plan
  is a new SubmitPlan tool call with its own (annotation-free) card.
- **Approve with annotations**: the broker attaches the annotation notes
  (`{ quote, comment }`) to the allow decision as `updatedInput.reviewAnnotations`
  (host-injected resolved input — the model-facing SubmitPlan schema is
  unchanged, so the model cannot author them). `createSubmitPlanTool` reads
  them and returns `{"approved":true,"annotations":[...]}` instead of the bare
  `{"approved":true}` marker; its guidance/description tell the model to follow
  those notes as implementation notes. `classifyPlanResult`'s
  `{"approved":true…` prefix check still classifies the annotated result as
  approved. Revise keeps composing the annotations into the feedback string
  (and records them); dismiss records any left annotations with no feedback
  delivery.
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
  `PLAN_REVIEW_FEEDBACK_MAX_CHARS = 120000` (`shared/permission-request.ts`) so
  the worst-case composed annotations (20 × 4k comment + 600-char quoted
  passages) plus overall feedback never hit a 400; the dialog itself refuses a
  21st annotation, the comment field is capped at 4000 characters, and a
  selected quote is stored capped at 2000 characters (`coercePlanReviewAnnotations`
  drops records without a valid blockIndex). Each composed quote is capped at
  600 characters (ellipsis) while the pin highlight still uses the full stored
  quote. The next annotation id resumes past the highest id restored from a
  draft, so a minimize → reopen never collides with existing annotations.
- The popover is a registered floating glass surface (`design-language.registry.ts`,
  `glass-v2.css`, `.agents/docs/design-language.md`), mirroring the
  monitor/todo detail popovers.

## Alternatives considered

- **Keeping annotations ephemeral (the first shipped build).** Rejected after
  use: annotations existed only in the dialog draft and the revise feedback
  string, so approving with annotations silently dropped them and the plan card
  had no record to show. The user asked for them to be recorded in the session
  and visible on the message-list card.
- **Client-only annotations in session state (lost on reload).** Rejected: the
  user chose persistence in the session record so the card survives refresh,
  restart and resume; that rides the existing SessionMeta / SessionInfo
  projection instead of adding a client-only cache.
- **Approve discarding annotations (or warning before discarding).** Rejected:
  the user chose approve-with-notes — the model receives the annotations as
  implementation notes on the approved SubmitPlan result, and the card records
  them.
- **Delivering notes in a separate message / mutating the plan text.** Rejected:
  the resolved-input → tool-result path keeps the notes on the same SubmitPlan
  call with no extra transcript turn and no edit to the reviewed plan; a
  separate user message or a plan rewrite would change conversation flow.
- **Exposing an `annotations` field on the model-facing SubmitPlan schema.**
  Rejected: annotations are reviewer-authored, injected by the host through the
  resolved input; the schema stays `plan`-only.
- **An inline annotation list under the plan (the first build).** Rejected: the
  comment field sat far from the passage it commented on; the user asked for a
  floating window and for the list to disappear. Pins + one popover keep the
  dialog at its original height and put editing where the passage is.
- **Auto-creating an annotation on the Comment click and editing it in place.**
  Rejected: an empty annotation would linger as a pin even if abandoned; an
  explicit Save/Cancel popover keeps saved pins meaningful.
- **Clicking the highlighted text to reopen its popover.** Not built: pins are
  the single, keyboard-accessible affordance, and plain text selection stays
  dedicated to making new annotations.
- **A server-side anchor (markdown block ids computed on the host).** Rejected:
  the plan string is static while the pending is open, so client-side block
  ordinals + quote matching are enough and need no contract change.

## Consequences

Reviewers can point at any passage of a proposed plan, attach several comments,
and send them together with (or without) overall feedback through the
approve / revise / dismiss route; approving with annotations hands the model
citable notes on the approved result, and the transcript plan card keeps the
numbered pins / quote highlight / read-only comment popover for that reviewed
plan. The annotations are persisted on the session meta (bounded: ≤20 per plan,
64 reviewed plans per session) and projected through the existing SessionInfo
flow; the route's feedback cap is 4× larger.

What it costs / does not do: the reviewed plan's annotations do not follow a
revised plan — the model submits a new SubmitPlan call for the revision, which
gets its own card and its own annotations; the previous card keeps the old ones.
Annotations are recorded for all outcomes (dismiss included) and the metadata
payload now carries them for every session snapshot. Minimizing mid-edit still
loses an open popover's unsaved text (saved annotations and the overall draft
survive). Cross-block selections anchor at their starting block and get no text
highlight (`findQuoteRange` only matches inside one block; the quote still
reaches the feedback message), repeated identical quotes in one block highlight
at the first occurrence, and a selection-anchored popover uses the captured
rect (it does not follow scrolling; pin-anchored popovers do). The Team
approvals card's read-only `PlanPreview` still has no annotation layer of its
own — only the main `PlanReviewDialog` creates annotations and the transcript
`PlanCard` displays recorded ones.

Related: [plan review is one workflow tool](2026-12-09-plan-review-submit-tool.md),
[select-to-quote](2026-11-24-select-to-quote.md).
