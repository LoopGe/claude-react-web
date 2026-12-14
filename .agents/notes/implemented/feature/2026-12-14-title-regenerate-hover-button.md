# Agent Note: Hover regenerate button for session titles

Status: implemented

## Problem

Auto-title names a session once, from the first message, and then never runs again (`autoGenerateTitle` no-ops on an existing title). A title can be a poor fit — a valid-but-unhelpful name, a session whose topic drifted, or a manual rename the user wants the model to improve. There was no way to re-roll without clearing the title first.

## Decision

The panel header shows a small refresh control when the title is hovered (and on keyboard focus via `:focus-within`). It calls `POST /sessions/:id/title` with `force: true` and the recent human turns (up to five, joined chronologically, 600 chars) plus the newest durable image ref in that window. The title group owns the header centering; the button is absolutely positioned outside the group's text box, so its reveal never shifts the title, and a 24px `margin-right` reserves its overflow from the side-panel toggle.

`force` is the explicit user action: `SessionManager.autoGenerateTitle` skips both overwrite guards (entry and post-await) and the native provider's log-level no-overwrite guard, appending a fresh `session/title` event (resume/fork read the latest). A generation that yields no valid title rejects with 422 and leaves the existing name in place; the default auto-title path is unchanged (first message, never overwrites).

## Alternatives considered

- **Make the title itself clickable (the old removed affordance).** Rejected: double-click already owns inline rename; a click target on the text collides with selection/drag semantics and was removed with the previous auto-title iteration. A separate control is unambiguous and can carry its own tooltip/spinner.
- **Regenerate from the first message (match the auto-title input).** Rejected: a manual re-roll is most useful when the session's current concern differs from its opening message; the old click-to-regenerate implementation used the recent tail for the same reason. The initial auto-title keeps the first-message input.
- **Reuse `generateTitle` without a force flag and write the title in the manager only.** Rejected: the native provider's durable `session/title` append would keep the old event, so resume/fork and the resumable picker would recover a title the UI no longer shows. The flag must reach the provider.
- **Leave the title untitled on a failed regeneration.** Rejected: the user already has a usable name; an explicit re-roll should never destroy it. The 422 keeps the old title and lets the client toast the failure.

## Consequences

- The button only exists for a live session (the manager's `requireLive` 404s a dormant one); the hover affordance is invisible but remains in the tab order, so keyboard focus reveals it.
- A force regeneration overwrites a manual rename that landed while the LLM call was in flight — the explicit click is the latest intent.
- The recent-window input can ignore older context; regeneration is a re-roll of the recent topic, not a full-transcript summary.
- Tests: `src/session-store/normalize.test.ts` pins the recent-turns/image input; `src/components/ChatPanel.title-regenerate.test.tsx` pins the button's presence on live sessions only and the `force` request; `server/routes/title.test.ts` pins the force forwarding; `server/session-manager.test.ts` pins overwrite/422; `native-session.test.ts` pins the forced durable append.