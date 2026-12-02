# Transcript importer contributions — design

Date: 2026-12-02
Status: T0 host pipeline implemented (registry, validator, publisher, API); T1 Claude adoption bundled plugin implemented (ctx.transcripts, default install, registry auto-adopt). Picker UI implemented (plugin rows/grouping, confirmation, typed refusal, diagnostics). Plugin Center importer diagnostics implemented (latest scan failure per importer surfaced through contributions.diagnostics). Phase B compatibility cleanup implemented (legacy converter, compat wrappers and their tests removed; host availability probe moved to native-availability).
Related:
- `2026-12-01-plugin-center-design.md` Phase 4 (Claude adoption pilot)
- `2026-12-02-session-contribution-sources-design.md` (session content sources)

## Problem

The Claude marketplace adapter now owns session **content** injection: skills,
commands, agents, hooks and MCP servers. Transcript history is a different
problem:

- It is a one-time read of an external file, not a per-spawn payload.
- It must be converted, validated, and published as a native v3 log; a partial
  or lossy result is worse than no result.
- The source file must stay byte-identical.
- A malformed transcript must refuse as a whole, never produce half a session.

Today `server/providers/native-adopt.ts` already implements the Claude
conversion and `session-manager` calls the Claude compat seam on resume. That
works, but it is core code with a hardcoded Claude path. The plugin center
design calls for a `transcriptImporters` contribution point so the CLI-format
part can live in a bundled Claude adoption plugin, and so another source
(Codex, DSH, a team archive) can use the same host pipeline later.

## Decision

1. **Do not add a sixth session-contribution kind.** The five kinds are
   model-facing content merged by `compose.ts`. Transcript import has different
   lifecycle, write authority, and refusal semantics. Represent it as a
   separate contribution point.
2. **The Claude adoption plugin is not the Claude marketplace adapter.** They
   share a low-level `claude-cli` reader, but have separate enable switches:
   disabling marketplace contributions must not delete history import, and
   disabling adoption must not remove installed plugin content.
3. **The plugin owns format I/O; the host owns validation and publication.**
   A plugin may locate and parse its own format, but it returns a proposal. The
   host validates every proposed event and writes the native log. A plugin
   never writes a session log and never chooses a path outside its declared
   roots.
4. **Import is explicit and one-way by default.** A source is read once, a
   native successor is published, and the source is never rewritten. Re-import
   refuses when a complete successor already exists; a torn successor may be
   replaced only from the intact source.

## Contract

### Manifest

Extend `PluginTranscriptImporterContribution` with two required fields:

```ts
export interface PluginTranscriptImporterContribution {
  id: string                    // qualified to <pluginId>.<localId>
  title: string                 // resume-picker row label
  description?: string
  icon?: PluginHostIconId
  when?: string
  order?: number
  /** Diagnostic/format identity, e.g. `claude-cli`. */
  format: string
  /** Host-resolved roots this importer may enumerate; never absolute paths. */
  roots: TranscriptRootId[]
  /** Opt in to the legacy-meta adopt-on-resume path. Default false. */
  adoptOnResume?: boolean
}
```

`TranscriptRootId` is a closed catalog at first (`claude.projects`), not a
plugin-supplied path. A third-party plugin cannot add a root id; a later
`user.directory` grant is a separate permission/consent design.

The validator rejects an importer with an unknown root, duplicate qualified id,
empty `format`, or `adoptOnResume` without both transcript permissions.

### Runtime

`PluginCtx` gains a `transcripts` service, backed by the same permission
checker as the other host services:

```ts
interface PluginTranscriptsService {
  register(localId: string, handler: PluginTranscriptImporterHandler): void
}

interface PluginTranscriptImporterHandler {
  /** List candidates under the roots declared for this importer. The host
   *  supplies a bounded IO object; return `ref` values it issued. */
  scan(io: TranscriptIO): Promise<TranscriptCandidate[]>
  /** Optional fast path for adopt-on-resume: resolve one known external id
   *  without scanning the whole root. Fall back to `scan` + match if absent. */
  lookup?(sourceId: string, io: TranscriptIO): Promise<TranscriptCandidate | null>
  /** Read + convert one candidate. The host calls this only after a fresh
   *  stat check and only for the importer that issued the ref. */
  convert(candidate: TranscriptCandidate, io: TranscriptIO): Promise<TranscriptProposal>
}

interface TranscriptIO {
  walk(root: TranscriptRootId, opts?: { maxDepth?: number; maxFiles?: number }): Promise<TranscriptFileInfo[]>
  read(file: TranscriptFileInfo, opts?: { maxBytes?: number }): Promise<string>
}

interface TranscriptFileInfo {
  /** Host-issued opaque handle; the only value accepted by `read`. */
  ref: string
  /** Root-relative display path, never an absolute path. */
  relPath: string
  size: number
  mtimeMs: number
}

interface TranscriptCandidate {
  /** Copied from a `TranscriptFileInfo` issued by this importer's `walk`. */
  ref: string
  /** External session id; host requires a safe id and an unused target. */
  sourceId: string
  title?: string
  cwd: string
  updatedAt: number
  preview?: string
  bytes: number
  mtimeMs: number
}

type TranscriptProposal =
  | { ok: true; events: TranscriptEvent[]; warnings?: string[] }
  | { ok: false; reason: string; index?: number }
```

