# Agent Note: Tokenless setup-required — reads stay, writes point at setup

Status: implemented

## Problem

The [native-only provider removal](../architecture/2026-11-30-native-only-provider-removal.md)
must never leave a tokenless user facing a wall of dead sessions. Reads are
already credential-independent (dormant history pages from disk). The gap:
a native session whose API key is absent (removed mid-session, or Phase 4's
deletion leaving no claude fallback) failed deep in the API call with a raw
401, not an early actionable signal. Phase 3c makes the refusal early,
distinguishable, and mapped to the established setup surface.

## Decision

### Server — one turn gate, profile-aware

`assertNativeCredential(provider, profileId)` throws `HttpError(412,
'setup-required: …')` when the resolved provider is native and the session's
effective profile has no `authToken`. The credential fact is
`effectiveProfileFor(profileId).authToken` — the SAME resolution the spawn
funnel uses, so a profile-pinned session is judged by its own credential,
not the active profile's (a global-token check would falsely 412 a
profile-pinned session, or pass one whose pinned profile is empty).

**The gate lives at the native credential boundary, not the manager.**
`native-provider.ts`'s `credentials()` closure — the credential the turn will
ACTUALLY use (the spawn-captured profile) — throws the setup-required refusal
when it resolves no token. This is the authoritative point: a manager-side
proxy (current config / active profile) is wrong because a live turn runs on
its spawn-captured profile, and it breaks the credential-less test seam
(scripted-stream sessions never reach `credentials()`). The earlier
manager-gate attempt (send/exec/resume entries) was REVERTED after review
caught both defects.

Consequences of the boundary placement:

- A native session opens credential-less (dormant browsing, reads work); the
  first real TURN surfaces the refusal through the session error frame. No
  spawn door gates (create/fork/side-chat/resume all spawn freely).
- **adopt-on-resume** requires the session's OWN profile to carry a token
  (`nativeHasCredential`, mirroring `opts.profile ?? (hasProfiles ?
  activeProfile() : fallbackProfile())` — the legacy `config.authToken` path
  included) — adopting a claude session pinned to a tokenless profile would
  flip it to native and strand it, abandoning the CLI auth that worked.

The wire contract (status + message prefix + matcher) lives in
`shared/setup-required.ts` — one definition for the server refusal, the
scheduled-send classifier, and the client mapping.

### Scheduled sends — recoverable, deferred

`setup-required` (412) joins `REBUILD_REQUIRED` / transient-teardown in the
scheduled-send deferral class: configuring a key restores the session, so
the payload is kept and retried, never dropped as terminal `failed`.

### Client — one decoupled signal

`src/setup-required.ts`: `notifySetupRequired()` dispatches a
`crw:setup-required` window event; `setupRequiredDisplay(msg)` is the single
shared mapper (returns the actionable line + notifies, or null). App listens
once and re-fetches config with `markConfigStale()` + `fetchConfig({force})`
(the setup-completion idiom — a warm cache would otherwise return the stale
`configured:true` body and never flip), through the single
`applyConfigResponse` copy, rendering the established `SetupPage` when
unconfigured. Catch sites (resumeSession, sidebar-drop, group activation,
Chat send/exec) use the one mapper — a single line each, no duplicated
branches. **The primary path for the boundary refusal is the turn error
frame**: `useSessionStreamError` watches the session `error` field, signals
the gate on a setup-required error, and projects the actionable line into the
error banner. Reads stay on disk; configuring restores the session.

### Coercion stays 'claude' until Phase 4

The load coercion of a provider-less legacy meta stays `'claude'` — those
metas predate native and ARE claude sessions; adopt-on-resume keys on the
literal. An earlier attempt to coerce to undefined (let the effective
default resolve) was REVERTED after review: under a token it resolved legacy
metas to native, skipped adoption, failed the native transcript probe and
marked the session terminated despite its intact CLI transcript. The
stale-meta remap belongs to Phase 4, where the claude provider is deleted
and the remap target exists.

