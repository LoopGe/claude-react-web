// Shared server-side constants.

/** Hard cap on stdout/stderr buffered from a single child-process invocation
 *  (git, npm, skill imports). 16 MiB is generous for diffs, logs, and clone
 *  progress; pathological cases are caught by truncation passes in the
 *  respective callers. */
export const MAX_BUFFER_BYTES = 16 * 1024 * 1024

/** Total-bytes budget for one skill import (all files summed). Deliberately
 *  NOT an alias of MAX_BUFFER_BYTES: the two only coincidentally share
 *  16 MiB, and retuning one must not silently move the other's 413
 *  threshold. */
export const MAX_SKILL_IMPORT_TOTAL_BYTES = 16 * 1024 * 1024

/** Shared 500 ms write-coalescing debounce. Used by the JSON file stores'
 *  debounced flush and by the per-repo-group git-snapshot broadcast — same
 *  "settle briefly before hitting disk/network" window. */
export const DEBOUNCE_MS = 500

/** Upper bound on how long the git-snapshot debounce may keep deferring a
 *  group's broadcast. DEBOUNCE_MS alone is trailing-only, so a continuous
 *  stream of mutating tool results (a long Bash/Edit loop) would starve the
 *  chip until the stream stops; with this cap it refreshes at least every
 *  3 s while the stream runs. */
export const GIT_BROADCAST_MAX_WAIT_MS = 3_000

/** How long SessionManager.delete() queues on the session's op lock before
 *  it runs anyway. A locked setter awaits an in-band SDK control request
 *  that has no deadline; if the CLI never answers, the lock is never
 *  released, and delete is the user's escape hatch. Set above the slowest
 *  legitimate locked op (fork's snapshot capture is capped at 15 s), so
 *  delete only overtakes a holder that is actually wedged. */
export const DELETE_LOCK_MAX_WAIT_MS = 20_000

/** How long a permanent delete waits for the session's in-flight transcript
 *  title write and for the CLI subprocess to exit before giving up and
 *  aborting the deletion. Set above the slowest legitimate settle (a real
 *  rename against the CLI transcript on disk). */
export const PERMANENT_DELETE_WAIT_MS = 15_000

/** Default cap (bytes) on untracked files captured by the file-snapshot
 *  sidecar. Backs the `fileSnapshotsMaxUntrackedBytes` config default and
 *  the SnapshotService / shadow-git fallbacks, so the default cannot drift
 *  between the config layer and the capture layer. */
export const DEFAULT_MAX_UNTRACKED_BYTES = 2 * 1024 * 1024

/** Per-file unified-diff line cap. Beyond this the tail is dropped and
 *  `truncated: true` is set so the UI can show a clipped marker. Shared by
 *  git.ts's diff surfaces and the snapshot shadow-git patch path so both
 *  clip at the same length. */
export const MAX_DIFF_LINES = 500

/** Per-file unified-diff BYTE cap for the preview body. The line cap alone
 *  let a 500-line diff of minified/lockfile lines ship 10 MB to the browser,
 *  which froze the tab while DiffView laid it out. Whichever of the line cap
 *  and this budget binds first wins; the escape hatch is `full=1`. */
export const MAX_DIFF_BYTES = 256 * 1024

/** Per-line width cap (chars) in the preview body. A single 2 MB line made
 *  the diff grid 14 million px wide — `white-space: pre` + a grid `1fr` track
 *  grows to the longest line's max-content. Content past this is dropped
 *  from the PREVIEW line (the line itself is kept, so line numbering and the
 *  +/- marker survive); `full=1` restores it. */
export const MAX_DIFF_LINE_CHARS = 2000

/** Preview cap (chars) for interpolated payloads in log/error lines —
 *  request/response bodies, rpc dumps, fetched text. Long enough to carry
 *  the diagnosis, short enough to keep log lines scannable. */
export const LOG_PREVIEW_CAP = 200
/** Preview cap (chars) for error-detail text embedded in HttpError messages
 *  and classifier prompt previews. */
export const ERROR_DETAIL_CAP = 300
/** Preview cap (chars) for shell commands / SHAs quoted in logs and errors. */
export const COMMAND_PREVIEW_CAP = 80
