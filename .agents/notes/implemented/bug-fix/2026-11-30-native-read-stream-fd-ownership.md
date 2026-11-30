# Agent Note: Native read streams must not close the owned FileHandle

Status: implemented

## Problem

Native `Read` intermittently failed with a bare `file closed` tool error (Node `EBADF`) on ordinary offset/limit reads of files that were perfectly readable — the same call retried a moment later succeeded. The error carried no path and no context, so it looked like a flaky filesystem rather than a code defect.

Root cause: `ReadStream._destroy` closes the underlying file descriptor **even with `autoClose: false`** — `autoClose` only gates the *automatic* destroy at EOF, not an explicit `destroy()`. Every early-terminated read (a line limit reached mid-file, an abort, a fatal decode) calls `stream.destroy()` in its `finally`, which asynchronously closes the very `FileHandle` that `withNativeFile` still uses for its post-read identity `stat`. When that deferred close lands before the `stat`, the `stat` throws `EBADF: file closed`. The race is timing-dependent (thread-pool scheduling), which is why it surfaced only occasionally and never in a tight reproduction loop. Verified against Node v24.14.0 internals (`internal/fs/streams`: `_destroy` → `close` → `_close` unconditionally calls `kFs.close`).

## Decision

`file-read.ts` exports `ownedReadStream(handle, opts?)`, which builds the stream from `node:fs.createReadStream(null, { ...opts, autoClose: false, fd: handle.fd, fs: streamFsNoClose })` — the RAW fd number plus an `fs` shim whose `close` is a no-op (`read` is the real `fs.read`). With a raw fd, `importFd` takes the number branch and uses the supplied `fs`, so the stream's `_destroy` close becomes a no-op and the descriptor's lifecycle stays owned by `withNativeFile` alone (it closes the handle exactly once in its `finally`). All four read paths use it: `readNativeTarget`, `readNativeBytes`, `readNativeTextWindow`, and Edit's `readOriginal`. `start` (byte-offset continuation) and `highWaterMark` are honored identically.

The cleanup tests inject their controlled stream through a mocked `node:fs.createReadStream` seam (the previous `handle.createReadStream` mock no longer intercepts the raw-fd path); a regression test drives 25 early-stopped window reads and asserts each post-read identity check succeeds.

## Alternatives considered

- **Set `stream.fd = null` before `destroy()`.** `close()` skips a null fd, but the `for await … break` path's implicit `iterator.return()` already destroyed (and closed) the stream before our `finally` runs, so it only helps the non-break path. Rejected: incomplete.
- **Manual `handle.read()` loop instead of a stream.** Full control, but a larger rewrite of four read paths and loses the stream's backpressure/abort ergonomics. Rejected: disproportionate.
- **Don't `destroy()`; `pause()` and let `handle.close()` cancel IO.** An undestroyed stream keeps references and can emit an unhandled `error` after the handle closes. Rejected: leak/uncaught-error risk.
- **Make `withNativeFile`'s post-read `stat` tolerate an already-closed handle.** A defensive fallback that masks the real ownership bug and would silently skip the identity check. Rejected per the no-speculative-defensive-code rule.

## Consequences

The `file closed` flake is gone; early-stopped reads no longer touch the handle's lifecycle. The `fs` shim is a deliberate, documented seam (one no-op `close`), not a general abstraction. The fix is Node-version-independent: it does not rely on `autoClose` semantics at all, so it holds whether or not a future Node restores the older `autoClose: false` behavior. The raw-fd stream reads the same descriptor the handle uses, so identity checks and reads stay consistent.