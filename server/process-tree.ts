// server/process-tree.ts
//
// Spawn + whole-tree teardown for shell-like child processes.
//
// The Bash / PowerShell / Monitor tools, command hooks, and the connector CLI
// runner all need the same discipline: a command's processes — and every
// descendant it creates — live in ONE OS container, so timeout / abort /
// normal exit can tear down the entire tree.
//
// Windows: one kill-on-close Job Object per spawn (win32-job.ts), assigned
// immediately after spawn. Job membership does not depend on the
// ParentProcessId chain, so a Git Bash → npx → cmd → node tree still dies when
// an intermediate launcher has already exited. That was the 2026-12-22 gap:
// `taskkill /PID <bash pid> /T /F` killed only the outer bash and left vite
// listening. Closing the job handle — on dispose, or when the host crashes —
// kills whatever remains. When job assignment fails, the native
// terminateProcessTree fallback (Toolhelp32) takes over behind the same
// identity guard; no external taskkill process is spawned.
//
// POSIX: the child leads its own process group (`detached: true`) and the tree
// kill signals the group (-pid), reaching grandchildren. A process-exit hook
// kills any group still registered, so a hard host shutdown does not strand
// them (opencode's cross-spawn-spawner uses the same group discipline).
//
// Policy: a command call owns its tree. When the direct child exits normally,
// leftover descendants are terminated too, so a shell-`&` detach cannot become
// an untracked orphan; a short drain window then lets already-written output
// finish before the stdio read ends are destroyed — a leftover descendant
// holding inherited pipes must not hang the call.

import {
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
  type SpawnOptions,
} from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { createLogger } from './log.js'
import {
  captureBirthTime,
  createWin32Job,
  killTreeWin32,
  type Win32Job,
} from './win32-job.js'

const log = createLogger('process-tree')

/** After the direct child exits, how long its output pipes may keep draining
 *  before the read ends are destroyed. Mirrors opencode's CaptureDeadline: a
 *  detached descendant holding inherited stdio must not hang the call. */
export const DRAIN_AFTER_EXIT_MS = 1_000

export interface TrackedProcess<C extends ChildProcess = ChildProcess> {
  readonly child: C
  /** Kill the whole process tree and destroy the stdio read ends (timeout /
   *  abort / stop). Idempotent. */
  kill(): void
  /** Settle-time release: guarantees the tree is dead, closes the job handle,
   *  destroys the read ends, and cancels timers. Idempotent. */
  dispose(): void
}

/** POSIX process groups owned by live tracked children. A synchronous exit
 *  hook kills any that survive a hard host exit (crash, second SIGINT). */
const livePosixGroups = new Set<number>()
let posixExitHookInstalled = false

function installPosixExitHook(): void {
  if (posixExitHookInstalled) return
  posixExitHookInstalled = true
  process.once('exit', () => {
    for (const pgid of livePosixGroups) {
      try {
        process.kill(-pgid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  })
}

// Overloads keep the stdio tuple's non-null stream types on `tracked.child`, so
// callers read `child.stdout.on(...)` without speculative optional-chaining.
export function spawnTracked(
  command: string,
  args: readonly string[],
  options: SpawnOptions & { stdio: ['pipe', 'pipe', 'pipe'] },
): TrackedProcess<ChildProcessByStdio<Writable, Readable, Readable>>
export function spawnTracked(
  command: string,
  args: readonly string[],
  options: SpawnOptions & { stdio: ['ignore', 'pipe', 'pipe'] },
): TrackedProcess<ChildProcessByStdio<null, Readable, Readable>>
export function spawnTracked(
  command: string,
  args: readonly string[],
  options: SpawnOptions & { stdio: ['ignore', 'pipe', 'ignore'] },
): TrackedProcess<ChildProcessByStdio<null, Readable, null>>
export function spawnTracked(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): TrackedProcess
export function spawnTracked(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): TrackedProcess {
  const isWin = process.platform === 'win32'
  // POSIX: own process group so the tree kill reaches grandchildren. Windows
  // containment is the Job Object instead (detached is a no-op there anyway).
  const spawnOptions: SpawnOptions = isWin ? options : { ...options, detached: true }
  const child = spawn(command, args, spawnOptions)
  const pid = child.pid

  // Windows containment. The job is created/assigned synchronously in the same
  // tick as spawn, long before a shell can launch anything (Node cannot spawn
  // a process suspended; a suspended-create rewrite would, but that is out
  // of scope). Assignment failure (e.g. an outer job that refuses members)
  // falls back to the identity-guarded native process-tree termination.
  let job: Win32Job | null = null
  let birthTime: string | null = null
  if (isWin && pid !== undefined) {
    job = createWin32Job()
    if (job !== null && !job.assign(pid)) {
      log.warn(`pid ${pid}: AssignProcessToJobObject failed — falling back to native process-tree termination`)
      job.close()
      job = null
    }
    if (job === null) birthTime = captureBirthTime(pid)
  }
  if (!isWin && pid !== undefined) {
    livePosixGroups.add(pid)
    installPosixExitHook()
  }

  let treeKilled = false
  let directExited = false
  let disposed = false
  let drainTimer: ReturnType<typeof setTimeout> | null = null

  const killTree = (): void => {
    if (treeKilled) return
    treeKilled = true
    if (isWin) {
      if (job !== null) {
        job.terminate()
      } else if (pid !== undefined) {
        // Native tree termination needs a LIVE root to verify its creation-time
        // guard. After normal exit the root is dead, so strict leftover
        // cleanup is unavailable on this degraded path (timeout/abort still
        // kill while the root is alive).
        if (directExited) return
        killTreeWin32(pid, birthTime)
      }
      return
    }
    if (pid === undefined) return
    livePosixGroups.delete(pid)
    try {
      // Signal the whole group. The leader may already have exited while
      // members remain, and the group id stays valid as long as they live.
      process.kill(-pid, 'SIGKILL')
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
    }
    // Group signalling failed for another reason: best-effort direct child.
    try {
      child.kill('SIGKILL')
    } catch {
      // Already gone.
    }
  }

  const clearDrain = (): void => {
    if (drainTimer === null) return
    clearTimeout(drainTimer)
    drainTimer = null
  }

  const kill = (): void => {
    clearDrain()
    killTree()
    child.stdout?.destroy()
    child.stderr?.destroy()
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clearDrain()
    // Every settle path ends with the tree dead: leftovers never outlive the
    // call. killTree is a no-op once kill()/the exit hook already ran.
    killTree()
    if (job !== null) {
      job.close()
      job = null
    }
    if (!isWin && pid !== undefined) livePosixGroups.delete(pid)
    child.stdout?.destroy()
    child.stderr?.destroy()
  }

  child.once('exit', () => {
    directExited = true
    // The leader is gone; its group is no longer ours to signal on host exit
    // unless we kill it below.
    if (!isWin && pid !== undefined) livePosixGroups.delete(pid)
    // Terminate leftovers now, then bound the output drain: pipes kept open by
    // a survivor (or the kill fallback failing) must not hang the caller.
    killTree()
    if (!disposed && drainTimer === null) {
      drainTimer = setTimeout(() => {
        drainTimer = null
        child.stdout?.destroy()
        child.stderr?.destroy()
      }, DRAIN_AFTER_EXIT_MS)
      drainTimer.unref()
    }
  })

  return { child, kill, dispose }
}
