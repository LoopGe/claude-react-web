// server/providers/native/tool-batch.ts
//
// DSH-style tool batch scheduler (deepseek-harness `dsh-tools/src/batch.ts`).
// Schedules ONE assistant step's tool calls around overlapping tool bodies:
// concurrency-safe calls run at most `maxParallelToolCalls` at once, while an
// exclusive call runs alone and forms an ordering barrier. Dispatch may
// overlap, but ordered pre-execute (hooks, approval, validation) and result
// commits stay sequential and model-ordered: the pool fills one prepared call
// at a time, and a settled result commits only once every earlier call has
// settled. Abort or a prepare-level interrupt stops replenishment and drains
// started calls; every unanswered call then receives its synthetic result in
// model order. An internal scheduler failure drains started dispatches before
// rethrowing.
//
// Classification is fail-closed: only an exact `true` from the tool's
// `isConcurrencySafe` declaration is parallel; unknown, undeclared, invalid,
// or throwing classifiers are exclusive.

import type { ToolDef } from './tools/types.js'

/** Concurrency-safe calls of one batch that run at once when the batch sets no
 *  `maxParallelToolCalls` (DSH parity). */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

export type ToolExecutionMode = 'parallel' | 'exclusive'

/** Fail-closed scheduling mode for one pending call. Only an exact `true` is
 *  parallel; unknown, undeclared, non-true, or a throwing classifier is
 *  exclusive. */
export function executionModeOf(
  tool: Pick<ToolDef, 'isConcurrencySafe'> | undefined,
  input: unknown,
): ToolExecutionMode {
  try {
    return tool?.isConcurrencySafe?.(input as never) === true ? 'parallel' : 'exclusive'
  } catch {
    return 'exclusive'
  }
}

/** A call after its ordered pre-execute: either already settled (denied,
 *  unknown, blocked, validation failure) or a tool body ready to dispatch.
 *  `stop` ends the batch after this call settles (permission interrupt). */
export type PreparedCall<TResult> =
  | { kind: 'result'; result: TResult; stop?: boolean }
  | { kind: 'dispatch'; run: () => Promise<TResult> }

export interface ToolBatch<TResult> {
  /** Number of calls, in model order. */
  count: number
  signal: AbortSignal
  maxParallelToolCalls?: number
  /** Re-read before every start; an exclusive call forms a barrier. */
  modeOf(index: number): ToolExecutionMode
  /** Ordered pre-execute: policy, approval, validation. May await — the pool
   *  fills one call at a time so prompts and pre-hooks stay model-ordered. */
  prepare(index: number): Promise<PreparedCall<TResult>>
  /** Commit one settled result; called strictly in model order as the
   *  contiguous prefix settles. */
  commit(index: number, result: TResult): void
  /** Synthetic result for a call never started because of abort or interrupt. */
  skip(index: number): TResult
}

export interface ToolBatchOutcome {
  /** True when the batch stopped early (abort or a prepare `stop`). */
  interrupted: boolean
}

/** Schedule one assistant step's tool calls. Resolves after every call has
 *  committed (or, on internal failure, after started dispatches drained and
 *  the failure rethrew). */
export async function executeToolBatch<TResult>(batch: ToolBatch<TResult>): Promise<ToolBatchOutcome> {
  const maxParallel = batch.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS
  if (!Number.isInteger(maxParallel) || maxParallel < 1) {
    throw new RangeError('maxParallelToolCalls must be a positive integer')
  }
  const { count, signal } = batch
  const slots: Array<TResult | undefined> = new Array(count).fill(undefined)
  let committed = 0
  let next = 0
  let stopped = false
  let failure: { error: unknown } | undefined

  // Ordered commit: only the contiguous settled prefix reaches `commit`.
  const commitReady = (): void => {
    while (committed < count && slots[committed] !== undefined) {
      batch.commit(committed, slots[committed] as TResult)
      committed++
    }
  }

  // A dispatch failure is captured by its rejection handler; read it through a
  // helper so control-flow narrowing at call sites cannot pin `failure` to
  // `undefined` across an await.
  const throwIfFailed = (): void => {
    if (failure !== undefined) throw failure.error
  }

  const runGroup = async (): Promise<void> => {
    const groupStart = next
    // An exclusive call is a single-call group; a parallel group keeps
    // replenishing until a later call reclassifies to exclusive (it then stays
    // for the next group's barrier).
    const exclusiveGroup = batch.modeOf(groupStart) === 'exclusive'
    const inFlight = new Map<number, Promise<number>>()

    const startCall = async (index: number): Promise<void> => {
      const prepared = await batch.prepare(index)
      if (prepared.kind === 'result') {
        slots[index] = prepared.result
        if (prepared.stop === true) stopped = true
        return
      }
      // A call whose prepare finished after an abort still dispatches with the
      // aborted signal (the tool sees it and settles itself); this mirrors both
      // DSH's fillPool and the pre-scheduler loop, which only checked the
      // signal before starting the next call. Calls not yet prepared become
      // `skip` results.
      // Never leave a rejected dispatch unhandled: capture the failure and
      // resolve with the slot index so the pool can drain before rethrowing.
      const settled = prepared.run().then(
        (result) => { slots[index] = result; return index },
        (error: unknown) => { failure ??= { error }; return index },
      )
      inFlight.set(index, settled)
    }

    const fillPool = async (): Promise<void> => {
      while (!stopped && !signal.aborted && next < count && inFlight.size < maxParallel) {
        if (exclusiveGroup && next > groupStart) break
        if (!exclusiveGroup && next > groupStart && batch.modeOf(next) !== 'parallel') break
        const index = next
        await startCall(index)
        next++
        commitReady()
        throwIfFailed()
      }
    }

    try {
      await fillPool()
      while (inFlight.size > 0) {
        const index = await Promise.race(inFlight.values())
        inFlight.delete(index)
        throwIfFailed()
        commitReady()
        throwIfFailed()
        // Abort/interrupt while a body or an ordered commit awaited: stop
        // replenishing and let the remaining started bodies settle below.
        if (signal.aborted || stopped) break
        await fillPool()
      }
      // Drain bodies still running after replenishment stopped (or at the end
      // of a group that finished filling its pool).
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values())
        commitReady()
      }
    } catch (error) {
      await Promise.allSettled(inFlight.values())
      commitReady()
      throw error
    }
    throwIfFailed()
  }

  while (next < count && !stopped && !signal.aborted) {
    await runGroup()
  }
  const interrupted = stopped || signal.aborted
  // Every call still unanswered gets its synthetic result, in model order.
  for (let index = 0; index < count; index++) {
    if (slots[index] === undefined) slots[index] = batch.skip(index)
  }
  commitReady()
  return { interrupted }
}
