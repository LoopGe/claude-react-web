// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { TRANSCRIPT_DETAIL_MODES } from '../../../shared/transcript-detail'
import { transcriptPresentationFor } from './transcript-presentation'

describe('transcriptPresentationFor', () => {
  it('ships exactly Standard and Classic', () => {
    expect(TRANSCRIPT_DETAIL_MODES).toEqual(['standard', 'classic'])
  })

  it('keeps Standard on Work Run with flat tools and the reasoning defaults', () => {
    const policy = transcriptPresentationFor('standard')
    expect(policy.workRun.workRun).toBe('auto')
    expect(policy.workRun.liveTailRows).toBe(1)
    expect(policy.workRun.settleHoldMs).toBe(1200)
    expect(policy.toolGroups).toEqual({ grouping: 'flat', settled: 'auto', settleHoldMs: 2200 })
    expect(policy.thinking).toEqual({ settled: 'collapsed', preview: true })
  })

  it('removes Work Run while keeping tool grouping in Classic', () => {
    const policy = transcriptPresentationFor('classic')
    expect(policy.workRun.workRun).toBe('flat')
    expect(policy.workRun.intermediateReplies).toBe('visible')
    expect(policy.toolGroups).toEqual({ grouping: 'grouped', settled: 'auto', settleHoldMs: 2200 })
    expect(policy.thinking).toEqual({ settled: 'collapsed', preview: true })
  })

  it('returns a stable object per mode', () => {
    expect(transcriptPresentationFor('standard')).toBe(transcriptPresentationFor('standard'))
    expect(transcriptPresentationFor('classic')).toBe(transcriptPresentationFor('classic'))
  })
})