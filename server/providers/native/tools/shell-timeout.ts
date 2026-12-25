// server/providers/native/tools/shell-timeout.ts
//
// The foreground wait budget shared by the shell tools (Bash, PowerShell).
// `timeout_ms` is how long a call waits in the foreground before the still
// running command is promoted to a background task instead of being killed
// (DSH/opencode promote-on-timeout). Only a run with no background record to
// hold it (a direct tool call outside the task manager) falls through to the
// deadline kill. A `run_in_background` call is detached at launch and has no
// deadline at all.

export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000

export const TIMEOUT_MS_DESCRIPTION =
  `Foreground wait limit in ms. Defaults to ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}. ` +
  'If the command is still running when it expires, it moves to the background as a task (not killed) ' +
  'and you are notified when it completes. Ignored with run_in_background: true.'

/** Clamp a validated `timeout_ms` input into the shared foreground budget. */
export function resolveTimeoutMs(timeoutMs: number | undefined): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs ?? DEFAULT_TIMEOUT_MS)))
}

/** Arm the foreground wait budget. Returns the timer (undefined when the call
 *  is backgrounded at launch and therefore has no deadline). At expiry:
 *  - a child that already exited waits for its `close` event to settle (never
 *    promoted or killed in the exit → close window);
 *  - a background record claims the run through `promoteToBackground` (the
 *    manager detaches it and the loop resolves with the promotion
 *    acknowledgement while the child keeps running);
 *  - otherwise `onDeadline` runs (kill the tree, settle the timeout error). */
export function armForegroundWait(opts: {
  runInBackground: boolean
  timeoutMs: number
  hasExited: () => boolean
  promoteToBackground?: (timeoutMs: number) => boolean
  onDeadline: () => void
}): ReturnType<typeof setTimeout> | undefined {
  if (opts.runInBackground) return undefined
  return setTimeout(() => {
    if (opts.hasExited()) return
    if (opts.promoteToBackground?.(opts.timeoutMs)) return
    opts.onDeadline()
  }, opts.timeoutMs)
}
