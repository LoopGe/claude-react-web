// planning.test.ts
import { describe, it, expect } from 'vitest'
import { createSubmitPlanTool, SUBMIT_PLAN_GUIDANCE, SUBMIT_PLAN_TOOL_NAME } from './planning.js'

const ctx = { cwd: '/tmp', signal: new AbortController().signal }

describe('createSubmitPlanTool', () => {
  it('is named SubmitPlan requiring a plan string', () => {
    const tool = createSubmitPlanTool()
    expect(tool.name).toBe(SUBMIT_PLAN_TOOL_NAME)
    expect(tool.name).toBe('SubmitPlan')
    expect(tool.schema.required).toEqual(['plan'])
  })
  it('accepts a plan starting with a # heading and returns the approved marker', async () => {
    const out = await createSubmitPlanTool().run({ plan: '# Title\n\n- step' }, ctx)
    expect(out.isError).toBeFalsy()
    expect(out.text).toBe('{"approved":true}')
  })
  it('echoes host-attached reviewer annotations in the approved result', async () => {
    const out = await createSubmitPlanTool().run(
      {
        plan: ['# Title', '', '- step'].join('\n'),
        reviewAnnotations: [
          { quote: 'step', comment: 'keep it small' },
          { quote: '', comment: 'dropped' },
        ],
      },
      ctx,
    )
    expect(out.isError).toBeFalsy()
    expect(JSON.parse(out.text)).toEqual({
      approved: true,
      annotations: [{ quote: 'step', comment: 'keep it small' }],
    })
  })
  it('rejects a plan without a leading # heading', async () => {
    const out = await createSubmitPlanTool().run({ plan: 'no heading here' }, ctx)
    expect(out.isError).toBe(true)
  })
  // Reaching the body means the broker already collected the approval, so the
  // body must not consult any transient host state (there is no planning mode
  // anymore). This pins the regression where an approval reported an error.
  it('returns the approved marker unconditionally once the body runs', async () => {
    const out = await createSubmitPlanTool().run({ plan: '# Title\n\n- step' }, ctx)
    expect(out).toEqual({ text: '{"approved":true}' })
  })
})

it('exports non-empty plan guidance', () => {
  expect(SUBMIT_PLAN_GUIDANCE.length).toBeGreaterThan(0)
})