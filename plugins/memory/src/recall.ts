// Recall state machine: candidate exclusion + session byte budget, lexical
// prefilter, aux selection with fail-soft degradation, and recall-text
// assembly. No filesystem access — callers pass candidates and an aux helper.

import {
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  readMemoryFile,
  type MemoryCandidate,
} from './store.js'

export const RECALL_SESSION_BUDGET = 61440
export const RECALL_TOP_K = 5
export const RECALL_DEADLINE_MS = 2000

export interface RecallState {
  surfacedPaths: string[]
  surfacedBytes: number
}

export function recallStateOf(state: Record<string, unknown>): RecallState {
  const raw = state.recall as Partial<RecallState> | undefined
  if (raw && Array.isArray(raw.surfacedPaths) && typeof raw.surfacedBytes === 'number') {
    return raw as RecallState
  }
  const fresh: RecallState = { surfacedPaths: [], surfacedBytes: 0 }
  state.recall = fresh
  return fresh
}

export function memoryReadPathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function excludeCandidates(
  cs: MemoryCandidate[],
  state: RecallState,
  readPaths: ReadonlySet<string>,
): MemoryCandidate[] {
  if (state.surfacedBytes >= RECALL_SESSION_BUDGET) return []
  const surfaced = new Set(state.surfacedPaths)
  return cs.filter((c) => !surfaced.has(c.path) && !readPaths.has(memoryReadPathKey(c.path)))
}

// ── Deterministic lexical prefilter ──────────────────────────────────

export const PREFILTER_POOL = 20
export const PREFILTER_MAX_TERMS = 32

const LATIN_RUN = /[a-z0-9_]{2,}/g
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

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
  return [...new Set(terms)].slice(0, PREFILTER_MAX_TERMS)
}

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

export function prefilterCandidates(query: string, candidates: MemoryCandidate[]): MemoryCandidate[] {
  if (candidates.length <= PREFILTER_POOL) return candidates
  const terms = tokenizeMemoryQuery(query)
  if (terms.length === 0) return candidates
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

// ── Aux selector + recall text ───────────────────────────────────────

const SELECTOR_SYSTEM_PROMPT =
  `Select the memory files relevant to the user's query. Return JSON {"selected_memories":[filenames]}. Select at most 5; return an empty array when nothing is relevant.`

export type AuxRequest = (req: {
  purpose: string
  system: string
  userContent: string
  maxTokens?: number
  signal?: AbortSignal
}) => Promise<string>

export async function selectMemories(
  aux: AuxRequest,
  query: string,
  candidates: MemoryCandidate[],
  signal: AbortSignal,
): Promise<string[]> {
  if (candidates.length === 0) return []
  const known = new Set(candidates.map((c) => c.filename))
  const candidateList = candidates
    .map((c) => (c.description ? `- ${c.filename}: ${c.description}` : `- ${c.filename}`))
    .join('\n')
  const userContent = `${query}\n\nAvailable memory files:\n${candidateList}`
  let raw: string
  try {
    raw = await aux({
      purpose: 'memory_recall_select',
      system: SELECTOR_SYSTEM_PROMPT,
      userContent,
      maxTokens: 1024,
      signal,
    })
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const selected = (parsed as { selected_memories?: unknown } | null)?.selected_memories
  if (!Array.isArray(selected)) return []
  return selected
    .filter((name): name is string => typeof name === 'string' && known.has(name))
    .slice(0, RECALL_TOP_K)
}

export function buildRecallText(
  items: Array<{ filename: string; content: string; truncated: boolean; path?: string }>,
): string {
  return items
    .map((item) => {
      const body = item.truncated
        ? `${item.content}\n\nThis memory file was truncated. Use the Read tool to view the complete file at: ${item.path ?? item.filename}`
        : item.content
      return `## ${item.filename}\n\n${body}`
    })
    .join('\n\n')
}

/** One recall attempt: candidates → exclusion → prefilter → aux selection →
 *  bounded reads → text. Returns null when nothing is recalled. Mutates
 *  `state` only after a successful selection. */
export async function runRecall(input: {
  dirs: readonly string[]
  queryText: string
  readPaths: readonly string[]
  state: RecallState
  listCandidates: (dirs: readonly string[]) => Promise<MemoryCandidate[]>
  aux: AuxRequest
  signal: AbortSignal
}): Promise<{ text: string; entries: Array<{ path: string }> } | null> {
  const candidates = await input.listCandidates(input.dirs)
  const readPaths = new Set(input.readPaths.map(memoryReadPathKey))
  const eligible = excludeCandidates(candidates, input.state, readPaths)
  if (eligible.length === 0) return null
  const pool = prefilterCandidates(input.queryText, eligible)
  const selected = await selectMemories(input.aux, input.queryText, pool, input.signal)
  if (selected.length === 0) return null
  const byFilename = new Map<string, MemoryCandidate>()
  for (const candidate of eligible) {
    if (!byFilename.has(candidate.filename)) byFilename.set(candidate.filename, candidate)
  }
  const chosen: MemoryCandidate[] = []
  const seen = new Set<string>()
  for (const name of selected) {
    const candidate = byFilename.get(name)
    if (!candidate || seen.has(candidate.path)) continue
    seen.add(candidate.path)
    chosen.push(candidate)
  }
  const items: Array<{ filename: string; content: string; truncated: boolean; path: string }> = []
  for (const candidate of chosen) {
    try {
      const { content, truncated } = await readMemoryFile(candidate.path, MEMORY_MAX_BYTES, MEMORY_MAX_LINES)
      items.push({ filename: candidate.filename, content, truncated, path: candidate.path })
    } catch {
      // skip unreadable candidate
    }
  }
  if (items.length === 0) return null
  const text = buildRecallText(items)
  for (const item of items) {
    if (!input.state.surfacedPaths.includes(item.path)) input.state.surfacedPaths.push(item.path)
    input.state.surfacedBytes += Buffer.byteLength(item.content, 'utf8')
  }
  return { text, entries: items.map((item) => ({ path: item.path })) }
}
