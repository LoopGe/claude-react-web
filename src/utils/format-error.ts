/** Normalize an unknown catch-clause value into a display string.
 *  The single home for the `err instanceof Error ? err.message : String(err)`
 *  idiom that was previously inlined at ~25 call sites. */
export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** `Anthropic API <status>: <raw body>` — the native provider's failed-request
 *  message (see anthropic-stream.ts's apiError). */
const API_ERROR_ENVELOPE = /^Anthropic API (\d{3}):\s*([\s\S]*)$/

/** The body is the raw gateway JSON. A gateway can nest the real provider
 *  error inside an SSE `message` field, so the envelope shown verbatim in a
 *  one-line transcript row is a wall of escaped JSON. Collapse it to
 *  `Anthropic API <status> · <message>`; callers keep the raw string in the
 *  hover card for debugging. Any non-envelope text passes through untouched. */
export function formatApiErrorForDisplay(raw: string): string {
  const match = API_ERROR_ENVELOPE.exec(raw.trim())
  if (!match) return raw
  const status = match[1]!
  const detail = summarizeApiErrorBody(match[2] ?? '')
  return detail ? `Anthropic API ${status} · ${detail}` : `Anthropic API ${status}`
}

function summarizeApiErrorBody(body: string): string | null {
  const trimmed = body.trim()
  if (!trimmed) return null
  const parsed = parseJsonRecord(trimmed)
  if (!parsed) return oneLine(trimmed)
  const error = parsed.error
  if (typeof error === 'string') return oneLine(error)
  if (isRecord(error)) {
    const type = stringField(error, 'type')
    const message = stringField(error, 'message')
    if (message) {
      const nested = summarizeNestedError(message)
      if (nested) return nested
      return oneLine(type ? `${type}: ${message}` : message)
    }
    if (type) return type
  }
  const message = stringField(parsed, 'message')
  if (message) return oneLine(message)
  return oneLine(trimmed)
}

/** A gateway wraps the upstream provider error in an SSE body:
 *  `event:error\ndata:{"code":"…","message":"…"}`. Prefer the innermost
 *  code/message when the data line parses; otherwise fall back to the text. */
function summarizeNestedError(message: string): string | null {
  const candidates = [message.trim(), ...message.split(/\r?\n/).map((line) => line.trim())]
  for (const candidate of candidates) {
    const payload = parseJsonRecord(candidate.startsWith('data:') ? candidate.slice(5).trim() : candidate)
    if (!payload) continue
    const inner = isRecord(payload.error) ? payload.error : payload
    const code = stringField(inner, 'code')
    const text = stringField(inner, 'message')
    if (text) return oneLine(code ? `${code}: ${text}` : text)
  }
  return null
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
