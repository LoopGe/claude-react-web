# Agent Note: Real-path fence for the file tools (F1)

Status: implemented

## Problem

`Write` and `NotebookEdit` resolved their target with a purely LEXICAL prefix
check (`resolveAgainstCwd`): a directory symlink or NTFS junction inside the
workspace (`cwd/link -> anywhere`) passed the check and the subsequent
`writeFile` followed it. `Glob` / `Grep` / `LS` used the same lexical check for
their search root. On Windows the check was also case-sensitive, so a
differently-cased but valid path could be rejected. `Read`/`Edit` already had a
realpath fence (`resolveNativeReadTarget`); the write/search family did not.

## Decision

Add `server/providers/native/path-fence.ts`:

- `resolveWritableTarget(cwd, path, writableRoots)` — lexical root check,
  then canonicalize the deepest existing ancestor (or the existing target),
  append the not-yet-existing tail, and require the result to stay under a
  canonicalized allowed root. A broken symlink on the existing chain fails
  closed (its destination is unprovable).
- `resolveReadRoot(cwd, path, readableRoots, missingMessage)` — the same
  lexical + realpath containment for an EXISTING search root.
- `isPathInside` — shared prefix containment that folds case and strips the
  `\\?\` namespace on Windows. `file-read.ts` and the lexical check now use
  the same helper, so Read/Edit and the write/search family cannot drift.
- `Write` and `NotebookEdit` call `resolveWritableTarget` before any
  `mkdir`/`writeFile`. `Glob`/`Grep`/`LS` call `resolveReadRoot` before stat /
  walk. `Edit`/`Read` keep `resolveNativeReadTarget` (already realpath).
- Glob/Grep compute result paths relative to the CANONICAL cwd, and LS reports
  the canonical root, so a short 8.3 cwd (`GEZELI~1`) and the realpath root
  (`Ge Zelin`) cannot produce `..\..\..` display paths.
- F1 is always on; it is not gated by `sandbox.mode`.

## Alternatives considered

- **Realpath only the final target.** Rejected: a new file does not exist, and
  realpath on the missing tail fails; the deepest-ancestor walk is the only
  way to judge a create.
- **Reject every symlink/junction.** Rejected: a link that stays inside the
  workspace is a legitimate user setup; resolve it and judge the real target.
- **Rely on the S3 process sandbox.** Rejected: S3 confines child processes,
  not the in-process `fs` calls of the file tools; F1 is the file-effect fence
  the plan calls "the reliable half".
- **Keep the Windows check case-sensitive.** Rejected: it rejects valid
  spellings and is inconsistent with the existing read fence.

## Consequences

Symlinks/junctions that escape fail before anything is created or mutated;
links that stay inside continue to work. The known check-to-write TOCTOU
window remains (the same documented limit as DSH's fs-sandbox); F1 is
containment, not a kernel boundary. Search results on Windows now use the
canonical (long) path spelling; tests compare via `realpath`.

Verification: `path-fence.test.ts` (12), Write fence (2), Notebook fence (1),
Glob/LS + Grep fence (2), plus the full file-tool/native-session/e2e-tools/
e2e-memory suites (485); typecheck, eslint, host-free/neutrality, build.