import { describe, expect, it } from 'vitest'
import { renderSkillCatalog } from './skill-catalog.js'

const OPEN = '<system-reminder>'
const CLOSE = '</system-reminder>'

const INITIAL_INTRO = 'A skill is a reusable set of task-specific instructions. The following skills are available in this session:'
const UPDATE_INTRO = 'This catalog of currently available skills replaces every earlier available-skills list in this session:'
const GUIDANCE = 'If the user names a skill, or the task clearly matches a skill\'s description, call the `Skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill\'s instructions until it has been loaded.\nA user may also invoke a skill directly; its instructions then appear in this conversation. Follow them, and do not call the `Skill` tool again for that skill.'
const INCOMPLETE_NOTICE = 'Some skills could not be checked. Only confirmed skills are listed; a lower-priority definition of the same name may be selected when a preferred source is unavailable. Discovery will be retried on the next request.'

function block(lines: readonly string[]): string {
  return `<available_skills>\n${lines.join('\n')}\n</available_skills>`
}

describe('renderSkillCatalog', () => {
  it('renders the initial catalog as a framed reminder with listing and guidance', () => {
    const lines = ['- demo: Demo skill', '- alpha']
    const text = renderSkillCatalog({ lines, incomplete: false, update: false })
    expect(text).toBe([
      OPEN,
      INITIAL_INTRO,
      '',
      block(lines),
      '',
      GUIDANCE,
      CLOSE,
    ].join('\n'))
    expect(text).not.toContain(INCOMPLETE_NOTICE)
  })

  it('appends the incomplete notice after the guidance on an initial catalog', () => {
    const lines = ['- demo: Demo skill']
    const text = renderSkillCatalog({ lines, incomplete: true, update: false })
    expect(text.endsWith(`\n\n${INCOMPLETE_NOTICE}\n${CLOSE}`)).toBe(true)
    expect(text.indexOf(INCOMPLETE_NOTICE)).toBeGreaterThan(text.indexOf(GUIDANCE))
  })

  it('renders nothing for an initial search that found an empty complete catalog', () => {
    expect(renderSkillCatalog({ lines: [], incomplete: false, update: false })).toBe('')
  })

  it('renders an explicit initial message when discovery is incomplete and empty', () => {
    expect(renderSkillCatalog({ lines: [], incomplete: true, update: false })).toBe([
      OPEN,
      'No skills could be confirmed in this discovery attempt.\nWait for an updated catalog before calling the `Skill` tool. Do not infer skill instructions from an empty catalog.',
      '',
      INCOMPLETE_NOTICE,
      CLOSE,
    ].join('\n'))
  })

  it('renders a replacement catalog with the replacement intro', () => {
    const lines = ['- demo: Demo skill']
    const text = renderSkillCatalog({ lines, incomplete: false, update: true })
    expect(text).toBe([
      OPEN,
      UPDATE_INTRO,
      '',
      block(lines),
      '',
      GUIDANCE,
      CLOSE,
    ].join('\n'))
    expect(text).not.toContain(INITIAL_INTRO)
  })

  it('appends the incomplete notice to a replacement catalog', () => {
    const text = renderSkillCatalog({ lines: ['- demo'], incomplete: true, update: true })
    expect(text.endsWith(`\n\n${INCOMPLETE_NOTICE}\n${CLOSE}`)).toBe(true)
    expect(text).toContain(UPDATE_INTRO)
  })

  it('renders an explicit retirement when the replacement catalog is complete and empty', () => {
    expect(renderSkillCatalog({ lines: [], incomplete: false, update: true })).toBe([
      OPEN,
      'No skills are currently available in this session. Do not use names from earlier skill catalogs. Do not infer skill instructions from an empty catalog.',
      CLOSE,
    ].join('\n'))
  })

  it('renders the incomplete retirement text without claiming the session has no skills', () => {
    expect(renderSkillCatalog({ lines: [], incomplete: true, update: true })).toBe([
      OPEN,
      'No skills could be confirmed in this discovery attempt. Do not use names from earlier skill catalogs.',
      '',
      INCOMPLETE_NOTICE,
      CLOSE,
    ].join('\n'))
  })

  it('escapes a literal closing reminder inside listing lines', () => {
    const text = renderSkillCatalog({
      lines: ['- demo: mentions </system-reminder> inline'],
      incomplete: false,
      update: false,
    })
    expect(text).toContain('- demo: mentions <\\/system-reminder> inline')
    expect(text.split(CLOSE)).toHaveLength(2)
    expect(text.endsWith(`\n${CLOSE}`)).toBe(true)
  })
})
