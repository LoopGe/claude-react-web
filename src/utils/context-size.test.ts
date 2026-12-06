import { describe, expect, it } from 'vitest'
import { formatContextSize, parseContextSize } from './context-size'

describe('parseContextSize', () => {
  it('accepts plain token counts, commas and K/M suffixes', () => {
    expect(parseContextSize('1000000')).toBe(1_000_000)
    expect(parseContextSize('1,000,000')).toBe(1_000_000)
    expect(parseContextSize('1M')).toBe(1_000_000)
    expect(parseContextSize('1m')).toBe(1_000_000)
    expect(parseContextSize('128K')).toBe(128_000)
    expect(parseContextSize(' 200 k ')).toBe(200_000)
  })

  it('rounds fractional units to whole tokens', () => {
    expect(parseContextSize('1.5M')).toBe(1_500_000)
    expect(parseContextSize('1.5K')).toBe(1_500)
  })

  it('rejects non-positive, fractional tokens and junk', () => {
    expect(parseContextSize('0')).toBeUndefined()
    expect(parseContextSize('-1')).toBeUndefined()
    expect(parseContextSize('128.5')).toBeUndefined()
    expect(parseContextSize('1e6')).toBeUndefined()
    expect(parseContextSize('')).toBeUndefined()
    expect(parseContextSize('tokens')).toBeUndefined()
  })
})

describe('formatContextSize', () => {
  it('uses M and K for round unit values', () => {
    expect(formatContextSize(1_000_000)).toBe('1M')
    expect(formatContextSize(2_000_000)).toBe('2M')
    expect(formatContextSize(128_000)).toBe('128K')
    expect(formatContextSize(200_000)).toBe('200K')
  })

  it('leaves non-round values as plain digits', () => {
    expect(formatContextSize(131_072)).toBe('131072')
  })
})
