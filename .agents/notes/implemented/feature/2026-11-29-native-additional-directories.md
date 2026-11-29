# Agent Note: Native additional working directories (`--add-dir` parity)

Status: implemented

## Problem

`Options.additionalDirectories` (CLI `--add-dir`) was only honored by the Claude CLI provider —
it passed the raw create-time list straight to the SDK. Native had no notion of it:

- `resolveAgainstCwd` refused every path outside `cwd` (plus the auto-memory roots), so a session
  created with additional directories silently could not read or write them.
- The permission broker's acceptEdits / auto fast paths treated those paths as out-of-scope,
  so even an approved-looking edit prompted again.
- Nothing persisted the intent: the create-body list existed only in the first spawn's
  `Options`, so a restart / `/clear` / fork lost it (for BOTH providers — a pre-existing bug on
  the CLI side too).

The dialog has shipped the field ("Additional directories (comma-separated)") since the
beginning, so this was a silently dead control on native sessions and a non-durable one on
Claude sessions.

## Decision

### One normalizer, one payload

`server/additional-directories.ts` owns the translation from the untrusted body value to
absolute, deduped paths: a non-array (or one that reduces to nothing) is `undefined` = "no extra
directories", a leading `~` expands to the home directory, relative entries resolve against the
session cwd, existence is NOT checked (a directory the user plans to create must stay addressable).

`spawn()` normalizes once on the `sdkOptions` payload every provider receives, so the CLI's
`--add-dir` argv and the native roots can never disagree. `snapshotMeta` normalizes the persisted
copy and `coerceMeta` re-normalizes on disk load (the file is editable).

### Persistence and carry paths

- `SessionMeta.additionalDirectories?: string[]` (persisted, normalized).
- Live `Session.additionalDirectories` — what the permission broker reads; written by
  `writeStore` so a restart keeps it.
- `baseSpawnOptions` carries it for resume / respawnFresh / fork / `/clear`; `buildResumeOpts`
  carries it for `respawnInPlace` (autoResume, crash recovery, restart). Same-id spawn prefers
  the persisted list over the snapshot, so a recreate chain cannot clobber the stored intent.

### Native tool containment

`ToolContext.memoryRoots` became `extraRoots` — the same shape, now fed by TWO sources:
the user's additional working directories (write+read) and the validated auto-memory roots
(own writable, own+claude readable). Read / Write / Edit / NotebookEdit / Glob / Grep / LS all
resolve through it. It only widens the allowed set: the realpath escape check on the
Edit/Read chain, the `..` traversal rejection and the sensitive-path guard are unchanged.

Nested (Agent/Task) runs inherit the additional directories but NOT the auto-memory store —
memory upkeep stays a main-thread concern, matching the pre-existing "nested tools are
cwd-contained" rule. The dream runner keeps only its own memory roots and never touches the
workspace.

### Permission broker

acceptEdits and the auto-mode fast path count additional directories as in-scope for edit tools,
`Bash`/`PowerShell` filesystem commands. The sensitive-path check now inspects the path relative
to the root that CONTAINS it, so `.git/`, `.claude/`, shell configs inside an additional
directory still prompt (bypass mode included).

## Alternatives considered

- **Let the native provider read the create body directly.** Rejected: `spawn()` is the only place
  every spawn path projects meta through, and normalizing on `sdkOptions` there keeps the CLI argv
  and the native roots byte-identical (a repeated path must not become a duplicate `--add-dir`).
- **Add `additionalDirectories` to `SessionInfo` and make it live-editable.** Rejected for now:
  the SDK key is spawn-only, so an edit would mean a re-spawn for parity no worse than restart,
  and nothing in the UI would read it. The create dialog is the product surface.
- **Give subagents the auto-memory roots too, for uniformity.** Rejected: a subagent's job never
  includes memory upkeep, and the prompt deliberately omits the memory section there — granting
  the roots would let a nested run write a directory its own prompt calls unreachable.
- **Move sensitive-path inspection entirely to absolute paths.** Rejected: `.git/` protection is
  defined on path SEGMENTS relative to a working root; keeping the containing-root relative view
  preserves the existing semantics inside cwd and extends them to the new roots.

## Consequences

- Both providers now behave the same for `--add-dir` paths, including after restart / `/clear` /
  fork.
- Spawn-time only: there is no live add/remove and the list is not on `SessionInfo`, so the UI
  shows it only in the create dialog. Extending it later means re-spawning (the SDK key is
  spawn-only), not a new control method.
- A Side Chat does not inherit the parent's additional directories (it builds its own create
  body).
- Tool descriptions now mention "an absolute path inside an additional working directory"; there
  is no environment-block listing of them (the CLI env info does not list them either).

## Verification

- `server/additional-directories.test.ts` — normalization rules.
- `server/providers/native/tools/write-edit.test.ts` — Write/Read/Edit inside an extra root;
  `..` escape rejected.
- `server/providers/native/tools/glob-ls.test.ts`, `grep.test.ts` — search tools accept an
  extra root, refuse a path outside every root.
- `server/permission-broker.test.ts` — acceptEdits auto-approves inside an extra root, still
  prompts outside all roots, keeps the `.git` guard inside an extra root.
- `server/persistence.test.ts` — meta round-trip normalizes relative entries.
- `server/session-manager.test.ts` — create forwards + persists + live Session; `/clear` respawn
  re-applies.
- `server/providers/native/e2e-tools.test.ts` — through SessionManager: a scripted `Write` into
  an additional directory succeeds; without the field the same call is an `escapes` error.
- `npm run typecheck`, `npm run lint` (0 errors), `npm test`.
