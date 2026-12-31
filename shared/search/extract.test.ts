// Parity pins for the turn-tail redesign (2026-11-30): the retired result
// divider's stats (turns/duration/tokens/cost) were NEVER search-indexed —
// the index walks message.content, which result frames lack — so moving them
// into the hover card loses nothing. system/error keeps indexing its raw
// error string, which the StatusRow renders verbatim. Characterization tests:
// they pin existing behavior, no production change accompanies them.

import { describe, expect, it } from 'vitest'
import { extractMessagePlainText, extractMessageSearchSegments } from './extract.js'
import type { SdkMessage } from '../../src/types'

const resultFrame = {
  type: 'result',
  subtype: 'success',
  uuid: 'r1',
  num_turns: 3,
  duration_ms: 129100,
  total_cost_usd: 18.891,
  result: 'done',
  usage: { input_tokens: 337000, output_tokens: 3100 },
} as unknown as SdkMessage

describe('result-frame search/export parity', () => {
  it('result frames contribute no search segments and no plain text', () => {
    expect(extractMessageSearchSegments(resultFrame)).toEqual([])
    expect(extractMessagePlainText(resultFrame)).toBeNull()
  })

  it('system/error still indexes its raw error text', () => {
    const err = { type: 'system', subtype: 'error', error: 'API error 500: internal' } as unknown as SdkMessage
    expect(JSON.stringify(extractMessageSearchSegments(err))).toContain('API error 500')
  })
})

describe('transcript-hidden tool results (Present)', () => {
  const resultMsg = (isError: boolean) => ({
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'Presented /repo/a.pdf', ...(isError ? { is_error: true } : {}) }],
    },
  }) as unknown as SdkMessage

  it('skips a successful hidden-tool result from the search segments', () => {
    expect(extractMessageSearchSegments(resultMsg(false), new Set(['p1']))).toEqual([])
    expect(extractMessageSearchSegments(resultMsg(false))).not.toEqual([])
  })

  it('keeps a failed hidden-tool result searchable (fail-visible)', () => {
    expect(extractMessageSearchSegments(resultMsg(true), new Set(['p1']))).not.toEqual([])
  })
})