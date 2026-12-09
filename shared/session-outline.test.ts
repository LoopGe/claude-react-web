import { describe, expect, it } from 'vitest'
import {
  OUTLINE_PREVIEW_LIMIT,
  OUTLINE_RESPONSE_PREVIEW_LIMIT,
  applyOutlineRow,
  outlineTimestampOf,
  userMessagePreview,
  type OutlineRow,
  type SessionOutlineState,
} from './session-outline'

// ── Message fixtures ────────────────────────────────────────────────

let uuidSeq = 0
function human(seq: number, text: string, extra: Record<string, unknown> = {}): OutlineRow {
  uuidSeq++
  return {
    seq,
    uuid: `u-${uuidSeq}`,
    msg: {
      type: 'user',
      uuid: `u-${uuidSeq}`,
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text }] },
      ...extra,
    },
  }
}

function assistant(seq: number, text: string, extra: Record<string, unknown> = {}): OutlineRow {
  uuidSeq++
  return {
    seq,
    uuid: `a-${uuidSeq}`,
    msg: {
      type: 'assistant',
      uuid: `a-${uuidSeq}`,
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      ...extra,
    },
  }
}

function newState(): SessionOutlineState {
  return { entries: [], ownerSeq: null }
}

function fold(rows: OutlineRow[]): SessionOutlineState {
  const state = newState()
  for (const row of rows) applyOutlineRow(state, row)
  return state
}

// ── Preview bounds ──────────────────────────────────────────────────

describe('userMessagePreview', () => {
  it('keeps 79/80 chars intact and clips 81 with a single ellipsis', () => {
    const at = (n: number) => 'x'.repeat(n)
    expect(userMessagePreview({ type: 'user', message: { content: at(79) } }).text).toBe(at(79))
    expect(userMessagePreview({ type: 'user', message: { content: at(80) } }).text).toBe(at(80))
    const clipped = userMessagePreview({ type: 'user', message: { content: at(81) } })
    expect(clipped.text).toBe(`${at(80)}…`)
    expect(clipped.truncated).toBe(true)
  })

  it('collapses whitespace and trims before the ellipsis', () => {
    const preview = userMessagePreview({
      type: 'user',
      message: { content: `${'a'.repeat(30)}   \n\t  ${'b'.repeat(60)}` },
    })
    expect(preview.text).not.toMatch(/\s{2}/)
    expect(preview.text.endsWith('…')).toBe(true)
    expect(preview.text).not.toMatch(/ …$/)
  })

  it('joins text blocks without inserting separators and drops image-only content', () => {
    const joined = userMessagePreview({
      type: 'user',
      message: {
        content: [
          { type: 'text', text: 'hello ' },
          { type: 'image', source: { type: 'base64', data: 'x' } },
          { type: 'text', text: 'world' },
        ],
      },
    })
    // Each block is handle-stripped (and therefore trimmed) individually, so
    // blocks join with no separator — the exact `extractUserText` semantics
    // the client already renders. Do not "improve" this here.
    expect(joined.text).toBe('helloworld')
    expect(
      userMessagePreview({
        type: 'user',
        message: { content: [{ type: 'image', source: { type: 'base64', data: 'x' } }] },
      }),
    ).toEqual({ text: '', truncated: false })
  })

  it('uses the documented default limit', () => {
    expect(OUTLINE_PREVIEW_LIMIT).toBe(80)
    expect(OUTLINE_RESPONSE_PREVIEW_LIMIT).toBe(120)
  })
})

// ── Human discrimination ────────────────────────────────────────────

