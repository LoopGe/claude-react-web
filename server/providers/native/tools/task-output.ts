// server/providers/native/tools/task-output.ts
import type { NativeTaskManager } from '../task-manager.js'
import { ToolInputError, type ToolDef } from './types.js'

/** A backgrounded task's result is DELIVERED to the model as a
 *  `<task-notification>` turn, so this tool is the exception rather than the
 *  routine. Phrased as a gate on purpose: the old "use it when a result is
 *  needed before deciding the next step" read as "go poll", and the model
 *  complied by building `sleep` loops and blocking waits. */
export const TASK_OUTPUT_GUIDANCE =
  'A backgrounded task reports its own result when it finishes — do not poll it with '
  + 'TaskOutput, a sleep loop, or a blocking wait. Call TaskOutput only when this turn '
  + 'genuinely needs the result before that notification can arrive, and prefer a '
  + 'non-blocking call. '
  + "A finished run's FULL output is readable past the '...[truncated]...' marker of its "
  + 'result: pass `offset` to read a bounded page, then continue with the offset in the '
  + "page's footer. Read the region that matters — the failing test, the compiler error — "
  + 'not the whole run.'

interface TaskOutputInput {
  task_id: string
  block?: boolean
  timeout?: number
  offset?: number
  limit?: number
}

export function createTaskOutputTool(tasks: NativeTaskManager): ToolDef {
  return {
    name: 'TaskOutput',
    description:
      'Read one background task\'s status and output. A backgrounded task notifies you with its '
      + 'result when it finishes, so use this only when you need that result earlier — not to poll.',
    guidance: TASK_OUTPUT_GUIDANCE,
    promptOrder: 82,
    readOnlyHint: true,
    schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The id returned when the task was backgrounded.' },
        block: {
          type: 'boolean',
          default: false,
          description:
            'Wait for the task to finish instead of returning immediately. Usually the wrong choice — '
            + 'the completion notification arrives on its own, so a blocked call only parks this round. '
            + 'Use it when the very next step needs the result.',
        },
        timeout: {
          type: 'number',
          default: 30_000,
          maximum: 600_000,
          description: 'Maximum wait in milliseconds when block is true; longer values are capped.',
        },
        offset: {
          type: 'number',
          minimum: 0,
          description:
            'Read a page of the run\'s full output starting at this raw byte offset (start at 0, '
            + 'then use the offset in the page footer). Omit it for the usual capped result. '
            + 'Reading a page is not a poll: the completion notification still arrives on its own.',
        },
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 32_768,
          description:
            'Bytes to return in one page (default 8192, max 32768). Keep it small: every page '
            + 'stays in the transcript for the rest of the conversation.',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    async run(raw, ctx) {
      const input = raw as unknown as TaskOutputInput
      if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)) {
        throw new ToolInputError('offset must be a non-negative integer (a raw byte offset)')
      }
      if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1)) {
        throw new ToolInputError('limit must be a positive integer (bytes per page)')
      }
      return tasks.output(
        input.task_id,
        {
          block: input.block,
          timeout: input.timeout,
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        },
        ctx.signal,
      )
    },
  }
}
