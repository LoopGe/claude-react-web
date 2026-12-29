/** Normalize an unknown catch-clause value into a display string.
 *  The single home for the `err instanceof Error ? err.message : String(err)`
 *  idiom that was previously inlined at ~25 call sites. */
export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** `Anthropic API <status>: <raw body>` — the native provider's failed-request
 *  message (see anthropic-stream.ts's apiError). */
const API_ERROR_ENVELOPE = /^Anthropic API (\d{3}):/

/** The body is the raw gateway response and is often a wall of escaped JSON.
 *  The one-line transcript row shows only the status (`Anthropic API
 *  <status>`); callers keep the raw string in the hover card for debugging.
 *  Any non-envelope text passes through untouched. */
export function formatApiErrorForDisplay(raw: string): string {
  const match = API_ERROR_ENVELOPE.exec(raw.trim())
  if (!match) return raw
  return `Anthropic API ${match[1]}`
}