`TranscriptEvent` is the neutral v3 event payload exported by
`@claude-react-web/plugin-api`, without `seq` or a session header. It is the
plugin-facing projection of `NativeNeutralEventInput`; the host still owns the
authoritative validator.

`register` ids must match a manifest-declared importer for the same plugin;
a second registration is rejected. Deactivation removes the handler and its
issued refs.

### Host registry

`server/transcript-importers/registry.ts`:

```ts
interface TranscriptImporterEntry {
  id: string                    // qualified
  pluginId: string
  format: string
  roots: TranscriptRootId[]
  adoptOnResume: boolean
  handler: PluginTranscriptImporterHandler
}

class TranscriptImporterRegistry {
  register(entry: TranscriptImporterEntry): () => void
  setActive(pluginId: string, active: boolean): void
  list(): TranscriptImporterEntry[]
  scan(query: { cwd?: string }): Promise<TranscriptCandidateView[]>
  import(input: { importerId: string; ref: string }): Promise<ImportResult>
  adoptOnResume(meta: SessionMeta): Promise<SessionMeta>
}
```

The registry owns the scan snapshot: `ref -> { importerId, file, bytes, mtimeMs,
sourceId }`. `import` accepts only a ref from the same importer and re-stats it
before conversion. No path comes from the client.

## Import lifecycle

1. **Scan.** The picker calls `GET /api/sessions/importable`. For each active
   importer, the host calls `scan(io)` with a per-importer timeout (5 s) and
   row cap (500). Failures are contained per importer and returned as
   diagnostics, never as an empty successful list.
2. **Select.** The client sees `{ importerId, ref, title, cwd, updatedAt,
   preview }`. The opaque `ref` is the only handle.
3. **Convert.** `POST /api/sessions/import` calls `handler.convert`. The host
   re-stats the file, refuses if it changed, and enforces a byte cap before
   `read`.
4. **Validate.** The host validates the proposal:
   - `events` must contain only history-bearing types: `user/message`,
     `assistant/message`, `tool/result`, `session/compact`.
   - No `session/header`, no `seq`, no approval/permission/session-control
     events.
   - Every event is schema-validated by serializing and re-parsing it with the
     v3 format parser; content blocks, parent ids, usage and timestamps must
     survive the round trip.
   - Event count and total bytes are capped; the whole proposal is refused on
     the first violation.
5. **Publish.** Extract the atomic publication from
   `adoptClaudeSessionToNative` into a host-owned publisher:
   - write `<log>.importing` as a sibling;
   - fsync the write handle;
   - refuse to overwrite a complete existing log;
   - rename temp -> final only after all events validate;
   - on any failure, unlink the temp file; the source is untouched.
6. **Commit meta.** Upsert the native session meta with the source id, cwd,
   title and timestamps. Emit the normal sessions-changed event so the picker
   and sidebar refresh.
7. **Resume/fork.** `adoptOnResume` importers participate before provider
   selection, using `lookup` (or `scan` + match when `lookup` is absent) and
   then the same convert/validate/publish path. If no active importer claims
   the meta, the session is left untouched.

## Identity and idempotency

- The target session id is the candidate's `sourceId`, not a new id. It must
  pass `isSafeSessionId`; if a native log or a different meta already exists,
  the import refuses. Never silently suffix or overwrite.
- A complete native log for the same source id is `alreadyImported`; a torn log
  is replaced only after the source passes conversion again.
- Imported history is not replayed as commands, skills, agents, hooks or MCP
  servers. It writes events, not contributions.
- Re-import does not append to an existing native log. A future merge/append
  feature is out of scope.

## Permissions and trust

Two new permissions, split by impact:

- `sessions.transcript.read` — enumerate and read files under declared roots.
  This is a privacy grant: transcripts contain prompts, code and tool output.
- `sessions.transcript.import` — publish a native successor from imported
  events. This is a history-integrity grant.

Registration requires both for an importer. Missing either rejects the
registration with a typed error; scan/import re-check per call.

Trust tiers:

- **first-party/bundled** (Claude adoption) — enabled by default, user can
  disable; declared roots only.
- **third-party** — not enabled in the first implementation. Later requires an
  explicit per-importer consent screen with a dry-run preview (row count,
  first/last timestamps, refusal reason if any), and never auto-adopts on
  resume.

The in-process runtime is not a sandbox. This permission model is consent UX
and host-API gating, not a claim that a malicious in-process plugin cannot read
the disk.

## API and UI

- `GET /api/sessions/importable?dir=` — aggregated plugin rows, grouped by
  `importerId`; `{ sessions, diagnostics }`.
- `POST /api/sessions/import` — `{ importerId, ref }`; returns `{ session }`
  or a typed refusal `{ reason, index? }`.
- The resume picker renders an "Import from plugins" section above/below the
  native rows. Imported rows show importer title, cwd, updated time and a
  preview; the import button opens a confirmation with source facts.
