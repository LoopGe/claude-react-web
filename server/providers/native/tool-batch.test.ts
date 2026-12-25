// server/providers/native/tool-batch.test.ts
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_PARALLEL_TOOL_CALLS, executeToolBatch, executionModeOf } from './tool-batch.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Let microtasks and zero-delay timers run until `cond` holds (bounded). */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('condition not reached')
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('executionModeOf — fail-closed classification', () => {
  it('is parallel only for an exact true', () => {
    expect(executionModeOf({ isConcurrencySafe: () => true }, {})).toBe('parallel')
    expect(executionModeOf({ isConcurrencySafe: () => false }, {})).toBe('exclusive')
    expect(executionModeOf({}, {})).toBe('exclusive')
    expect(executionModeOf(undefined, {})).toBe('exclusive')
    expect(executionModeOf({ isConcurrencySafe: () => { throw new Error('boom') } }, {})).toBe('exclusive')
    expect(executionModeOf({ isConcurrencySafe: (() => 'yes') as never }, {})).toBe('exclusive')
  })

  it('passes the parsed model input to the classifier', () => {
    const classifier = vi.fn(() => true)
    expect(executionModeOf({ isConcurrencySafe: classifier }, { mode: 'read' })).toBe('parallel')
    expect(classifier).toHaveBeenCalledWith({ mode: 'read' })
  })
})

