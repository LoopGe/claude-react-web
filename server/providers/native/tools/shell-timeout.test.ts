// server/providers/native/tools/shell-timeout.test.ts
import { afterEach, describe, expect, it, vi } from 'vitest'
import { armForegroundWait, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, resolveTimeoutMs } from './shell-timeout.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('resolveTimeoutMs', () => {
  it('defaults to 120 s, clamps inputs to 1..600 s and floors fractions', () => {
    expect(resolveTimeoutMs(undefined)).toBe(DEFAULT_TIMEOUT_MS)
    expect(resolveTimeoutMs(undefined)).toBe(120_000)
    expect(resolveTimeoutMs(MAX_TIMEOUT_MS + 1)).toBe(600_000)
    expect(resolveTimeoutMs(0)).toBe(1)
    expect(resolveTimeoutMs(250.9)).toBe(250)
  })
})

describe('armForegroundWait', () => {
  it('arms nothing for a run_in_background call', () => {
    vi.useFakeTimers()
    const promote = vi.fn(() => true)
    const onDeadline = vi.fn()
    expect(armForegroundWait({
      runInBackground: true,
      timeoutMs: 50,
      hasExited: () => false,
      promoteToBackground: promote,
      onDeadline,
    })).toBeUndefined()
    vi.advanceTimersByTime(1000)
    expect(promote).not.toHaveBeenCalled()
    expect(onDeadline).not.toHaveBeenCalled()
  })

  it('promotes at the deadline when the task manager claims the run', () => {
    vi.useFakeTimers()
    const promote = vi.fn((_ms: number) => true)
    const onDeadline = vi.fn()
    armForegroundWait({
      runInBackground: false,
      timeoutMs: 200,
      hasExited: () => false,
      promoteToBackground: promote,
      onDeadline,
    })
    vi.advanceTimersByTime(199)
    expect(promote).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(promote).toHaveBeenCalledWith(200)
    expect(onDeadline).not.toHaveBeenCalled()
  })

  it('falls through to the deadline kill when no background record claims the run', () => {
    vi.useFakeTimers()
    const claimedThenRefused = vi.fn()
    armForegroundWait({
      runInBackground: false,
      timeoutMs: 200,
      hasExited: () => false,
      promoteToBackground: () => false,
      onDeadline: claimedThenRefused,
    })
    vi.advanceTimersByTime(200)
    expect(claimedThenRefused).toHaveBeenCalledTimes(1)

    const unmanaged = vi.fn()
    armForegroundWait({
      runInBackground: false,
      timeoutMs: 200,
      hasExited: () => false,
      onDeadline: unmanaged,
    })
    vi.advanceTimersByTime(200)
    expect(unmanaged).toHaveBeenCalledTimes(1)
  })

  it('neither promotes nor kills a child that already exited before its close event', () => {
    vi.useFakeTimers()
    let exited = false
    const promote = vi.fn(() => true)
    const onDeadline = vi.fn()
    armForegroundWait({
      runInBackground: false,
      timeoutMs: 200,
      hasExited: () => exited,
      promoteToBackground: promote,
      onDeadline,
    })
    exited = true
    vi.advanceTimersByTime(200)
    expect(promote).not.toHaveBeenCalled()
    expect(onDeadline).not.toHaveBeenCalled()
  })
})