- A disabled importer contributes no rows and no auto-adoption. Already
  imported native logs remain untouched.
- Plugin Center shows importer diagnostics (root unavailable, malformed
  manifest, registration failure) on the plugin card.

## Migration plan

**T0 — host-only registry, existing Claude converter as first adapter.**

Add the shared types, registry, validator, publisher extraction and tests.
Register a host-owned `claude-cli` adapter that wraps the existing
`history-reader` CLI branch + `convertCliTranscript` + atomic publication.
No plugin runtime yet; the picker can already list/import through the new
endpoint. Exit gate: Claude fixture parity, refusal/no-write tests, and
disabled-adapter behavior.

Implemented in T0:
- `shared/transcript-importers.ts` — wire contract (`ImportableTranscript`,
  `TranscriptImportResponse`).
- `server/transcript-importers/{types,registry,validate,publish,claude-cli}.ts`
  — host adapter contract, opaque-ref registry, v3 event validator, atomic
  publisher, and the in-tree Claude CLI adapter.
- `SessionManager.listImportableTranscripts()` / `importTranscript()`;
  `GET /sessions/importable` and `POST /sessions/import`.
- `adoptClaudeSessionToNative` now shares the extracted publisher and the
  exported `readClaudeTranscriptFile` path; behavior and tests are unchanged.
- Auto-adopt is still on the legacy direct call in T0; T1 removes it.

**T1 — Claude adoption bundled plugin.**

Create `plugins/claude-adoption` with a manifest-declared importer and a server
service that uses `ctx.transcripts` only. Move the CLI-format scanning and
conversion into the plugin package; the host keeps validation/publication.
Delete the host-owned adapter registration and the direct
`adoptClaudeCompatMetaIfPossible` call. Exit gate: same picker rows, same
converted events, plugin disable stops rows/adoption, imported logs survive.

Implemented in T1:

- `plugins/claude-adoption` is a bundled, default-installed server-only v2
  plugin. Its manifest declares `format: claude-cli`,
  `roots: ['claude.projects']` and `adoptOnResume: true`; it requests only
  `sessions.transcript.read` and `sessions.transcript.import`.
- The plugin owns `scan` / `lookup` / `convert` and the Claude JSONL mapping.
  The host `createTranscriptIO` exposes root-relative files and opaque refs
  only; `createPluginTranscriptAdapter` resolves refs, filters by cwd, and
  keeps host bytes/mtime for the registry stat fence.
- `ctx.transcripts.register(localId, handler)` is manifest-gated and leased to
  the plugin runtime; deactivate/uninstall disposes the registry adapter.
- `SessionManager` no longer registers a host Claude adapter. Auto-adopt asks
  `TranscriptImporterRegistry.adopt(sourceId)` for active `adoptOnResume`
  importers, then publishes and flips meta as before.
- `app-plugin-manager` installs the bundled plugin on first boot and writes
  `<stateDir>/app-plugins/default-installed.json`; a later user uninstall is
  durable and is not undone by restart. Missing marketplace data does not
  tombstone the default.
- The old `server/transcript-importers/claude-cli.ts` adapter and its test are
  removed. Phase B removed the legacy `native-adopt` converter, the
  `claude-compat` transcript-adoption wrappers and their old tests; the host
  availability probe now lives in `server/providers/native-availability.ts`.

**T2 — third-party importer consent.**

User-authorized root grants, dry-run preview, per-importer enable/disable,
and trust enforcement. Not needed for the Claude pilot.

## Tests

1. Manifest validation: missing roots/format, unknown root, duplicate id,
   adoptOnResume without permissions.
2. Registry: register/deactivate, duplicate handler, active filter, scan
   timeout and per-importer error containment.
3. Opaque refs: forged ref, ref from another importer, stale ref after rescan,
   path traversal and symlink escape.
4. Refusal: unknown event, malformed block, wrong seq/header, oversized source;
   no final log, no temp file, source byte-identical.
5. Publication: complete existing log -> already imported; torn log replaced;
   crash leaves only `.importing`.
6. Identity: unsafe source id, collision with native log/meta, duplicate
   concurrent import under the manager op lock.
7. Parity: Claude fixtures produce byte-identical event sequences before and
   after D1; resume/fork still adopt.
8. Plugin disable: rows disappear, auto-adopt stops, already imported logs
   still open.
9. Permissions: registration and per-call denial.
10. UI/API: grouping, diagnostics, confirm flow, typed refusal rendering.

## Risks

- **Extraction regression.** Moving the Claude parser into a plugin can change
  event order or identity. Keep the existing golden tests and compare
  serialized logs, not just event counts.
- **Forged history.** A malicious importer can fabricate user/assistant turns.
  First-party-only is the mitigation; third-party needs preview/consent.
- **Root creep.** A generic "read any directory" root would turn a consent
  prompt into disk access. Keep the closed root catalog until a dedicated
  user-directory grant exists.
- **Duplicate rows.** Native and importable rows can represent the same
  session; dedupe by source id and prefer the native row.
- **Disabled importer stranding.** Unconverted CLI sessions disappear when the
  adoption plugin is disabled. Document it; do not fall back to core silently.
