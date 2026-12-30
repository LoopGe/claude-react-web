// The plan PROPOSAL tool. Planning is a plain workflow: the model decides a
// task needs a reviewed plan, submits it with SubmitPlan, and the host broker
// raises a three-outcome review card (approve / request changes / dismiss)
// before this body ever runs. There is no planning mode or session flag.
import type { ToolDef } from './types.js'
import { SUBMIT_PLAN_TOOL_NAME } from '../../../../shared/interactive-tools.js'
import { planReviewNotes } from '../../../../shared/permission-request.js'

export { SUBMIT_PLAN_TOOL_NAME }

/** Tool guidance shown in the tool catalog. */
export const SUBMIT_PLAN_GUIDANCE =
  'Use SubmitPlan before executing a non-trivial change when the user should approve the approach first. The user may approve the plan, request changes, or dismiss the review. When the user approves with inline annotations, the approved result carries them under `annotations`; treat those as reviewer notes to follow while implementing.'

export function createSubmitPlanTool(): ToolDef {
  return {
    name: SUBMIT_PLAN_TOOL_NAME,
    description:
      'Present a completed plan for review before executing it: the user can approve it, request changes, or dismiss the review. Approval results include any reviewer annotations under `annotations` as implementation notes.',
    guidance: SUBMIT_PLAN_GUIDANCE,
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
      if (typeof input.plan !== 'string' || !/^#\s+\S/.test(input.plan.trim())) {
        return {
          text: 'SubmitPlan requires a markdown plan that starts with a "#" heading.',
          isError: true,
        }
      }
      // Reaching this body means the broker already raised the review and the
      // user approved it; the tool body is the approval marker. It must not
      // consult any transient host state. Reviewer annotations attached by the
      // host ride the approval as `reviewAnnotations` in the resolved input
      // (never model-authored) and are echoed back as implementation notes.
      const notes = planReviewNotes(input.reviewAnnotations)
      if (notes.length > 0) {
        return { text: JSON.stringify({ approved: true, annotations: notes }) }
      }
      return { text: '{"approved":true}' }
    },
  }
}