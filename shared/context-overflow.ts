// Provider-confirmed context-window overflow classification shared by the
// native wire adapters and the neutral turn loop. Pure helpers only — no host
// imports so both sides of the provider seam can consume the same code.

/** Structured failure code for a provider-confirmed context-window overflow. */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'

/** Non-retryable HTTP statuses a context-limit rejection can arrive on. */
function isOverflowStatus(status: number): boolean {
  return status === 400 || status === 413
}

/** Lower-cased body/message signatures emitted by Anthropic, OpenAI-compatible
 *  gateways, and common proxies when the request exceeds the model window. */
const OVERFLOW_SIGNATURES: readonly string[] = [
  'prompt is too long',
  'exceed context limit',
  'context_length_exceeded',
  'maximum context length',
  'context length exceeded',
  'context window exceeded',
  'exceeds the context window',
  "exceeds the model's context",
  'reduce the length of the messages',
]

/** Whether a failed provider response confirms the request exceeded the model
 *  context window. Requires a non-retryable 4xx status, then matches known
 *  body signatures conservatively (plain 400s stay unclassified). */
export function isContextWindowExceededResponse(status: number, body: string): boolean {
  if (!isOverflowStatus(status)) return false
  const text = body.toLowerCase()
  return OVERFLOW_SIGNATURES.some((signature) => text.includes(signature))
}

/** Structured check used by the neutral core: provider/wire errors carry the
 *  code on ApiRequestError (or any structured failure object). */
export function isContextWindowExceededError(
  err: unknown,
): err is { code: typeof CONTEXT_WINDOW_EXCEEDED_CODE; message?: string } {
  return typeof err === 'object' && err !== null
    && (err as { code?: unknown }).code === CONTEXT_WINDOW_EXCEEDED_CODE
}
