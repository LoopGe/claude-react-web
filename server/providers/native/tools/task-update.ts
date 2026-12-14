// server/providers/native/tools/task-update.ts
//
// TaskUpdate mutates one task by its #N id through the per-session
// NativeTaskStore. The result is a JSON mutation report; an unknown id is a
// SOFT failure (isError result, not a throw) so the model can recover, while
// malformed input throws ToolInputError like every other tool. Validation here
// keeps the durable log well-formed — rebuild replays these inputs verbatim.
import type { NativeTaskStore, TaskUpdatePatch } from '../task-store.js'
import { ToolInputError, type ToolContext, type ToolDef } from './types.js'
import type { ToolHookPort } from './hook-port.js'

export const TASK_UPDATE_GUIDANCE = "Update a task by its #N id; status 'deleted' removes it."

export type TaskUpdateInput = TaskUpdatePatch & { taskId: string }

const STATUSES = ['pending', 'in_progress', 'completed', 'deleted'] as const

function requireNonEmptyString(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolInputError(`${field} must be a non-empty string`)
  }
}

function requireStringArray(value: unknown, field: string): void {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || id.trim() === '')) {
    throw new ToolInputError(`${field} must be an array of non-empty strings`)
  }
}

export function createTaskUpdateTool(store: NativeTaskStore, hooks?: ToolHookPort): ToolDef<TaskUpdateInput> {
  return {
    name: 'TaskUpdate',
    // Model-facing tool prompt, ported from Claude CLI 2.1.322's TaskUpdate
    // prompt(). The CLI keeps the start/blocked/completed state rules in the
    // tool prompt and only the "mark completed when done" nudge in the system
    // prompt; the same split applies here (see TASK_MANAGEMENT_GUIDANCE).
    description:
      `Use this tool to update a task in the task list.

## When to Use This Tool

**Mark tasks as resolved:**
- When you have completed the work described in a task
- When a task is no longer needed or has been superseded
- IMPORTANT: Always mark your assigned tasks as resolved when you finish them
- After resolving, call TaskList to find your next task

- ONLY mark a task as completed when you have FULLY accomplished it
- If you encounter errors, blockers, or cannot finish, keep the task as in_progress
- When blocked, create a new task describing what needs to be resolved
- Never mark a task as completed if:
  - Tests are failing
  - Implementation is partial
  - You encountered unresolved errors
  - You couldn't find necessary files or dependencies

**Delete tasks:**
- When a task is no longer relevant or was created in error
- Setting status to \`deleted\` permanently removes the task

**Update task details:**
- When requirements change or become clearer
- When establishing dependencies between tasks

## Fields You Can Update

- **status**: The task status (see Status Workflow below)
- **subject**: Change the task title (imperative form, e.g., "Run tests")
- **description**: Change the task description
- **activeForm**: Present continuous form shown in spinner when in_progress (e.g., "Running tests")
- **owner**: Change the task owner (agent name)
- **metadata**: Merge metadata keys into the task (set a key to null to delete it)
- **addBlocks**: Mark tasks that cannot start until this one completes
- **addBlockedBy**: Mark tasks that must complete before this one can start

## Status Workflow

Status progresses: \`pending\` → \`in_progress\` → \`completed\`

Use \`deleted\` to permanently remove a task.

## Staleness

Make sure to read a task's latest state using \`TaskGet\` before updating it.

## Examples

Mark task as in progress when starting work:
\`\`\`json
{"taskId": "1", "status": "in_progress"}
\`\`\`

Mark task as completed after finishing work:
\`\`\`json
{"taskId": "1", "status": "completed"}
\`\`\`

Delete a task:
\`\`\`json
{"taskId": "1", "status": "deleted"}
\`\`\`

Claim a task by setting owner:
\`\`\`json
{"taskId": "1", "owner": "my-name"}
\`\`\`

Set up task dependencies:
\`\`\`json
{"taskId": "2", "addBlockedBy": ["1"]}
\`\`\``,
    guidance: TASK_UPDATE_GUIDANCE,
    promptOrder: 180,
    schema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'The #N id assigned by TaskCreate.' },
        subject: { type: 'string', minLength: 1, description: 'New short imperative title.' },
        description: { type: 'string', minLength: 1, description: 'New task description.' },
        activeForm: { type: 'string', minLength: 1, description: 'New present-continuous running label.' },
        status: { type: 'string', enum: [...STATUSES], description: "New status; 'deleted' removes the task." },
        addBlocks: { type: 'array', items: { type: 'string' }, description: 'Task ids this task blocks (merged, deduped).' },
        addBlockedBy: { type: 'array', items: { type: 'string' }, description: 'Task ids that block this task (merged, deduped).' },
        owner: { type: 'string', minLength: 1, description: 'Owner label, e.g. a subagent id.' },
        metadata: {
          type: 'object',
          description: 'Key/value metadata merged into the task; a null value deletes that key.',
          additionalProperties: true,
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    async run(input, ctx: ToolContext) {
      requireNonEmptyString(input.taskId, 'taskId')
      if (input.subject !== undefined) requireNonEmptyString(input.subject, 'subject')
      if (input.description !== undefined) requireNonEmptyString(input.description, 'description')
      if (input.activeForm !== undefined) requireNonEmptyString(input.activeForm, 'activeForm')
      if (input.owner !== undefined) requireNonEmptyString(input.owner, 'owner')
      if (input.status !== undefined && !(STATUSES as readonly string[]).includes(input.status)) {
        throw new ToolInputError(`status must be one of ${STATUSES.join(', ')}`)
      }
      if (input.addBlocks !== undefined) requireStringArray(input.addBlocks, 'addBlocks')
      if (input.addBlockedBy !== undefined) requireStringArray(input.addBlockedBy, 'addBlockedBy')
      if (input.metadata !== undefined && (typeof input.metadata !== 'object' || input.metadata === null || Array.isArray(input.metadata))) {
        throw new ToolInputError('metadata must be an object')
      }
      // TaskCompleted fires on the transition INTO completed (the CLI's `DUt`
      // call site), before the store mutates: exit-2 blocks the completion and
      // its stderr is the tool error the model sees, leaving the task in its
      // previous state.
      const existing = store.get(input.taskId)
      if (
        hooks
        && input.status === 'completed'
        && existing !== null
        && existing.status !== 'completed'
      ) {
        const decision = await hooks.dispatch('TaskCompleted', {
          task_id: existing.id,
          task_subject: input.subject ?? existing.subject,
          task_description: input.description ?? existing.description,
        }, ctx.signal)
        if (decision.action === 'block') {
          return {
            text: `Task #${existing.id} was not completed: ${decision.block?.reason ?? 'blocked by hook'}`,
            isError: true,
          }
        }
      }
      const result = store.update(input.taskId, input)
      return { text: JSON.stringify(result), ...(result.success ? {} : { isError: true }) }
    },
  }
}