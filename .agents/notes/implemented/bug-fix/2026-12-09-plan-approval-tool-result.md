# Agent Note: Plan approval returned a tool error

Status: implemented

## Problem

Every approved plan review produced the tool result
`ExitPlanMode is only available in plan mode.` with `is_error: true`, even
though the user had just clicked **Approve**. The transcript classified that
error as a dismissed plan, and the model — seeing an error for an approved
proposal — often re-entered planning and submitted the same plan again.

The cause was a transition race. `resolvePlanReview(approve)` resolved the
`canUseTool` promise with `allow` and then immediately cleared the session's
soft `planMode` flag. Only after that did the `ExitPlanMode` tool body run, and
its first statement re-read the now-cleared live flag and returned the error.
The review had already approved the call; the body's check was validating
state the approval itself had just changed.

## Decision

The permission broker is the single gate for a plan review. It validates the
plan shape and raises the review before the tool body can run; the body's only
job is to report that the proposal was approved. `SubmitPlan` therefore returns
`{"approved":true}` unconditionally once its body executes and never consults
transient host state.

The soft `planMode` flag that made the race possible was removed entirely in
the same change ([plan review workflow](../feature/2026-12-09-plan-review-submit-tool.md)),
so there is no longer any state for the approval to clear.

## Alternatives considered

- **Keep the body check and clear the flag after the tool body finishes.**
  Rejected: the manager has no "tool body finished" signal, so this would
  couple the review settlement to provider tool lifecycle internals and leave
  the flag stuck if the turn aborted between approval and execution.
- **Defer the flag clear to the next round / a microtask.** Rejected: a timing
  hack that papers over the double source of truth instead of removing it.
- **Keep the check but pass the approval through the tool input.** Rejected:
  the broker already collected the decision; threading an extra marker through
  `updatedInput` duplicates the authority the review represents.

## Consequences

Approved plans report the approved marker, the plan card shows **Approved**
instead of **Dismissed**, and the model proceeds to execution without
re-planning. The regression is pinned at the tool-body level
(`tools/planning.test.ts`) and end to end through SessionManager
(`e2e-plan-review.test.ts`: approve, revise→re-approve in the same turn,
dismiss, invalid heading, bypass mode).

What it gives up: the tool body no longer defends against a host that allows
`SubmitPlan` without a review. That is deliberate — the broker is the only
production `canUseTool`, and a plan review has no meaning without its
three-outcome card.