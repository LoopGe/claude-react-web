// Deterministic lexical prefilter for auto-memory recall. The aux LLM selector
// is the only ranker today, so a large store buries an exact-match file in a
// long candidate list (and pays for it). This narrows the selector's input to
// at most PREFILTER_POOL candidates using a pure, I/O-free score over the
// query's terms; it never decides WHAT is recalled — the aux selector still
// ranks the survivors.
//
// Contract:
//   - ≤ PREFILTER_POOL candidates: return the SAME array untouched (order and
//     bytes identical to the pre-prefilter behavior).
//   - > pool: score every candidate by IDF-weighted term hits and keep the
//     top pool (ties by filename). If NO candidate matches any term, return
//     the original list unchanged — fail-open, never a new recall blind spot.

import type { MemoryCandidate } from './ports.js'

export const PREFILTER_POOL = 20
export const PREFILTER_MAX_TERMS = 32

const LATIN_RUN = /[a-z0-9_]{2,}/g
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

/** NFKC + lowercase, then: latin/digit runs (≥2 chars) as whole terms; CJK
 *  runs (≥2 chars) as character bigrams, a 1-char run as itself. Deduped and
 *  capped at PREFILTER_MAX_TERMS so a long paste cannot dominate the score. */
export function tokenizeMemoryQuery(query: string): string[] {
  const text = query.normalize('NFKC').toLowerCase()
  const terms: string[] = []
  for (const match of text.matchAll(LATIN_RUN)) terms.push(match[0])
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0]
    if (run.length === 1) {
      terms.push(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i++) terms.push(run.slice(i, i + 2))
  }
  // Dedup preserves the first-seen order; the cap keeps the score cheap.
  return [...new Set(terms)].slice(0, PREFILTER_MAX_TERMS)
}

/** Occurrences of `term` in `text`, capped at 3 (one file repeating a word
 *  must not outweigh three files mentioning it once). */
function cappedCount(text: string, term: string): number {
  let count = 0
  let from = 0
  while (count < 3) {
    const at = text.indexOf(term, from)
    if (at === -1) break
    count++
    from = at + term.length
  }
  return count
}

const FIELD_WEIGHTS = { filename: 3, description: 2, excerpt: 1 } as const

function scoreCandidate(
  terms: readonly string[],
  idf: ReadonlyMap<string, number>,
  candidate: MemoryCandidate,
): number {
  // Prepared per candidate ONCE per call; the caller scores each candidate
  // exactly once, so re-lowercasing here is O(files × fields), not O(terms).
  const fields = {
    filename: candidate.filename.toLowerCase(),
    description: (candidate.description ?? '').toLowerCase(),
    excerpt: candidate.excerpt.toLowerCase(),
  }
  let score = 0
  for (const term of terms) {
    const weight = idf.get(term)
    if (weight === undefined) continue
    for (const key of ['filename', 'description', 'excerpt'] as const) {
      const count = cappedCount(fields[key], term)
      if (count > 0) score += weight * FIELD_WEIGHTS[key] * count
    }
  }
  return score
}

/**
 * Pure, deterministic: query + candidates → the selector's input list.
 * Same input always yields the same order (score desc, filename asc, then
 * original order for a same-filename cross-root collision).
 */
export function prefilterCandidates(query: string, candidates: MemoryCandidate[]): MemoryCandidate[] {
  if (candidates.length <= PREFILTER_POOL) return candidates
  const terms = tokenizeMemoryQuery(query)
  if (terms.length === 0) return candidates

  // Document frequency per term over the SAME fields the scorer reads. A term
  // present in no candidate has no idf entry and contributes nothing.
  const df = new Map<string, number>()
  for (const candidate of candidates) {
    const searchable = `${candidate.filename}\n${candidate.description ?? ''}\n${candidate.excerpt}`.toLowerCase()
    for (const term of terms) {
      if (searchable.includes(term)) df.set(term, (df.get(term) ?? 0) + 1)
    }
  }
  const idf = new Map<string, number>()
  for (const [term, count] of df) idf.set(term, Math.log(1 + candidates.length / count))

  const scored = candidates.map((candidate, index) => ({
    candidate,
    index,
    score: scoreCandidate(terms, idf, candidate),
  }))
  // Zero-signal query (no candidate matches anything) → fail open.
  if (scored.every((row) => row.score === 0)) return candidates

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.candidate.filename !== b.candidate.filename) {
      return a.candidate.filename < b.candidate.filename ? -1 : 1
    }
    return a.index - b.index
  })
  return scored.slice(0, PREFILTER_POOL).map((row) => row.candidate)
}
