import { describe, expect, it } from 'vitest'
import { PREFILTER_MAX_TERMS, PREFILTER_POOL, prefilterCandidates, tokenizeMemoryQuery } from './memory-prefilter.js'
import type { MemoryCandidate } from './ports.js'

function candidate(filename: string, overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    dir: '/mem',
    filename,
    path: `/mem/${filename}`,
    bytes: 10,
    mtimeMs: 1000,
    description: null,
    memoryType: null,
    excerpt: 'generic body text',
    ...overrides,
  }
}

/** 60 filler files whose content shares nothing with the query. */
function bigStore(): MemoryCandidate[] {
  return Array.from({ length: 60 }, (_, i) => candidate(`topic-${String(i).padStart(2, '0')}.md`))
}

describe('tokenizeMemoryQuery', () => {
  it('lowercases latin runs, bigrams CJK, dedups and caps', () => {
    expect(tokenizeMemoryQuery('Rate Limit rate')).toEqual(['rate', 'limit'])
    expect(tokenizeMemoryQuery('登录失败')).toEqual(['登录', '录失', '失败'])
    expect(tokenizeMemoryQuery('单')).toEqual(['单'])
    expect(tokenizeMemoryQuery('   ')).toEqual([])
    const forty = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')
    expect(tokenizeMemoryQuery(forty)).toHaveLength(PREFILTER_MAX_TERMS)
  })
})

describe('prefilterCandidates', () => {
  it('passes the SAME array through at or below the pool size', () => {
    const small = bigStore().slice(0, PREFILTER_POOL)
    expect(prefilterCandidates('rate limit', small)).toBe(small)
  })

  it('falls open to the original list when no term matches', () => {
    const big = bigStore()
    expect(prefilterCandidates('zzzznonexistentterm', big)).toBe(big)
  })

  it('caps a large store at the pool and keeps an exact CJK match', () => {
    const big = bigStore()
    big.push(candidate('login-failure.md', { excerpt: '登录失败时先检查 token 过期' }))
    const pool = prefilterCandidates('登录失败', big)
    expect(pool).toHaveLength(PREFILTER_POOL)
    expect(pool.map((c) => c.filename)).toContain('login-failure.md')
  })

  it('keeps an exact latin term match regardless of case', () => {
    const big = bigStore()
    big.push(candidate('rate-limit.md', { description: 'RATE LIMIT policy' }))
    const pool = prefilterCandidates('rate limit', big)
    expect(pool.map((c) => c.filename)).toContain('rate-limit.md')
  })

  it('weights a filename hit above an excerpt-only hit', () => {
    const excerptOnly = candidate('notes.md', { excerpt: 'rate limit' })
    const filenameOnly = candidate('rate-limit.md')
    const out = prefilterCandidates('rate limit', [excerptOnly, filenameOnly, ...bigStore()])
    expect(out.map((c) => c.filename)).toContain('notes.md')
    expect(out.map((c) => c.filename).indexOf('rate-limit.md')).toBeLessThan(
      out.map((c) => c.filename).indexOf('notes.md'),
    )
  })

  it('is deterministic for the same input', () => {
    const big = bigStore()
    big.push(candidate('alpha.md', { excerpt: 'alpha fact' }))
    const first = prefilterCandidates('alpha', big).map((c) => c.filename)
    const second = prefilterCandidates('alpha', big).map((c) => c.filename)
    expect(first).toEqual(second)
  })

  it('orders by idf-weighted score, then filename', () => {
    const candidates = bigStore()
    candidates.push(
      candidate('rare.md', { excerpt: 'quasar' }),
      candidate('common-a.md', { excerpt: 'quasar quasar quasar' }),
      candidate('common-b.md', { excerpt: 'quasar' }),
    )
    const out = prefilterCandidates('quasar', candidates)
    // cap(3) makes common-a the strongest single hit
    expect(out[0].filename).toBe('common-a.md')
  })
})
