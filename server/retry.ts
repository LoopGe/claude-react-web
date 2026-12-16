// Shared retry state machine for every model API request in the app: the
// streaming wire protocol adapters (Anthropic Messages, OpenAI Chat) and the
// one-shot auxiliary caller (session titles, recap, compact, memory recall,
// web fetch, ...). One policy owns the attempt cap, wall-clock budget, capped
// exponential backoff, `retry-after` override, abortable wait and the
// `onRetry` affordance so no transport can drift from the others.

import { createLogger } from './log.js'
import { CONTEXT_WINDOW_EXCEEDED_CODE, isContextWindowExceededResponse } from '../shared/context-overflow.js'

const log = createLogger('api-retry')

export const MAX_API_RETRIES = 10
const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 60_000

/** Default wall-clock cap on all retries of one request. Generous enough that
 *  the attempt cap normally binds first; tight enough to end a request rather
 *  than stall it for an hour on a persistently-failing upstream. */
export const RETRY_BUDGET_MS = 900_000

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** `retry-after` seconds → milliseconds; NaN when absent/unparseable. */
export function retryAfterDelayMs(header: string | null | undefined): number {
  if (header === undefined || header === null || header === '') return NaN
  return Number(header) * 1_000
}

/** One retry backoff, surfaced through `onRetry`. */
export interface RetryInfo {
  attempt: number
  maxRetries: number
  delayMs: number
}

export interface RetryPolicyOptions {
  signal?: AbortSignal
  onRetry: (info: RetryInfo) => Promise<void>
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
    shouldRetry: () =>
      !opts.signal?.aborted && attempt < maxRetries && Date.now() - startedAt < budgetMs,
    async retry(reason: string, delayOverrideMs?: number): Promise<void> {
      attempt++
      const delayMs = Math.min(BACKOFF_CAP_MS, delayOverrideMs ?? BACKOFF_BASE_MS * 2 ** (attempt - 1))
      log.warn(`${reason}, retry ${attempt}/${maxRetries} in ${delayMs}ms`)
      await opts.onRetry({ attempt, maxRetries, delayMs })
      await sleep(delayMs, opts.signal)
    },
  }
}

/** The retryable HTTP status class shared by every model endpoint: request
 *  timeout, rate limit, and server errors. */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/** A failed API response/stream event that carries its retry decision and the
 *  optional server-supplied delay. The wire adapters and the auxiliary caller
 *  share this shape so retry classification never depends on message text. */
export class ApiRequestError extends Error {
  readonly status: number
  readonly retryable: boolean
  readonly retryDelayMs?: number
  /** Structured failure code for a provider-confirmed condition the host can
   *  act on (e.g. CONTEXT_WINDOW_EXCEEDED for context-overflow recovery).
   *  Never parsed by retry classification itself. */
  readonly code?: string

  constructor(message: string, status: number, retryable: boolean, retryDelayMs?: number, code?: string) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.retryable = retryable
    if (retryDelayMs !== undefined) this.retryDelayMs = retryDelayMs
    if (code !== undefined) this.code = code
  }
}

/** Build the error for a non-OK HTTP response: status decides retryability
 *  and the `retry-after` header supplies the delay override. */
export function apiHttpError(
  label: string,
  status: number,
  body: string,
  retryAfterHeader?: string | null,
  bodyCap = 500,
): ApiRequestError {
  const headerMs = retryAfterDelayMs(retryAfterHeader)
  return new ApiRequestError(
    `${label} ${status}: ${body.slice(0, bodyCap)}`,
    status,
    isRetryableHttpStatus(status),
    Number.isFinite(headerMs) ? headerMs : undefined,
    isContextWindowExceededResponse(status, body) ? CONTEXT_WINDOW_EXCEEDED_CODE : undefined,
  )
}

/** The Anthropic Messages mid-stream `error` event classification: overloaded
 *  (529), rate_limit (429) and api_error (500) are transient; every other type
 *  — and an unclassified type — is terminal on its first occurrence. */
const ANTHROPIC_STREAM_ERROR_CLASSIFICATION = new Map<string, { status: number; retryable: boolean }>([
  ['overloaded_error', { status: 529, retryable: true }],
  ['rate_limit_error', { status: 429, retryable: true }],
  ['api_error', { status: 500, retryable: true }],
])

export function anthropicStreamError(type: string, message: string): ApiRequestError {
  const classification = ANTHROPIC_STREAM_ERROR_CLASSIFICATION.get(type) ?? { status: 400, retryable: false }
  return new ApiRequestError(
    `Anthropic stream error (${type})${message !== '' ? `: ${message}` : ''}`,
    classification.status,
    classification.retryable,
    undefined,
    isContextWindowExceededResponse(classification.status, message) ? CONTEXT_WINDOW_EXCEEDED_CODE : undefined,
  )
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

/** Turn a failed stream attempt's error into the retry reason, or throw when
 *  the failure is terminal: declared API/stream errors keep their declared
 *  retryability (checked before the drop heuristic so a payload whose TEXT
 *  happens to contain a network keyword cannot be mistaken for a drop),
 *  transport drops are matched by `isRetryableStreamDrop`. */
export function streamDropReason(err: unknown): string {
  if (err instanceof ApiRequestError) {
    if (!err.retryable) throw err
    return err.message
  }
  if (!isRetryableStreamDrop(err)) throw err
  return `stream dropped (${(err as Error).message})`
}

/** The single classifier for a failed stream attempt (drop / stream error event
 *  / clean end without completion): throws when the failure is terminal for
 *  this consumer, otherwise answers whether the caller must emit the rewind
 *  marker (content was already yielded) before retrying. */
export function classifyStreamAttemptFailure(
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
