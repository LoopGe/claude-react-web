# Agent Note: "Saved" and "in effect" are two different facts

Status: implemented

## Problem

The Phase 6 editor answered one question — "did my save reach the config?" —
and let the screen treat that answer as the other one: "are sessions using it
now?". Three defects came out of that conflation, and the eight review
findings were their surface symptoms.

1. **The receipt mixed a census with a delta.** `PUT /profiles/:id` returned
   `liveSessions`: every running session spawned on this profile. The card
   submits the whole map on every save, so renaming the profile lit up
   "N sessions still use the previous declaration" even though the
   declarations were untouched.
2. **"Applied" was inferred, not reported.** `POST restart-sessions` answered
   `{restarted, skipped}` and `SessionManager.restart` returns early for a
   busy session (`pendingTurns > 0`) without respawning it. A mid-turn session
   was therefore counted as restarted, the banner was cleared unconditionally,
   and the copy claimed the change would land "after this turn" — which nothing
   implemented. A skipped session also lost its retry entry point.
3. **Validation existed only inside one round trip.** The server validated the
   payload, answered 400 with per-entry issues, and the client re-parsed that
   body into row markers. Marks survived until the next save, so a mark could
   sit on a field the user had already fixed; and the rules themselves existed
   twice (server function + client wire-shape guessing).

## Decision

Five invariants, then four small changes.

**Invariants**

- A save answers two things: did it change the map, and which sessions are
  still resolving the old capabilities.
- "Pending" is computed per session from *resolved* capabilities — never from
  a count of sessions — so an edit to a route no session uses is not pending.
- A busy session can only go into `busy`, and stays in `pending`.
- Anything the client can validate, the client validates, on the draft, with
  the same reason vocabulary the server refuses with.
- There must be no declaration the user cannot see and cannot remove.

**Changes**

- **Contract (6f).** `PUT /profiles/:id → {ok, profile?, apply:{changed,
  pending}}`. `changed` compares the stored map with the submitted one field by
  field (`sameDeclarationMaps`); `pending` is
  `SessionManager.pendingSessionsOnProfile(profileId, next)` — for each live
  session on this profile it compares `resolveModelCapabilities(spawnProfile,
  model)` with `resolveModelCapabilities(next, model)` and keeps only real
  differences. `sameCapabilities` deliberately ignores `source`: a declaration
  that repeats the catalog's own values is inheritance with extra words.
  `liveSessions` is gone. `restartSessions(ids)` answers
  `{restarted, busy, skipped}`; the busy test (`pendingTurns>0 ||
  queueDepth>0 || clearing`) now lives in `SessionManager`, not in the route,
  and the route recomputes `pending` afterwards.
- **Rules once (6g).** `shared/model-capability.ts` owns
  `declarationIssues(model, declaration)` — at most one issue per entry, first
  field in reading order. `server/profiles.ts` keeps only the policy (load:
  warn and drop; write: 400) and re-exports the vocabulary.
  `src/components/model-capabilities-validation.ts` wraps it as
  `declarationFailures(declarations)`. The card takes an `attempts` counter
  instead of a server-supplied issue list, and derives marks from the draft on
  every render: the mark appears when a save is refused and disappears the
  moment the offending control is corrected. The first offending row opens
  itself (derived, not a `setState` in an effect — a `react-hooks` rule and a
  real reason: the commit that bumps `attempts` already renders it open).
- **State machine (6h).**
  `src/components/model-capabilities-apply.ts`:
  `clean → dirty → saved{changed, pending}`, with `refused` returning to
  `dirty` and `restarted` narrowing `pending` only. One status sentence per
  state, so "Saved — the declaration did not change, so no session fell
  behind" and "Saved — 1 running session still uses the previous declaration"
  can no longer be the same message. The client keeps the `changed` gate on
  `pending` even though the server answers `[]`: a reply that contradicts
  itself must not announce ghosts.
- **UI edges (6h).** Empty `modelList` no longer hides the section (table goes,
  toolbar / JSON / orphans stay); orphan rows get their own grid tracks, print
  the refusal reason under the row, render `(empty id)` with *Add to model
  list* disabled; effort level chips are clickable while inheriting (first
  pick starts an explicit list of one) instead of disabled under a hint
  telling the user to pick one; singular/plural everywhere it is user-visible.

## Alternatives considered

- **Re-project live sessions on save.** Rejected again, for the Phase 5 reason:
  a session's chip and its wire request read the same spawn snapshot; a silent
  re-projection would make the chip claim a capability the in-flight request
  never sends.
- **Queue the restart for a busy session** (apply it when the turn ends).
  Rejected for this phase: `restart()` tears down and respawns the process, and
  doing that behind a running turn is a lifecycle change, not a settings fix.
  Telling the truth (`busy`, still pending, retry available) is the smaller
  change and does not pretend.
- **Keep `liveSessions` and let the client diff** against a previous snapshot.
  Rejected: the client would need to remember the saved map *and* resolve
  capabilities for every running session's model — duplicating server state to
  answer a question the server can answer exactly.
- **Return issues in a 200 and mark them client-side only.** Rejected: the
  server must still refuse (a hand-written `PUT` from curl must not store
  garbage). The client prediction is an optimisation of *when* the mark
  appears, never the authority on *whether* it was stored.
- **A generic form-state library shared with other settings cards.** Rejected:
  one reducer of four events is smaller than the abstraction, and the card's
  unusual fact pattern (a write that does not apply itself) would have to be
  modelled anyway.

## Consequences

- `PUT /profiles/:id` no longer returns `liveSessions`; `ProfileUpdateResult`
  carries `apply?: {changed, pending}`. The Phase 6 note's "receipt is
  `liveSessions`" line and its "section hides when `modelList` is empty" line
  are superseded by this record.
- `POST /profiles/:id/restart-sessions` adds `busy` and `pending`; a busy
  session is no longer reported as restarted, and the card keeps it in the
  banner until it is actually restarted.
- Validation rules have one home. A new reason must be added to
  `CapabilityIssueReason`, to `declarationIssues`, and to the editor's
  `issueText` — three places, one vocabulary, and the compile error points at
  an exhaustive `switch`.
- `activate` still counts busy sessions as `restarted` (it predates this
  contract). Recorded as a follow-up rather than changed here: the two paths
  share `restart()` but not their reporting.
- `ApiError.body` no longer has a consumer on the client. Left in place
  pending a decision; it is a transport shape, not capability code.

## Related

- [Model capability editor (Phase 6)](2026-12-01-model-capability-editor.md)
  — the surface this note fixes; its `liveSessions` story is superseded.
- [Declared model capabilities (Phase 5)](2026-12-01-declared-model-capabilities.md)
  — the spawn-snapshot invariant that makes "pending" necessary at all.
- [Phase 6 plan](../../../../docs/superpowers/plans/2026-12-01-phase6-model-capability-editor.md)
  — "修订：保存 ≠ 生效（6f–6i）" carries the finding-by-finding mapping.
