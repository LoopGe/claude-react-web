# Agent Note: Rust POSIX PTY backend

Status: implemented

## Problem

`native/pty` originally shipped only the Windows ConPTY backend, so POSIX hosts still depended on `node-pty` (optional native dependency, Electron `asarUnpack` special case, N-API prebuilds, and a separate code path in `server/terminal.ts`). The terminal's xterm headless screen, lazy persistence, generation fences and `screen == seq` invariant are intentionally JS and must not move; only the PTY/process boundary needs a POSIX implementation matching node-pty's Unix semantics.

## Decision

`native/pty` now exports the same N-API surface on Unix (`spawnPty` / `PtySession { pid, write, resize, kill }`), with `src/utf8.rs` shared across platforms and platform code split between the existing Windows ConPTY module and a new `src/unix.rs`:

- **Linux**: `forkpty()` with node-pty's default termios (ICRNL|IXON|IXANY|IMAXBEL|BRKINT + IUTF8, OPOST|ONLCR, CREAD|CS8|HUPCL, ICANON|ISIG|IEXTEN|ECHO|... and the same control-char table, B38400) and `winsize`; the child resets signal handlers to default, blocks/restores the signal mask around forkpty exactly like node-pty, `chdir(cwd)`, closes inherited fds (`close_range(CLOSE_RANGE_CLOEXEC)` with an fcntl fallback), sets `environ` to the prepared env block (with `PWD=cwd` and `TERM=name` overrides) and `execvp`s the shell. The child path uses only pre-built C strings and async-signal-safe libc calls.
- **macOS**: `posix_openpt`/`grantpt`/`unlockpt` → `open(slave, O_RDWR|O_NOCTTY|O_CLOEXEC)` → `tcsetattr`/`TIOCSWINSZ` → `posix_spawn` with `POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | SETSID(0x400)` and file actions dup2'ing the slave to stdio. A tiny `native/pty-helper` executable (`crw-pty-spawn-helper`, shipped next to `pty.node` in `native/prebuilds/darwin-<arch>/`) acquires the controlling tty from stdin, chdirs and execvp's the target (the same role as node-pty's spawn-helper). macOS deliberately avoids fork-in-multithreaded-Node.
- **Common Unix session runtime**: `dup(master)` for main-thread write/resize; a wake pipe; reader thread polls master + wake pipe, incrementally decodes UTF-8 (shared `Utf8Stream`), processes a queued input buffer on `POLLOUT` (so JS `write` never blocks the event loop), and handles `EIO`/EOF; wait thread reaps with `waitpid` (EINTR loop), maps exit code as status or `128 + signal`, wakes the reader; reader drains remaining output and emits `onExit` after EOF or a 200ms grace (matching node-pty's drain behavior when descendants hold the slave open). `kill()` is idempotent: flags killed, sends `SIGHUP` to the child if not exited (terminal.ts already sends `SIGKILL` to the process group), clears pending input and wakes the reader.
- `server/pty-native.ts` now loads `native/prebuilds/<platform>-<arch>/pty.node` on all platforms; on macOS it requires `crw-pty-spawn-helper` beside the addon (missing helper → loader returns null → node-pty fallback) and exports `nativePtyHelperPath`, which `server/terminal.ts` passes as `helperPath`. The TS `terminal.ts` `PtyHandle` facade, state machine, xterm screen, persistence, restart divider and generation fences are unchanged.
- `scripts/build-native.mjs` builds `pty` on every platform and `crw-pty-spawn-helper` on darwin; `native/pty-helper/` is a tiny separate bin crate with `Cargo.lock`. `release.yml`'s existing per-platform prebuild matrix now uploads `pty.node` (+ darwin helper) and runs `cargo test` for `native/pty`; a new `macos-platform` CI job runs the terminal suites on macOS (ubuntu `verify` already runs them against native Linux).

## Alternatives considered

- **Keep node-pty for POSIX only**: smaller change, but leaves the last optional native runtime + asarUnpack special case and two PTY backends; this completes the intended removal path.
- **Use `forkpty` on macOS too**: simpler code, but fork-in-multithreaded-Node is what node-pty avoids on macOS via posix_spawn + helper; the helper is ~20 lines and already proven by node-pty.
- **Use the `portable-pty`/`nix` crates**: could shorten code, but exact termios/ctty/fd-leak/exit-drain parity is easier to audit with direct `libc` calls; `libc` is already in the tree.
- **Keep blocking master fd and write from JS thread**: a full PTY input buffer could block the Node event loop; instead input is queued and flushed by the reader thread on `POLLOUT`.
- **Implement PTY as a separate sidecar process**: extra IPC per chunk and complexity for the synchronous screen==seq path; napi addon fits both Windows and Unix.

## Consequences

- POSIX terminals use the Rust addon; `node-pty` is removed entirely (optionalDependency, `build.mjs` external, electron-builder `asarUnpack`, test spies and `terminal-capability` probe), so the addon is the single backend on every platform. Windows behavior is unchanged (`helperPath` is an optional ignored field).
- Timing/exit differences vs node-pty: pid is available immediately (no Windows readiness lag); signaled exits report `128+signal` through the single `exitCode` callback; the reader drains output before `onExit` and uses a 200ms grace if descendants hold the slave; kill is idempotent and leaves the same terminal generation fence behavior.
- Verified locally where possible: `cargo check` passes for `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `x86_64-apple-darwin`, `aarch64-apple-darwin`; host Windows `cargo test` (utf8 + quote tests, 4 tests) passes; Windows terminal tests stay green. Linux/macOS runtime behavior is covered by the existing terminal suites in ubuntu/macOS CI (the local dev host is Windows-only, so runtime validation of the Unix paths happens in CI).
- Cleanup complete: `package.json`/lockfile, `build.mjs`, `desktop/electron-builder.yml`, `terminal.ts`/`terminal-capability.ts`, terminal test spies and docs no longer reference node-pty. `server/terminal.ts` fails capability-gated (400) when the native addon is unavailable instead of falling back.
