# Agent Note: Plan review is one workflow tool, not a planning mode

Status: implemented

## Problem

After planning was decoupled from permissions, plan mode had degenerated into a
session flag that only appended a prompt hint, showed a composer badge, and
gated the plan-review card. It restricted no tools, so the "mode" vocabulary
promised enforcement the product did not have. The flag also exposed a
model-initiated entry tool (`EnterPlanMode`), a `/plan` command family, a REST
toggle, persisted state, and prompt-suggestion suppression — substantial
surface for a nudge. Its approval path additionally cleared the flag before the
proposal tool body ran, producing a bogus error on every approval.

## Decision

Planning is not a mode, a phase, or a session state. The model submits a
finished plan for human review with a single main-thread tool, `SubmitPlan`
(the renamed `ExitPlanMode`); the host broker always parks a three-outcome
`plan-review` card before the tool body runs:

- **approve** → the call is allowed and the body returns `{"approved":true}`;
- **revise** → deny with the user's feedback (no interrupt), so the model can
  submit a revised plan in the same turn;
- **dismiss** → deny and interrupt the turn, handing the composer back.

`SubmitPlan` is bypass-immune and person-only: even `bypassPermissions` cannot
skip the card, and the pre-tool permission hook cannot auto-allow it. Nested
(subagent) runs omit the tool — there is exactly one reviewer, on the parent
turn.

Everything that existed only to maintain the planning phase is removed:
`EnterPlanMode`, `/plan` / `/plan off` / `/plan <message>`, the composer
planning badge, per-round planning guidance, `SessionInfo.planMode`, the
`/sessions/:id/plan-mode` route, `setPlanMode`/`requestPlanModeChange`/
`enterPlanMode` plumbing, persisted `SessionMeta.planMode`, and the
prompt-suggestion `plan_mode` suppression. A legacy `permissionMode: 'plan'`
in persisted meta or an agent definition still folds to `default` at load.

Historical transcripts keep rendering: the client recognizes the retired
`ExitPlanMode` as a plan proposal and `EnterPlanMode` as an inline marker, but
new sessions only ever emit `SubmitPlan`.

## Alternatives considered

- **Keep the soft flag but make entry user-only (`/plan` + badge).** Rejected:
  the flag would still exist solely to gate `SubmitPlan` and add a hint, and
  its lifecycle (persist, restore, badge, copy) is more surface than the review
  card it enables.
- **Keep `EnterPlanMode` as the model-initiated entry signal.** Rejected: the
  model can already propose a plan whenever it decides one is warranted; a
  separate entry tool added a second state transition and a transcript marker
  without changing what the review card enforces.
- **Re-introduce hard read-only enforcement while planning.** Rejected: that
  was the design explicitly abandoned in the permission-model refactor; the
  review card is the checkpoint, not a permission gate.
- **Reuse the permission `allow/deny` decision path for plans.** Rejected: a
  plan review has no "always allow" semantics and no permission-mode change;
  it keeps its own `plan-review` pending kind and `/plan-reviews` route.

## Consequences

The feature is one tool plus one card: the model decides when a plan is worth
reviewing, the user approves, revises, or dismisses it, and no session state or
permission mode changes. The planning badge, `/plan` command, and per-round
guidance are gone; a user who wants a plan first asks for one in prose. The
approval/flag race is structurally impossible because there is no flag to
clear.

What it costs: the reviewer no longer has a visible "planning is on" indicator,
and the model cannot be forced into a planning phase by the host — only asked.
Historical sessions still render their old plan cards and entry markers, so the
client carries two legacy tool names for read-only rendering.