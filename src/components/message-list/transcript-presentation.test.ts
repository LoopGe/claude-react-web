// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { transcriptPresentationFor } from './transcript-presentation'

describe('transcriptPresentationFor', () => {
  it('keeps Standard on the shipped tool-group/reasoning defaults', () => {
    const policy = transcriptPresentationFor('standard')
    expect(policy.workRun.workRun).toBe('auto')
    expect(policy.workRun.settleHoldMs).toBe(1200)
    expect(policy.toolGroups).toEqual({ grouping: 'grouped', settled: 'auto', settleHoldMs: 2200 })
    expect(policy.thinking).toEqual({ settled: 'collapsed', preview: true })
  })

  it('makes Compact fold immediately, intermediate replies included', () => {
    const policy = transcriptPresentationFor('compact')
    expect(policy.workRun).toMatchObject({
      workRun: 'collapsed',
      intermediateReplies: 'fold',
      liveTailRows: 3,
      settleHoldMs: 0,
    })
    expect(policy.toolGroups).toEqual({ grouping: 'grouped', settled: 'collapsed', settleHoldMs: 0 })
    expect(policy.thinking).toEqual({ settled: 'collapsed', preview: false })
  })

  it('opens completed work in Detailed', () => {
    const policy = transcriptPresentationFor('detailed')
    expect(policy.workRun.workRun).toBe('open')
    expect(policy.toolGroups.settled).toBe('open')
    expect(policy.thinking.settled).toBe('open')
  })

  it('removes Work Run while keeping tool grouping in Classic', () => {
    const policy = transcriptPresentationFor('classic')
    expect(policy.workRun.workRun).toBe('flat')
    expect(policy.workRun.intermediateReplies).toBe('visible')
    expect(policy.toolGroups).toEqual({ grouping: 'grouped', settled: 'auto', settleHoldMs: 2200 })
    expect(policy.thinking).toEqual({ settled: 'collapsed', preview: true })
  })

  it('removes Work Run and tool grouping in Verbose', () => {
    const policy = transcriptPresentationFor('verbose')
    expect(policy.workRun.workRun).toBe('flat')
    expect(policy.toolGroups.grouping).toBe('flat')
    expect(policy.thinking.settled).toBe('open')
  })

  it('returns a stable object per mode', () => {
    expect(transcriptPresentationFor('standard')).toBe(transcriptPresentationFor('standard'))
  })
})