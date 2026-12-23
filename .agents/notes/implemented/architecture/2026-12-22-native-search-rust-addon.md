# Agent Note: Native search kernel (Rust napi addon)

Status: implemented

## Problem

The model-facing `Grep` / `Glob` tools (`server/providers/native/tools/grep.ts`, `glob.ts`) and the composer `@file` search (`server/file-search.ts`, see [file reference](../feature/2026-11-23-file-reference.md)) walk repository trees and scan file contents on the Node event loop. On large trees the JS walker (`readdir` recursion + per-file `readFile` + line split + JS `RegExp`) is CPU- and allocation-heavy, and every `@file` keystroke pays for a `git ls-files` spawn plus JS fuzzy ranking. The tools sit behind narrow contracts (`{pattern, path, include}` → text, or `paths + query` → ranked paths), so the hot kernel can move to native code without touching the safety fence or user-visible formatting.

## Decision

`native/search/` is a Rust crate compiled as an N-API addon (`cdylib`) exposing four exports: `grep`, `glob` (async `AsyncTask` on the libuv threadpool, cancellable through a `CancelToken` class), `walkFiles`, and `rankPaths`. `server/native-search.ts` loads the platform prebuild from `native/prebuilds/<platform>-<arch>/search.node` via `createRequire` (also trying the `app.asar.unpacked` sibling for packaged desktop builds) and returns `null` on any failure; the TS implementations then run unchanged as the fallback. No subprocess is ever spawned.

The TS wrappers stay responsible for everything security- or contract-shaped:

- Path containment (`resolveReadRoot` / `path-fence.ts` realpath roots), `ToolInputError` wording, root `stat` errors, `AbortSignal` pre-check + reason mapping, result path relativization with Node `path.relative` (preserving platform separators in Grep output), sorting/slicing in Glob, `capToolText`, JSON shapes, and the `git ls-files` call (kept git-first).
- Caps and skip lists are passed in from the TS constants, so the two engines cannot silently drift. `grep` still validates the pattern with `new RegExp` first to keep the exact `invalid pattern: ...` message; Rust compiles the pattern with `regress` (ECMAScript syntax/line-terminator semantics, including CRLF `.` behavior) and any compile/runtime rejection falls back to the TS grep for that call. Glob translation mirrors `globToRegExp` byte-for-byte and uses the `regex` crate.
- `include` now matches the file basename in both engines (fixing the previous Windows quirk where `file.split('/')` tested the whole backslash path; a prefix glob like `a*` actually works now).
- `walkFiles` mirrors the `@file` fallback walker's relative `/` paths, excluded-dir list and 50k entry cap; `rankPaths` mirrors the tier ranking (exact > prefix > substring > subsequence, dir bonus, length, JS UTF-16 lexicographic order) and caps before the TS containment/expressibility filter, matching the existing dual-filter order.

The addon is optional at runtime and built by `npm run build:native` (`scripts/build-native.mjs`), packaged through `package.json` `files: ["native/prebuilds"]`, desktop `files`/`asarUnpack`, and built per platform in CI/release. The loaded addon being absent keeps all existing behavior and tests on the TS path.

## Alternatives considered

- **Standalone Rust sidecar binary.** Cleaner process isolation, but every `Grep`/`Glob` and composer keystroke would spawn a process (tens of ms on Windows), and the existing test `glob-ls.test.ts` pins that the tool files never import `child_process`.
- **WASM module.** Single cross-platform artifact, but no native filesystem or threads; JS would have to feed file lists/contents in, giving up most of the win, and Node WASI preopens are experimental.
- **Move `git ls-files` / `.gitignore` handling into Rust (`ignore` crate).** Would replace a git spawn, but `ignore` does not reproduce git's tracked-but-ignored (`ls-files --cached`) semantics exactly and the TS `git-first` contract is pinned by `file-search.test.ts`. Listing stays in TS; caching it is a separate optimization.
- **Cache the `@file` git listing (TTL or watcher-invalidated).** On the local Windows benchmark (repo 3.8k files) `git ls-files` takes ~60–100 ms per spawn vs ~1.5–2 ms for native `rankPaths`; a cache would raise hit rate substantially, but any TTL/watcher invalidation race can return a stale path list for a just-created file, which `@file` users notice immediately. Rejected for now; only in-flight listing promises are coalesced (no stale retention). Revisit with an explicit freshness contract (e.g. a Rust index that reproduces git ignore semantics) if needed.
- **Port `LS` / workspace listing too.** Single-level `readdir` with tiny outputs, no meaningful CPU cost; left in TS.
- **Swap the HTML/React side or full server to native.** Model latency and IO dominate; boundary/serialization cost and test churn outweigh any gain.

## Consequences

- Grep without lookaround/backref support is now handled by `regress` (true JS syntax), so previously unsupported patterns work natively; any pattern still rejected by the native engine silently takes the TS path, keeping behavior correct at the cost of a slower rare call.
- `native/prebuilds` is generated (gitignored). Unsupported platforms / missing or unloadable binaries degrade silently to TS, so correctness never depends on the addon, but performance does. Releases must publish prebuilds for win32-x64, darwin-x64/arm64, linux-x64/arm64.
- Rust uses `DirEntry::file_type()` without following symlinks, matching Node `Dirent` semantics (symlinked dirs/files are skipped by the recursive walker); Windows junction parity is covered by the existing fence tests running on the native path in CI where the addon is built.
- `@file` search still pays the `git ls-files` spawn per query inside a git repo; the Rust `rankPaths`/`walkFiles` replace only the CPU half. Outside a git work tree a local `.git` marker precheck (`git.ts` `hasGitDirMarker`, also used by workspace-list's `check-ignore` path) skips the doomed spawn, and concurrent listings for the same cwd coalesce in-flight. A real cache/index is deliberately deferred (see Alternatives). `LS` (single-level `readdir`, ~1 ms) and `workspace-list` stay in TS; workspace-list's `check-ignore` no longer pays a separate `rev-parse --is-inside-work-tree` spawn, which halved its git-repo latency.
- Local Windows x64 benchmark (2026-12-22, 3,779-file repo): `git ls-files` ~60–100 ms, native `rankPaths` ~1.5–2 ms, `searchFiles` git-repo ~65–75 ms (spawn-dominated); non-repo synthetic 2,000-file tree ~43 ms → ~6.5 ms after the marker precheck + native walk/rank; `listWorkspaceDir` git-repo ~91 ms → ~48 ms, non-repo ~0.7 ms; `LS` ~1.2 ms. `Grep`/`Glob` native vs TS fallback on the same repo: full-tree `Glob` ~16.6 ms vs ~45.6 ms; `Grep` is I/O-bound there (~85–93 ms both).
- Added toolchain/release surface: Rust + `cargo` build step in CI verify and a per-platform prebuild matrix in the release workflow; npm package grows by the platform `.node` prebuilds.

## Testing

`server/providers/native/tools/grep.test.ts`, `glob-ls.test.ts`, `file-search.test.ts` act as black-box parity tests and run against the native addon when a prebuild is present (CI builds it) and against the TS fallback otherwise. Added coverage pins basename `include`, JS regex lookahead fallback, non-ASCII patterns, and CRLF line-terminator semantics. `server/git-marker.test.ts` covers the `.git` marker precheck (ancestor dir, pointer file, non-repo, `GIT_DIR` env fail-open). Rust unit tests in `native/search/src/lib.rs` cover walker skip/caps/order, glob translation, grep caps/binary/oversized/truncation counters, rank ordering and cancellation; `cargo test --locked --manifest-path native/search/Cargo.toml` runs in CI.