describe('applyOutlineRow — human rows', () => {
  const rejected: Array<[string, Record<string, unknown>]> = [
    ['subagent frame', { parent_tool_use_id: 'toolu_1' }],
    ['tool_result carrier', { message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } }],
    ['origin task-notification', { origin: { kind: 'task-notification' } }],
    ['isSynthetic', { isSynthetic: true }],
    ['task-notification markup', { message: { content: '<task-notification><task-id>x</task-id></task-notification>' } }],
    ['local-command markup', { message: { content: '<command-name>/model</command-name>' } }],
    ['compact summary', { isCompactSummary: true }],
  ]

  for (const [label, extra] of rejected) {
    it(`ignores ${label}`, () => {
      const state = fold([human(0, 'real question'), { ...human(1, 'not human'), msg: { ...(human(1, 'x').msg as object), ...extra } }])
      expect(state.entries.map((e) => e.preview)).toEqual(['real question'])
      expect(state.ownerSeq).toBe(0)
    })
  }

  it('pushes one entry per human message and advances ownerSeq', () => {
    const state = fold([human(0, 'first'), assistant(1, 'answer one'), human(2, 'steering question')])
    expect(state.entries).toHaveLength(2)
    expect(state.entries[0]).toMatchObject({ seq: 0, preview: 'first', response: 'answer one' })
    expect(state.entries[1]).toMatchObject({ seq: 2, response: '' })
    expect(state.ownerSeq).toBe(2)
  })

  it('treats a string-content user message as human', () => {
    const state = newState()
    applyOutlineRow(state, {
      seq: 5,
      uuid: 'u-str',
      msg: { type: 'user', parent_tool_use_id: null, message: { content: 'plain string prompt' } },
    })
    expect(state.entries[0]).toMatchObject({ seq: 5, uuid: 'u-str', preview: 'plain string prompt' })
  })
})

// ── Response ownership ──────────────────────────────────────────────

describe('applyOutlineRow — response ownership', () => {
  it('keeps the last root assistant text row in the span', () => {
    const state = fold([
      human(0, 'q1'),
      assistant(1, 'Let me look at the file first.'),
      assistant(2, 'The final answer is 42.'),
      human(3, 'q2'),
    ])
    expect(state.entries[0].response).toBe('The final answer is 42.')
    expect(state.entries[1].response).toBe('')
  })

  it('ignores sidechain assistant text', () => {
    const state = fold([human(0, 'q'), assistant(1, 'root answer'), assistant(2, 'subagent chatter', { parent_tool_use_id: 'toolu_9' })])
    expect(state.entries[0].response).toBe('root answer')
  })

  it('ignores tool-only assistant rows', () => {
    const state = fold([
      human(0, 'q'),
      {
        seq: 1,
        uuid: 'a-tool',
        msg: {
          type: 'assistant',
          parent_tool_use_id: null,
          message: { content: [{ type: 'tool_use' }] },
        },
      },
    ])
    expect(state.entries[0].response).toBe('')
  })

  it('ignores assistant text before any human row', () => {
    const state = fold([assistant(0, 'preface'), human(1, 'q')])
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0].response).toBe('')
  })

  it('clips the response at 120 chars and flags it', () => {
    const long = 'r'.repeat(200)
    const state = fold([human(0, 'q'), assistant(1, long)])
    expect(state.entries[0].response).toBe(`${'r'.repeat(120)}…`)
    expect(state.entries[0].responseTruncated).toBe(true)
  })

  it('never back-fills a tombstoned human span onto an earlier entry', () => {
    const state = newState()
    applyOutlineRow(state, human(0, 'visible q'))
    applyOutlineRow(state, assistant(1, 'answer for visible q'))
    const tombstoned = { ...human(2, 'refused q'), evicted: true, human: true }
    applyOutlineRow(state, tombstoned)
    applyOutlineRow(state, assistant(3, 'text belonging to the tombstoned span'))
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0].response).toBe('answer for visible q')
    expect(state.ownerSeq).toBe(2)
  })

  it('treats a tombstone without the persisted human flag as unknown (no cursor move)', () => {
    const state = newState()
    applyOutlineRow(state, human(0, 'q'))
    applyOutlineRow(state, { seq: 1, uuid: null, evicted: true, msg: undefined })
    applyOutlineRow(state, assistant(2, 'stray text'))
    expect(state.ownerSeq).toBe(0)
    expect(state.entries[0].response).toBe('stray text')
  })
})

