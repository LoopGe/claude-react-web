// Server-side resolver for typed URL references (`@url:https://…`).
//
// Phase 3's second payload: the proof that a new kind needs a resolver + a
// source, not a new envelope or a new send path. It reuses the web policy every
// outbound fetch in this server already goes through (`fetchWeb`: HTTP(S) only,
// SSRF-guarded on every hop, redirect + size caps, 30s deadline), and
// contributes a GROUP to the shared `mention-context` envelope.
//
// Constraints (spec §6/§9/§10):
// - Bounded: per-ref and per-message byte caps, deterministic truncation.
// - Fail-open: an unreachable/blocked/slow URL is an `unavailable` note for
//   that ref only; the send always proceeds.
// - Untrusted: fetched text is escaped exactly like a session excerpt.
// - Never throws.

import { fetchWeb } from './providers/native/tools/web.js'
import {
  escapeUntrusted,
  type ContextGroup,
  type ContextTotals,
} from './mention-context.js'

/** Per-reference excerpt budget. Links are prose the model can usually page
 *  itself; a quarter of a session's allowance is enough to make a reference
 *  useful. Product decision (spec §6 family). */
export const URL_REF_MAX_BYTES = 32 * 1024
/** Total across all links in one message. */
export const URL_REF_TOTAL_MAX_BYTES = 64 * 1024
/** Error notes are diagnostics, not content. */
const ERROR_NOTE_MAX_CHARS = 160

/** Structural slice of `fetchWeb` this module needs (fake-able in tests). */
export type UrlFetcher = (
  url: string,
  opts: { signal: AbortSignal },
) => Promise<{ text: string; url?: string }>

const encoder = new TextEncoder()

function bytesOf(text: string): number {
  return encoder.encode(text).length
}

/** Keep the longest prefix that fits `maxBytes`, never splitting a surrogate
 *  pair (a broken emoji would be mojibake in the prompt). */
function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (bytesOf(text) <= maxBytes) return { text, truncated: false }
  let cut = text.length
  while (cut > 0 && bytesOf(text.slice(0, cut)) > maxBytes) cut -= 1
  // A lone high surrogate at the cut would render as a replacement char.
  if (cut > 0 && /[\uD800-\uDBFF]/u.test(text[cut - 1]!)) cut -= 1
  return { text: text.slice(0, cut), truncated: true }
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/\s+/gu, ' ').trim().slice(0, ERROR_NOTE_MAX_CHARS) || 'fetch failed'
}

interface UrlSnapshot {
  label: string
  /** Final URL (redirect target) when the fetch succeeded. */
  finalUrl: string
  url: string
  lines: string[]
  note: string | null
  unavailable: string | null
  bytes: number
  /** This ref alone hit the per-reference cap. */
  truncated: boolean
}

async function snapshotOne(
  ref: { url: string; label: string },
  fetchUrl: UrlFetcher,
  signal: AbortSignal,
): Promise<UrlSnapshot> {
  const base: UrlSnapshot = {
    label: ref.label, finalUrl: ref.url, url: ref.url, lines: [], note: null, unavailable: null, bytes: 0, truncated: false,
  }
  if (signal.aborted) return { ...base, unavailable: 'request aborted' }
  try {
    const res = await fetchUrl(ref.url, { signal })
    const text = res.text.trim()
    if (text === '') return { ...base, unavailable: 'no readable text at this URL' }
    const escaped = escapeUntrusted(text)
    const cut = truncateToBytes(escaped, URL_REF_MAX_BYTES)
    return {
      ...base,
      finalUrl: res.url ?? ref.url,
      lines: [cut.text],
      note: cut.truncated ? `excerpt truncated to ${URL_REF_MAX_BYTES} bytes` : null,
      bytes: bytesOf(cut.text),
      truncated: cut.truncated,
    }
  } catch (err) {
    return { ...base, unavailable: describeError(err) }
  }
}

export interface UrlContextGroup {
  group: ContextGroup
  totals: ContextTotals
}

/**
 * Fetch the cited links in parallel and build ONE envelope group. Later refs
 * lose their excerpt when the message budget is exhausted (first mention wins,
 * the same rule sessions use). Returns null for an empty list or an aborted
 * request; individual failures stay inside their ref.
 */
export async function buildUrlContextGroup(
  refs: Array<{ url: string; label: string }>,
  options: { signal?: AbortSignal; fetchUrl?: UrlFetcher; totalBudgetBytes?: number } = {},
): Promise<UrlContextGroup | null> {
  if (refs.length === 0) return null
  if (options.signal?.aborted) return null
  const signal = options.signal ?? new AbortController().signal
  const fetchUrl: UrlFetcher = options.fetchUrl ?? fetchWeb
  // The caller may hand over what is left of the ONE envelope ceiling after
  // other payload families spent theirs; never exceed the family cap either.
  const budget = Math.max(
    0,
    Math.min(URL_REF_TOTAL_MAX_BYTES, options.totalBudgetBytes ?? URL_REF_TOTAL_MAX_BYTES),
  )

  const snapshots = await Promise.all(
    refs.map((ref) => snapshotOne(ref, fetchUrl, signal)),
  )
  if (signal.aborted) return null

  let total = 0
  let trimmed = false
  for (const snap of snapshots) {
    if (snap.lines.length === 0) continue
    if (snap.truncated) trimmed = true
    const remaining = budget - total
    if (remaining <= 0) {
      snap.lines = []
      snap.bytes = 0
      snap.unavailable = 'message budget exhausted by earlier references'
      trimmed = true
      continue
    }
    if (snap.bytes > remaining) {
      const cut = truncateToBytes(snap.lines[0]!, remaining)
      snap.lines = [cut.text]
      snap.bytes = bytesOf(cut.text)
      snap.note = `excerpt truncated to ${remaining} bytes`
      trimmed = true
    }
    total += snap.bytes
  }

  return {
    group: {
      heading: 'Referenced links',
      refs: snapshots.map((snap) => ({
        label: snap.label,
        detail: `url ${snap.finalUrl === snap.url ? snap.url : `${snap.url} → ${snap.finalUrl}`}`,
        lines: snap.lines,
        note: snap.note,
        unavailable: snap.unavailable,
      })),
    },
    totals: { refCount: refs.length, bytes: total, trimmed },
  }
}
