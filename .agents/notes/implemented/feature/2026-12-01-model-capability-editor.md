# Agent Note: Model capability editor (Phase 6)

Status: implemented

## Problem

Phase 5 made capability a *declared* fact, but declarations were only reachable
by hand-editing `config.json`, and three gaps made even that unreliable:

1. **Not readable.** `GET /profiles`' `toWire()` projected only
   `id/name/authTokenMasked/baseUrl/modelList/recapModel/isActive`,
   while the Settings page read exactly that route. Declarations existed on
   `GET /config/full` and nowhere the editor looked.
2. **Lost on copy.** `POST /profiles` copied `templateSource.modelCapabilities`
   verbatim into the new profile, including keys the new `modelList` does not
   serve — a declaration describing a route the new profile never sends to.
3. **No feedback, and no honest story for live sessions.** `coerceModelCapabilities`
   dropped malformed entries with a log line only, so a typo vanished silently;
   and after a save, live sessions kept their spawn-time answer (correct — Phase 5
   pins the chip to `Session.spawnProfile`) with nothing on screen saying so.

## Decision

A first-class editor: `ModelCapabilitiesSection` in the profile card, backed by
the profile routes.

- **Read path.** `toWire()` projects `modelCapabilities` as a shallow copy, and
  omits the key when unset (no synthesized `{}`). The editor derives display
  values at render time from the draft declarations plus the catalog, so a
  per-field table can show *what inheritance resolves to* — `Inherit (on)` /
  `Inherit (5 levels)` — instead of a blank that reads as "off".
- **Write path is whole-map.** `PUT /profiles/:id` replaces the mapping; `null`
  clears it. `PATCH` per key was rejected: the editor always holds the full map
  for the profile, so a key-wise patch buys nothing and costs a merge rule.
- **Semantic errors are refused at the door.** `describeModelCapabilities(raw)`
  returns `{value, issues}` and `coerceModelCapabilities` became a thin shell
  around it that logs the same warnings, so the read path is unchanged
  (warn-and-drop, never block boot). The write door throws
  `400 {error, issues:[{model, field?, reason, detail?}]}`. The refusal is atomic
  because `queueConfigWrite`'s mutate runs before `writeAtomic` — a rejected save
  leaves the file byte-identical, and a test pins that.
- **Saving does not re-project live sessions.** `PUT` replies with
  `liveSessions` (ids of running sessions whose `spawnProfile.id` matches) and the
  card offers `POST /profiles/:id/restart-sessions`. A silent re-projection would
  break Phase 5's invariant — the chip and the wire gate must read the same object
  — and produce "chip says supported, the request strips it".
  *Superseded 2026-12-01: the receipt is `apply:{changed, pending}` (pending = a
  per-session diff of resolved capabilities) and restart reports
  `{restarted, busy, skipped, pending}`. See
  [Saved and in effect are two different facts](2026-12-01-capability-save-vs-apply.md).*
- **Template copies are filtered** through `declarationsForModelList`, keeping the
  source's declaration order.
- **Orphans are preserved.** Keys outside `modelList` stay legal and are listed
  separately with *Add to model list* / *Remove*.

A `field` dimension on issues exists so the editor can mark the offending control
instead of only the row.

## Alternatives considered

- **Serve the catalog over the wire** (a `GET /model-capabilities/catalog`
  endpoint). Rejected: `shared/model-capability` is a compile-time constant that
  `src` already imports at runtime elsewhere; an endpoint would add a round trip,
  a client cache-invalidation problem, and a second source of truth for
  "what will this chip show".
- **Return warnings with a 200 and save anyway.** This is the "silently dropped
  typo, now with a receipt" pattern: the declaration the user typed is not the
  declaration on disk, and the difference is invisible until a chip disappears.
  DSH's lesson is that a resolver-invalid entry should stay in front of the user
  (`duplicate catalog model` is stored and flagged until fixed).
- **Auto re-project live sessions on save.** See above: it would make the chip
  and the wire disagree for exactly the window the user is watching.
- **Event-driven refresh (`llm/models-updated`-style).** Our declaration edits are
  deliberate and infrequent, and `config.json` edits by hand already require a
  reload; an event bus would add a second invalidation path for a case that the
  400/liveSessions receipt already covers.
- **Per-field segmented reuse of `.segmented`.** The `.segmented` /
  `.segmented-btn` rules exist only in `src/styles/messages.css` and no TSX uses
  them; borrowing dead CSS would couple the settings card to a stylesheet it
  never loads. The editor ships `.settings-cap-seg` in `utilities.css`.
- **A `Copy catalog values` button** (copy the shipped table into the profile).
  It would let a user materialize values that are already the default, making the
  file longer and the inheritance invisible. `Restore defaults` (write `null`) is
  the operation that actually matches the mental model.

## Consequences

- Phase 5's note line "editing declarations is config-file only; there is no
  Settings editor" is superseded by this record.
- `PUT /profiles/:id` responses changed from `{ok:true}` to
  `{ok:true, profile, liveSessions}`; `useProfiles.update` now returns
  `ProfileUpdateResult` and callers that ignore the result still typecheck.
  *The receipt is now `{ok, profile?, apply:{changed, pending}}` — see
  [Saved and in effect are two different facts](2026-12-01-capability-save-vs-apply.md).*
- An open editor plus a hand edit of `config.json` means the next save replaces
  the whole declaration map for that profile (other fields untouched). Documented
  in `CONFIG.md`.
- Restarting from the card uses the same `sm.restart` loop as `activate`; a
  session that refuses lands in `skipped` and the request still succeeds.
  *Superseded 2026-12-01: a busy session lands in `busy` and stays in `pending`
  instead of being counted as restarted.*
- ~~The section hides entirely when `modelList` is empty~~ — superseded
  2026-12-01: the table goes away, the toolbar, the JSON door and the orphan
  block stay, so a declaration for an unserved id is still visible and removable.

## Related

- [Declared model capabilities (Phase 5)](2026-12-01-declared-model-capabilities.md)
  — the resolution rules and the spawn-snapshot invariant this editor exposes.
- [Phase 6 plan](../../../../docs/superpowers/plans/2026-12-01-phase6-model-capability-editor.md)
  — the staged plan, including the DSH comparison.
- [Per-model reasoning levels in model settings](2026-12-18-reasoning-effort-model-settings.md)
  — replaces the five effort chips with the opaque reasoning-levels editor.