// ── Mutation contract + equivalence ─────────────────────────────────

describe('applyOutlineRow — contract', () => {
  it('mutates the caller state and returns whether anything changed', () => {
    const state = newState()
    expect(applyOutlineRow(state, human(0, 'q'))).toBe(true)
    expect(state.ownerSeq).toBe(0)
    expect(applyOutlineRow(state, human(0, 'q'))).toBe(false) // idempotent replay
    expect(state.entries).toHaveLength(1)
  })

  it('fold(all) equals snapshot(cut) + apply(rows above cut)', () => {
    // Deterministic PRNG so a failure is reproducible.
    let seed = 0x9e3779b9
    const rand = () => {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      return (seed >>> 0) / 0xffffffff
    }
    for (let trial = 0; trial < 200; trial++) {
      const rows: OutlineRow[] = []
      let seq = 0
      const n = 5 + Math.floor(rand() * 30)
      for (let i = 0; i < n; i++) {
        const roll = rand()
        if (roll < 0.45) rows.push(human(seq, `q${i} ${'z'.repeat(Math.floor(rand() * 90))}`))
        else if (roll < 0.85) rows.push(assistant(seq, `a${i} ${'y'.repeat(Math.floor(rand() * 130))}`))
        else if (roll < 0.93) rows.push({ seq, uuid: null, evicted: true, human: true })
        seq++
      }
      const full = fold(rows)

      const cutAt = rows.length === 0 ? -1 : Math.floor(rand() * rows.length)
      const head = rows.slice(0, cutAt + 1)
      const tail = rows.slice(cutAt + 1)

      const snapshotState = fold(head)
      const continued: SessionOutlineState = JSON.parse(JSON.stringify(snapshotState))
      for (const row of tail) applyOutlineRow(continued, row)

      expect(continued).toEqual(full)
    }
  })
})

// ── Entry timestamps (the turn minimap's relative time) ─────────────

describe('outline timestamps', () => {
  it('prefers a numeric receive stamp and falls back to the ISO frame timestamp', () => {
    expect(outlineTimestampOf({ receivedAt: 1_700_000_000_000 })).toBe(1_700_000_000_000)
    expect(outlineTimestampOf({ timestamp: '2026-05-25T12:00:00.000Z' })).toBe(Date.parse('2026-05-25T12:00:00.000Z'))
  })

  it('returns undefined for missing, malformed, or non-finite values', () => {
    expect(outlineTimestampOf(undefined)).toBeUndefined()
    expect(outlineTimestampOf({})).toBeUndefined()
    expect(outlineTimestampOf({ receivedAt: Number.NaN })).toBeUndefined()
    expect(outlineTimestampOf({ timestamp: 'not a date' })).toBeUndefined()
  })

  it('stamps the entry that opens the span and never rewrites it from the reply', () => {
    const state = fold([
      human(0, 'q1', { receivedAt: 111 }),
      assistant(1, 'a1', { receivedAt: 222 }),
      human(2, 'q2', { timestamp: '2026-05-25T12:00:00.000Z' }),
    ])
    expect(state.entries.map((entry) => entry.ts)).toEqual([111, Date.parse('2026-05-25T12:00:00.000Z')])
    const ts = state.entries[0].ts
    applyOutlineRow(state, assistant(3, 'a2', { receivedAt: 333 }))
    expect(state.entries[0].ts).toBe(ts)
  })

  it('keeps timestamps across the snapshot + live-fold equivalence check', () => {
    const rows = [
      human(0, 'q1', { receivedAt: 111 }),
      assistant(1, 'a1'),
      human(2, 'q2', { timestamp: '2026-05-25T12:00:00.000Z' }),
      assistant(3, 'a2'),
    ]
    const full = fold(rows)
    const head = fold(rows.slice(0, 2))
    const continued: SessionOutlineState = JSON.parse(JSON.stringify(head))
    applyOutlineRow(continued, rows[2])
    applyOutlineRow(continued, rows[3])
    expect(continued).toEqual(full)
  })
})
