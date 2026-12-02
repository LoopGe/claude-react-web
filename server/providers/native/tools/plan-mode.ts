// The two plan-mode tools. Plan is a SOFT workflow phase: entering it does not
// change the permission mode and nothing is hard-denied. EnterPlanMode announces
// the phase through an injected callback; ExitPlanMode presents the plan for a
// three-outcome review (the broker raises the card before this body runs).
import type { ToolDef } from './types.js'

/** Per-round planning guidance. Append-only for the duration of a planning
 *  phase; deliberately says the tools are NOT restricted, because enforcement
 *  is the permission layer's job, not plan mode's. */
export const PLAN_MODE_GUIDANCE =
  'You are in plan mode. Explore the code and design before implementing. Plan mode does not restrict tools, but do not modify files or run mutating commands until the user approves the plan. Present the complete plan with ExitPlanMode; the user may approve, request changes, or dismiss the review.'

export interface EnterPlanModeDeps {
  enterPlanMode(): Promise<void>
}

export function createEnterPlanModeTool(deps: EnterPlanModeDeps): ToolDef {
  return {
    name: 'EnterPlanMode',
    description:
      'Enter a planning phase: explore and design before implementing. Plan mode does not change permissions.',
    guidance:
      'Use EnterPlanMode when a task benefits from a reviewed plan before execution. Tools stay available while planning.',
    promptOrder: 200,
    schema: {
      type: 'object',
      properties: {},
    },
    async run() {
      await deps.enterPlanMode()
      return { text: 'Entered plan mode.' }
    },
  }
}

export interface ExitPlanModeDeps {
  /** Live soft-plan flag. Optional so a bare neutral core/tests can run the
   *  tool without a host; when present, calling outside planning is an error. */
  isPlanActive?(): boolean
}

export function createExitPlanModeTool(deps: ExitPlanModeDeps = {}): ToolDef {
  return {
    name: 'ExitPlanMode',
    description:
      'Present the completed plan for review: the user can approve it, request changes, or dismiss the review.',
    guidance:
      'Use ExitPlanMode to submit the finished plan once planning is complete. Approval is the only path to execution.',
    promptOrder: 205,
    schema: {
      type: 'object',
      properties: {
        plan: {
          type: 'string',
          description: 'The complete plan in markdown; it must start with a "#" heading.',
        },
      },
      required: ['plan'],
    },
    async run(input) {
      if (deps.isPlanActive && !deps.isPlanActive()) {
        return { text: 'ExitPlanMode is only available in plan mode.', isError: true }
      }
      const plan = input.plan
      if (typeof plan !== 'string' || !/^#\s+\S/.test(plan.trim())) {
        return {
          text: 'ExitPlanMode requires a markdown plan that starts with a "#" heading.',
          isError: true,
        }
      }
      // The broker has already collected the user's decision; reaching this
      // body means APPROVE. The JSON marker is what the transcript/plan card
      // reads, and it deliberately carries no permission information.
      return { text: '{"approved":true}' }
    },
  }
}