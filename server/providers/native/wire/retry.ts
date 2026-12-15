// Shared retry state machine for the wire protocol adapters: attempt cap,
// wall-clock budget, capped exponential backoff, `retry-after` override,
// the `onRetry` affordance and the mid-stream failure classifier. Both the
// Anthropic Messages streamer and the OpenAI Chat streamer funnel every
// retryable failure through ONE policy instance so their semantics cannot
// drift.

import { createLogger } from '../../../log.js'
import type { WireRetryInfo } from './protocol.js'

const log = createLogger('native-retry')

export const MAX_API_RETRIES = 10
const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 60_000

/** Default wall-clock cap on all retries of one request. Generous enough that
 *  the attempt cap normally binds first; tight enough to end a turn rather than
 *  stall it for an hour on a persistently-dropping upstream. */
export const RETRY_BUDGET_MS = 900_000

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }, { once: true })
  })

/** `retry-after` seconds → milliseconds; NaN when absent/unparseable. */
export function retryAfterDelayMs(header: string | null | undefined): number {
  if (header === undefined || header === null || header === '') return NaN
  return Number(header) * 1_000
}

export interface RetryPolicyOptions {
  signal: AbortSignal
  onRetry: (info: WireRetryInfo) => Promise<void>
  maxRetries?: number
  budgetMs?: number
}

export interface RetryPolicy {
  /** The single "may I try again?" gate shared by every retryable failure. */
  shouldRetry(): boolean
  /** The single "try again" action: bump the counter, compute the capped
   *  backoff (a `retry-after` override wins when supplied), fire the
   *  affordance and wait. */
  retry(reason: string, delayOverrideMs?: number): Promise<void>
}

export function createRetryPolicy(opts: RetryPolicyOptions): RetryPolicy {
  let attempt = 0
  const maxRetries = opts.maxRetries ?? MAX_API_RETRIES
  const budgetMs = opts.budgetMs ?? RETRY_BUDGET_MS
  const startedAt = Date.now()
  return {
    shouldRetry: () => attempt < maxRetries && Date.now() - startedAt < budgetMs,
    async retry(reason: string, delayOverrideMs?: number): Promise<void> {
      attempt++
      const delayMs = Math.min(BACKOFF_CAP_MS, delayOverrideMs ?? BACKOFF_BASE_MS * 2 ** (attempt - 1))
      log.warn(`${reason}, retry ${attempt}/${maxRetries} in ${delayMs}ms`)
      await opts.onRetry({ attempt, maxRetries, delayMs })
      await sleep(delayMs, opts.signal)
    },
  }
}

/** Is this a thrown-from-body-read TRANSIENT network drop (the upstream closed
 *  a started response stream), as opposed to a genuine parse/logic error?
 *  undici surfaces a remote close as `TypeError: terminated` (cause: a socket
 *  error); the same event also appears as 'other side closed', ECONNRESET, or
 *  'socket hang up'. A bad-SSE `invalid sse data` is NOT a drop and stays
 *  fail-visible — never silently retried. Checks message AND cause (undici
 *  nests the real socket reason under `cause`). */
export function isRetryableStreamDrop(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const cause = (err as { cause?: unknown }).cause
  const causeMsg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  const blob = `${err.message} ${causeMsg}`.toLowerCase()
  return blob.includes('terminated')
    || blob.includes('other side closed')
    || blob.includes('econnreset')
    || blob.includes('socket hang up')
    || blob.includes('premature close')
    || blob.includes('network')
}

/** The single classifier for a failed attempt (drop / stream error event /
 *  clean end without completion): throws when the failure is terminal for this
 *  consumer, otherwise answers whether the caller must emit the rewind marker
 *  (content was already yielded) before retrying. */
export function classifyAttemptFailure(
  opts: { signal: AbortSignal; supportsRestart?: boolean; policy: RetryPolicy },
  err: Error,
  yieldedAny: boolean,
): 'retry' | 'restart' {
  if (opts.signal.aborted) throw err
  // An already-yielded failure needs a restart-capable caller; a zero-yield
  // failure is transparent for everyone (nothing downstream to rewind).
  if (yieldedAny && !opts.supportsRestart) throw err
  if (!opts.policy.shouldRetry()) throw err
  return yieldedAny ? 'restart' : 'retry'
}