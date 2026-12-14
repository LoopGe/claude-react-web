# Agent Note: Mid-turn permission-mode switches bind the next tool call

Status: implemented

## Problem

While a turn was running, switching the permission chip to another mode did
not affect that turn. The native main loop captured the mode once at turn start
and every tool call passed that snapshot into the broker, which prefers the
per-call mode over `session.permissionMode`. A user who picked 「允许一切」
mid-run kept getting permission dialogs until the turn ended. The same stale
snapshot left a downgrade latent: bypass → default mid-turn kept auto-allowing
for the rest of the turn.

The permission-model design
(`docs/research/2026-12-02-permission-model-refactor-dsh.md` §6.6) requires
live policy — a mid-run preset switch binds the next call. The old
plan-bounded refresh (`activeTurnMode`) did exactly that for plan transitions,
but it was deleted with plan mode (`a49135bb`), leaving no refresh seam at all.

## Decision

Keep the per-turn holder — persona/profile switches mid-turn still keep the
turn-start mode, pinned by the "freezes every execution field … persona
switches pre-request" test. Park that holder on the session
(`activeTurnMode`) and refresh it in `setPermissionMode`, both on success and
in the local-enforcement catch. The refresh reads the effective mode, so a
persona pin still wins over the requested base. The turn's `finally` clears
the holder only when it still points at its own object.

Pending requests are untouched: the fix binds calls that happen after the
switch; a dialog already on screen still needs an answer.

## Alternatives considered

- **Broker always reads `session.permissionMode`.** Rejected: it breaks the
  persona turn-start snapshot invariant and lets a mid-turn agent switch
  loosen a running turn.
- **Refresh on every `applyEffectiveProfile`.** Rejected: a persona switch
  would mutate the running turn's permission mode — the existing snapshot
  test pins the opposite.
- **Auto-approve pending asks when switching to bypass.** Rejected as scope
  creep: a visible dialog is explicit, and auto-resolving would need separate
  guards for question and plan-review asks.

## Consequences

Upgrade and downgrade bind the next tool call of the same turn; subagent and
dream loops already read the live getter, so the main turn now matches them.
One more mutable holder with a single narrow refresh seam: tests pin the
same-turn bind in both directions and the persona-switch freeze.