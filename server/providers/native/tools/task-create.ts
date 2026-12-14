// server/providers/native/tools/task-create.ts
//
// TaskCreate is a thin ToolDef over the per-session NativeTaskStore. The result
// text carries the assigned #N id (`Task #N created successfully: <subject>`)
// — the SAME format the host's shared/task-list.ts fold parses, so the client
// checklist and the native store agree on identity. Input is validated here so
// only well-formed records reach the store and the durable log (which rebuild
// replays verbatim).
import type { NativeTaskStore, TaskCreateInput } from '../task-store.js'
import { ToolInputError, type ToolContext, type ToolDef } from './types.js'
import type { ToolHookPort } from './hook-port.js'

export const TASK_CREATE_GUIDANCE = 'Create a structured task; the result carries its #N id.'

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolInputError(`${field} must be a non-empty string`)
  }
  return value
}

export function createTaskCreateTool(store: NativeTaskStore, hooks?: ToolHookPort): ToolDef<TaskCreateInput> {
  return {
    name: 'TaskCreate',
    // Model-facing tool prompt, ported from Claude CLI 2.1.322's TaskCreate
    // prompt() (the text the CLI sends as the tool description). The
    // "mark it as in_progress BEFORE beginning work" rule lives HERE, not in
    // the system nudge — the CLI splits workflow rules the same way, and
    // without it the model tends to batch every status update at turn end,
    // leaving the UI checklist frozen at 0/N mid-run. Teammate-gated lines of
    // the CLI text are omitted: this app has no task-assignment feature.
    description:
      `Use this tool to create a structured task list for your current coding session. This helps you track progress, organize complex tasks, and demonstrate thoroughness to the user.
It also helps the user understand the progress of the task and overall progress of their requests.

## When to Use This Tool

Use this tool proactively in these scenarios:

- Complex multi-step tasks - When a task requires 3 or more distinct steps or actions
- Non-trivial and complex tasks - Tasks that require careful planning or multiple operations
- Plan mode - When using plan mode, create a task list to track the work
- User explicitly requests todo list - When the user directly asks you to use the todo list
- User provides multiple tasks - When users provide a list of things to be done (numbered or comma-separated)
- After receiving new instructions - Immediately capture user requirements as tasks
- When you start working on a task - Mark it as in_progress BEFORE beginning work
- After completing a task - Mark it as completed and add any new follow-up tasks discovered during implementation

## When NOT to Use This Tool

Skip using this tool when:
- There is only a single, straightforward task
- The task is trivial and tracking it provides no organizational benefit
- The task can be completed in less than 3 trivial steps
- The task is purely conversational or informational

NOTE that you should not use this tool if there is only one trivial task to do. In this case you are better off just doing the task directly.

## Task Fields

- **subject**: A brief, actionable title in imperative form (e.g., "Fix authentication bug in login flow")
- **description**: What needs to be done
- **activeForm** (optional): Present continuous form shown in the spinner when the task is in_progress (e.g., "Fixing authentication bug"). If omitted, the spinner shows the subject instead.

All tasks are created with status \`pending\`.

## Tips

- Create tasks with clear, specific subjects that describe the outcome
- After creating tasks, use TaskUpdate to set up dependencies (blocks/blockedBy) if needed
- Check TaskList first to avoid creating duplicate tasks`,
    guidance: TASK_CREATE_GUIDANCE,
    promptOrder: 180,
    schema: {
      type: 'object',
      properties: {
        subject: { type: 'string', minLength: 1, description: 'Short imperative title of the task.' },
        description: { type: 'string', minLength: 1, description: 'What the task involves and why.' },
        activeForm: {
          type: 'string',
          minLength: 1,
          description: 'Present-continuous label shown while the task runs, e.g. "Deploying the service".',
        },
        metadata: {
          type: 'object',
          description: 'Optional free-form key/value metadata stored with the task.',
          additionalProperties: true,
        },
      },
      required: ['subject', 'description'],
      additionalProperties: false,
    },
    async run(input, ctx: ToolContext) {
      requireNonEmptyString(input.subject, 'subject')
      requireNonEmptyString(input.description, 'description')
      if (input.activeForm !== undefined) requireNonEmptyString(input.activeForm, 'activeForm')
      if (input.metadata !== undefined && (typeof input.metadata !== 'object' || input.metadata === null || Array.isArray(input.metadata))) {
        throw new ToolInputError('metadata must be an object')
      }
      const record = store.create(input)
      // TaskCreated fires from inside the tool (the CLI's `zFr` call site), not
      // from the generic tool lifecycle: exit-2 blocks the creation and its
      // stderr is the tool error the model sees. The id was just assigned, so a
      // block rolls the record back — the task never existed from the model's
      // point of view.
      if (hooks) {
        let decision
        try {
          decision = await hooks.dispatch('TaskCreated', {
            task_id: record.id,
            task_subject: record.subject,
            task_description: record.description,
          }, ctx.signal)
        } catch (err) {
          // A dispatch that throws must not strand the just-created record.
          store.update(record.id, { status: 'deleted' })
          throw err
        }
        if (decision.action === 'block') {
          store.update(record.id, { status: 'deleted' })
          return {
            text: `Task #${record.id} was not created: ${decision.block?.reason ?? 'blocked by hook'}`,
            isError: true,
          }
        }
      }
      return { text: `Task #${record.id} created successfully: ${record.subject}` }
    },
  }
}