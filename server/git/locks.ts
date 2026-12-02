// Per-repository write serialization.
//
// git's own index.lock protects single commands, but a stage followed by a
// commit from two callers can still interleave at the API level. The gateway
// puts every mutating operation through this queue, keyed by the repo's common
// git dir, so all worktrees of one repo share one ordering. Reads never wait.

import { GitError } from './errors.js'

export interface RepoWriteQueueOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export class RepoWriteQueue {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(key: string, fn: () => Promise<T>, opts: RepoWriteQueueOptions = {}): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => gate)
    this.tails.set(key, tail)

    try {
      await waitFor(previous, opts.timeoutMs ?? 30_000, opts.signal)
      return await fn()
    } finally {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}

function waitFor(previous: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new GitError('busy', 'git write queue aborted'))
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reject(new GitError('busy', 'git write queue aborted'))
    }
    // The closures above only run after this line, so the TDZ is unreachable
    // and the timer can stay `const` (prefer-const).
    const timer = setTimeout(() => {
      cleanup()
      reject(new GitError('busy', `timed out waiting ${timeoutMs}ms for the git write queue`))
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    previous.then(
      () => { cleanup(); resolve() },
      (err) => { cleanup(); reject(err) },
    )
  })
}