## Alternatives considered

- **Coerce missing provider to undefined now.** Rejected (review-caught
  regression): strands legacy claude transcripts under a token. Phase 4 owns
  the remap.
- **Gate at the native provider's createSession.** Rejected: native sessions
  must be creatable credential-less (browsing, tests); the credential is a
  turn-time need. The dispatch gate is the correct boundary.
- **Gate sprinkled at send/sendContent only.** Rejected (review): exec-share
  and the other turn doors bypassed it; the single dispatch point covers all.
- **Global-token credential check.** Rejected (review): profile-pinned
  sessions need their own profile's credential.
- **Per-caller config re-fetch.** Rejected: duplicated across resume/send/
  drop/group callers; one window event + one App listener is uniform.
- **A new dismissible setup modal (DSH shape).** Rejected: CRW's established
  unconfigured surface is SetupPage; reusing it via the existing
  `isConfigured` gate avoids a parallel modal system.

## Consequences

A tokenless native turn/resume now fails early with an actionable signal
mapped to the established setup surface, instead of a raw mid-turn 401;
scheduled payloads survive the credential gap. What this knowingly leaves:

- **The full cutover is Phase 4's.** While the claude provider exists, a
  tokenless CLAUDE session still rides claude (no setup gate) — correct.
  Phase 4's deletion makes native the only provider, at which point every
  tokenless resume/send hits this gate; the stale-claude-meta remap lands
  there too (the coercion stays 'claude' until then).
- **SetupPage is a gate, not a dismissible modal** (the DSH shape differs):
  CRW reuses its established unconfigured surface rather than a parallel
  modal. Reads remain on disk; configuring restores the session.
- The credential fact mirrors `GET /config` configured (active-profile
  authToken via `effectiveProfileFor`); the app's first-run gate also reads
  `hasAnyConfiguredProfile` so a tokenless active profile does not re-enter
  SetupPage while another profile still carries a token (profile switches stay
  in the app shell). Only when NO profile has a token is SetupPage the gate;
  tokenless turns still surface the setup-required banner.

Known limitations (follow-ups, not silent gaps):

- **Profile-scoped signal**: a session pinned to a tokenless profile while
  the ACTIVE profile has a token refuses, but the global config re-fetch
  reports `configured:true`, so SetupPage does not render — the banner is
  actionable ("configure one") but there is no profile-scoped setup surface
  yet. The signal needs session/profile scope to close this.
- **Scheduled sends**: the deferral classifier catches a SYNCHRONOUS
  setup-required refusal; the boundary refusal is turn-time (async), so a
  scheduled send enqueues and its turn errors later rather than deferring at
  the ticker. Wiring the turn-error outcome back into the schedule record is
  the follow-up.
- **Deferred-send chip wording**: a setup-required deferred send renders the
  generic "Waiting for transcript rebuild" chip; the record carries no
  deferral reason to distinguish the credential case.

The key-rotation defect of the earlier manager-proxy attempt is RESOLVED by
the boundary placement: `credentials()` reads the spawn-captured profile —
the exact credential the turn sends — so there is no proxy/current-config
mismatch.

## Testing

`session-manager.test.ts` "setup-required": tokenless native resume → 412;
tokenless claude resume still rides claude; live native send after token
removal → 412. `persistence.test.ts`: legacy provider-less meta coerces to
claude. Full manager/persistence/scheduled/App-default suites pass; typecheck
and lint green.

## Related

- [Native-only provider removal](../architecture/2026-11-30-native-only-provider-removal.md)
  — Phase 3c of the plan; Phase 4 activates the full tokenless cutover.
- [Lazy adopt-on-resume](2026-11-30-native-adopt-on-resume.md) — Phase 3b;
  the adoption gate interplay (adoption never creates a setup refusal).
- [Auth-aware native default flip](2026-11-27-native-default-flip.md) — the
  auth fact and zero-migration stance this builds on.