describe('executeToolBatch', () => {
  it('overlaps parallel calls and commits their results in model order', async () => {
    const starts: number[] = []
    const runs = [deferred<string>(), deferred<string>()]
    const committed: Array<[number, string]> = []
    const promise = executeToolBatch<string>({
      count: 2,
      signal: new AbortController().signal,
      modeOf: () => 'parallel',
      prepare: async (index) => ({
        kind: 'dispatch',
        run: async () => { starts.push(index); return runs[index]!.promise },
      }),
      commit: (index, result) => committed.push([index, result]),
      skip: () => 'aborted',
    })
    // Both bodies start before either settles (true overlap).
    await until(() => starts.length === 2)
    expect(starts).toEqual([0, 1])
    // The later call settles first: nothing commits until call 0 settles.
    runs[1]!.resolve('second')
    await tick()
    expect(committed).toEqual([])
    runs[0]!.resolve('first')
    await expect(promise).resolves.toEqual({ interrupted: false })
    expect(committed).toEqual([[0, 'first'], [1, 'second']])
  })

  it('caps the pool at maxParallelToolCalls and refills as slots free', async () => {
    const prepared: number[] = []
    const starts: number[] = []
    const runs = [deferred<string>(), deferred<string>(), deferred<string>()]
    const committed: Array<[number, string]> = []
    const promise = executeToolBatch<string>({
      count: 3,
      signal: new AbortController().signal,
      maxParallelToolCalls: 2,
      modeOf: () => 'parallel',
      prepare: async (index) => {
        prepared.push(index)
        return { kind: 'dispatch', run: async () => { starts.push(index); return runs[index]!.promise } }
      },
      commit: (index, result) => committed.push([index, result]),
      skip: () => 'aborted',
    })
    await until(() => starts.length === 2)
    expect(prepared).toEqual([0, 1])
    runs[0]!.resolve('a')
    // A freed slot admits the third call without waiting for call 1.
    await until(() => starts.length === 3)
    expect(prepared).toEqual([0, 1, 2])
    runs[1]!.resolve('b')
    runs[2]!.resolve('c')
    await promise
    expect(committed).toEqual([[0, 'a'], [1, 'b'], [2, 'c']])
  })

  it('runs an exclusive call alone as an ordering barrier', async () => {
    const log: string[] = []
    const first = deferred<string>()
    const second = deferred<string>()
    const promise = executeToolBatch<string>({
      count: 3,
      signal: new AbortController().signal,
      modeOf: (index) => (index === 1 ? 'exclusive' : 'parallel'),
      prepare: async (index) => {
        log.push(`prepare${index}`)
        return {
          kind: 'dispatch',
          run: async () => {
            log.push(`run${index}`)
            if (index === 0) return first.promise
            if (index === 1) return second.promise
            return 'third'
          },
        }
      },
      commit: (index) => log.push(`commit${index}`),
      skip: () => 'aborted',
    })
    await until(() => log.includes('run0'))
    await tick()
    // The exclusive call waits for the parallel call before it to settle.
    expect(log).toEqual(['prepare0', 'run0'])
    first.resolve('one')
    await until(() => log.includes('run1'))
    expect(log).toContain('commit0')
    expect(log).not.toContain('run2')
    second.resolve('two')
    await promise
    expect(log.filter((line) => line.startsWith('run'))).toEqual(['run0', 'run1', 'run2'])
    expect(log.filter((line) => line.startsWith('commit'))).toEqual(['commit0', 'commit1', 'commit2'])
  })

  it('re-reads mode before each start: a call reclassified to exclusive waits for the pool', async () => {
    const modes: Array<'parallel' | 'exclusive'> = ['parallel', 'parallel']
    const log: string[] = []
    const first = deferred<string>()
    const promise = executeToolBatch<string>({
      count: 2,
      signal: new AbortController().signal,
      modeOf: (index) => modes[index]!,
      prepare: async (index) => {
        log.push(`prepare${index}`)
        // Call 0's pre-execute flips call 1 to exclusive (a registry/argument
        // change mid-batch) — call 1 must not join the running pool.
        if (index === 0) modes[1] = 'exclusive'
        return {
          kind: 'dispatch',
          run: async () => {
            log.push(`run${index}`)
            return index === 0 ? first.promise : 'second'
          },
        }
      },
      commit: (index) => log.push(`commit${index}`),
      skip: () => 'aborted',
    })
    await until(() => log.includes('run0'))
    await tick()
    expect(log).toEqual(['prepare0', 'run0'])
    first.resolve('one')
    await promise
    expect(log.indexOf('run1')).toBeGreaterThan(log.indexOf('commit0'))
  })

  it('skips every call when the signal is already aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    const prepared: number[] = []
    const committed: Array<[number, string]> = []
    const outcome = await executeToolBatch<string>({
      count: 2,
      signal: ac.signal,
      modeOf: () => 'parallel',
      prepare: async (index) => { prepared.push(index); return { kind: 'dispatch', run: async () => 'x' } },
      commit: (index, result) => committed.push([index, result]),
      skip: () => 'aborted',
    })
    expect(outcome).toEqual({ interrupted: true })
    expect(prepared).toEqual([])
    expect(committed).toEqual([[0, 'aborted'], [1, 'aborted']])
  })

  it('drains started calls on abort and synthesizes skipped results in model order', async () => {
    const ac = new AbortController()
    const log: string[] = []
    const first = deferred<string>()
    const second = deferred<string>()
    const promise = executeToolBatch<string>({
      count: 3,
      signal: ac.signal,
      // Cap at 2 so the third call is still unstarted when the abort lands.
      maxParallelToolCalls: 2,
      modeOf: () => 'parallel',
      prepare: async (index) => {
        log.push(`prepare${index}`)
        return {
          kind: 'dispatch',
          run: async () => {
            log.push(`run${index}`)
            return index === 0 ? first.promise : second.promise
          },
        }
      },
      commit: (index, result) => log.push(`commit${index}:${result}`),
      skip: () => 'aborted',
    })
    await until(() => log.includes('run1'))
    ac.abort()
    // Settle out of order: commit order stays model-ordered.
    second.resolve('two')
    first.resolve('one')
    await expect(promise).resolves.toEqual({ interrupted: true })
    expect(log.filter((line) => line.startsWith('prepare'))).toEqual(['prepare0', 'prepare1'])
    expect(log.filter((line) => line.startsWith('commit'))).toEqual([
      'commit0:one', 'commit1:two', 'commit2:aborted',
    ])
  })

  it('stops replenishing after a prepare stop and skips the rest in order', async () => {
    const log: string[] = []
    const outcome = await executeToolBatch<string>({
      count: 3,
      signal: new AbortController().signal,
      modeOf: () => 'parallel',
      prepare: async (index) => {
        log.push(`prepare${index}`)
        if (index === 1) return { kind: 'result', result: 'denied', stop: true }
        return { kind: 'dispatch', run: async () => `ok${index}` }
      },
      commit: (index, result) => log.push(`commit${index}:${result}`),
      skip: () => 'aborted',
    })
    expect(outcome).toEqual({ interrupted: true })
    expect(log.filter((line) => line.startsWith('prepare'))).toEqual(['prepare0', 'prepare1'])
    expect(log.filter((line) => line.startsWith('commit'))).toEqual([
      'commit0:ok0', 'commit1:denied', 'commit2:aborted',
    ])
  })

  it('drains started calls and rethrows when a body fails', async () => {
    const starts: number[] = []
    const first = deferred<string>()
    const slow = deferred<string>()
    let slowSettled = false
    const committed: Array<[number, string]> = []
    const promise = executeToolBatch<string>({
      count: 2,
      signal: new AbortController().signal,
      modeOf: () => 'parallel',
      prepare: async (index) => ({
        kind: 'dispatch',
        run: async () => {
          starts.push(index)
          if (index === 0) return first.promise
          const result = await slow.promise
          slowSettled = true
          return result
        },
      }),
      commit: (index, result) => committed.push([index, result]),
      skip: () => 'aborted',
    })
    await until(() => starts.length === 2)
    first.reject(new Error('boom'))
    // The sibling is still running: the batch must drain it before rejecting.
    slow.resolve('late')
    await expect(promise).rejects.toThrow('boom')
    expect(slowSettled).toBe(true)
    // Call 0 never settled, so no contiguous prefix committed.
    expect(committed).toEqual([])
  })

  it('drains and rethrows when prepare fails', async () => {
    const slow = deferred<string>()
    let slowSettled = false
    const promise = executeToolBatch<string>({
      count: 2,
      signal: new AbortController().signal,
      modeOf: () => 'parallel',
      prepare: async (index) => {
        if (index === 1) throw new Error('prepare boom')
        return { kind: 'dispatch', run: async () => { const result = await slow.promise; slowSettled = true; return result } }
      },
      commit: () => {},
      skip: () => 'aborted',
    })
    await until(() => !slowSettled)
    await tick()
    slow.resolve('late')
    await expect(promise).rejects.toThrow('prepare boom')
    expect(slowSettled).toBe(true)
  })

  it('rejects a non-positive or non-integer maxParallelToolCalls', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(executeToolBatch<string>({
        count: 1,
        signal: new AbortController().signal,
        maxParallelToolCalls: bad,
        modeOf: () => 'parallel',
        prepare: async () => ({ kind: 'dispatch', run: async () => 'x' }),
        commit: () => {},
        skip: () => 'aborted',
      })).rejects.toBeInstanceOf(RangeError)
    }
  })

  it('defaults the pool cap to the DSH-parity constant', () => {
    expect(DEFAULT_MAX_PARALLEL_TOOL_CALLS).toBe(10)
  })
})
