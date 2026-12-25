# Agent Note: Read-only auto-memory audit surface

Status: implemented

## Problem

The auto-memory store is model-owned: the model writes `MEMORY.md` and topic
files, dream consolidates them, and the user never sees the result. The
session Settings → Memory panel could only toggle the feature and set a
directory — it showed no file names, no index stats and no way to read a
memory. The 2026-12-03 design review called this out (§13.2): an
un-auditable learned-memory store cannot be trusted or corrected.

## Decision

Superseded by [auto-memory as a bundled App Plugin](../architecture/2026-12-18-auto-memory-as-plugin.md): the audit list now lives on the bundled `memory` App Plugin's `session.side` page (`plugins/memory/`), over a `sessionRpc` command rather than host `/sessions/:id/memory` routes.

A strictly read-only projection across the existing layers — no new write
path, no new event, no settings mirroring:

- **Wire + port shape** in `shared/memory-store.ts` (`MemoryFileEntry`,
  `MemoryStoreIndex`, `MemoryStoreSnapshot`, `MemoryStoreResponse`,
  `MemoryFileResponse`), reused by the host port and the REST routes.
- **Host port** (`NativeAutoMemoryPort.readStore`, `readMemoryFile(path,
  limit?, maxLines?)`): the index stats come from ONE bounded 25 KB / 200-line
  read, so `lines`/`truncated` describe what the model would see. The file
  list is one level under each root (the read resolves by bare filename) and
  skips symlinked entries; every row's realpath must stay inside its root.
- **File read guard**: `assertInsideRoot` compares the file's realpath to its
  own directory's realpath (win32 case-folded), so a symlink escaping the
  memory dir is a 400 before any bytes return. `bytes` is the REAL file size,
  letting a 64 KiB audit preview report the full size.
- **Core handle** (`getMemoryStore`, `readMemoryFileAudit`): bare-filename
  grammar `^[^/\\\0]+\.md$` re-checked in the core (a path shape is a 400, not
  a probe); an absent file is null. No fs in the neutral core.
- **Manager + routes**: `GET /sessions/:id/memory` and
  `GET /sessions/:id/memory/file`; unknown id 404, no live handle /
  unsupported provider → `available:false`. The file route decodes the name
  ONCE before validating, so `%2F` cannot smuggle a separator past the
  grammar.
- **UI**: `MemoryStoreList` + `MemoryFileDialog` under the Memory controls —
  index summary, both roots, source/type badges, size and relative mtime;
  a bounded `<pre>` preview; an explicit "memory is off, existing files are
  still listed" state.

## Alternatives considered

- **Expose only a CLI command:** keeps the server surface small but the desktop
  user cannot inspect the store without a terminal, which is where trust broke
  down.
- **A full file editor:** would make the UI a second writer next to the model's
  Write tool and dream, creating ownership conflicts; a read-only preview plus
  the existing model path keeps one writer.
- **Mirroring the store into a database for querying:** adds persistence,
  migration and staleness for data that is small and already on disk.
- **Listing nested files recursively:** the read contract resolves by bare
  filename, so advertising paths the read cannot open would be a dead end.

## Consequences

- The user can see index stats, both roots and topic files, and read a bounded
  preview; correction still happens through the model, not the panel.
- The list is one level deep and skips symlinks, so exotic layouts stay
  invisible until the read contract changes.
- Every settings write triggers a re-read, but model-written files only appear
  on the next manual open/refresh — an accepted freshness limit, unlike the
  index snapshot used by the prompt.
- Purely additive route/port/UI surface: rollback is deleting the routes and
  components; no write path or persisted shape changed.

## Files

- `shared/memory-store.ts` (new)
- `server/providers/native/ports.ts`, `native/core-contract.ts`,
  `native/native-session.ts`, `native-host-auto-memory.ts`,
  `native-host-frame-adapter.ts`, `native-host-adapters.ts`,
  `server/providers/types.ts`, `server/session-manager.ts`,
  `server/routes/sessions.ts`
- `src/components/settings/MemoryStoreList.tsx`,
  `src/components/settings/MemoryFileDialog.tsx`,
  `src/components/SettingsPanel.tsx`, `src/styles/messages.css`

## Verification

- `server/providers/native-host-auto-memory.test.ts` — index stats, both
  roots, own-first order, nested exclusion, oversized index, 64 KiB audit
  limit, escaping-symlink refusal.
- `server/routes/sessions-memory.test.ts` — GET pass-through, unavailable
  reasons, name grammar (encoded separators included), 404.
- `src/components/settings/MemoryStoreList.test.tsx` — index line, both
  sources, preview dialog, dormant reason, memory-off note, no fetch when
  unsupported.
- `server/providers/native/e2e-memory.test.ts` — through the REAL manager +
  broker + port: the list reflects a file written after the seed, a bare-name
  read returns bytes, and a path-shaped name is refused.
- The full `native-session.test.ts` (298) stays green; `SettingsPanel` suites
  (81) stay green.
