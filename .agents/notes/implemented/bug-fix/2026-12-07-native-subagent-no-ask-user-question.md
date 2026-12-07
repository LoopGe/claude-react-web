# Agent Note: Subagents cannot use AskUserQuestion

Status: implemented

## Problem

A nested Agent run kept `AskUserQuestion` on its tool surface. The nested
filter removed only `Agent`/`Task` (depth cap) and `EnterPlanMode`/
`ExitPlanMode` (one reviewer, on the parent turn), so a subagent could open a
question dialog through the session's permission broker while the parent turn
was blocked on the Agent call. The subagent then owned the human interface and
could resolve a decision the parent never saw, bypassing the parent's
orchestration. The subagent system prompt advertised the tool as well, because
it is rendered at spawn from the full builtin tool list.

## Decision

The Agent tool's nested surface drops `AskUserQuestion` alongside `Agent`/
`Task` and the plan-mode pair, and the subagent system prompt is rendered
without that tool's guidance. One predicate, `stripMainThreadOnlyTools` in
`subagent.ts`, drives both the nested tool snapshot and the subagent prompt
render, so the two surfaces cannot drift. A subagent that needs a decision
must return its finding and question in the final report; the parent asks the
user and re-dispatches with the answer. The main thread is unchanged.

## Alternatives considered

**Allow subagents to ask the user.** Rejected: it creates a second human
interface that bypasses the parent, and the parent is blocked on the Agent call
while the question is pending. The [plan-mode rule](../feature/2026-11-26-native-plan-mode.md)
already encodes the design — one human reviewer, on the parent turn.

**Forward the subagent's question through the parent automatically.**
Rejected: it needs a new question-relay protocol between the nested loop and
the parent model, and the report already carries the uncertainty without one.

**Suppress only the dialog rendering.** Rejected: the nested tool call would
still consume a turn and settle with an error or no answer. Removing the
capability at the source is the strongest form of the rule.

**Drop the tool from the API request but keep its prompt guidance.** Rejected:
guidance for a tool the model cannot call is misleading; the provider drops it
from the subagent prompt for the same reason it drops the Agent section.

## Consequences

- A subagent can no longer block the delegation on user input. Work that needs
  a decision comes back as a report; the parent owns the user conversation.
- The subagent system prompt loses the 159-character
  `ASK_USER_QUESTION_GUIDANCE` section; the parent prompt is unchanged.
- A custom agent definition that lists `AskUserQuestion` no longer receives it:
  the interaction filter runs after profile allow/deny filtering and drops the
  tool unconditionally.
- `subagent.test.ts` pins the nested tool removal, and
  `native-session.test.ts` pins both the nested request's tool list and the
  absence of `ASK_USER_QUESTION_GUIDANCE` from the subagent prompt (the parent
  keeps both).