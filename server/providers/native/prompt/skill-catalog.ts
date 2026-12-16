// Model-facing rendering for durable skill-catalog messages: one
// <system-reminder> frame carrying the initial or replacement catalog, the
// incomplete-discovery notice, or the empty-catalog retirement text.

import { systemReminderFrame } from './frame.js'

const INITIAL_INTRO = 'A skill is a reusable set of task-specific instructions. The following skills are available in this session:'
const UPDATE_INTRO = 'This catalog of currently available skills replaces every earlier available-skills list in this session:'
const CATALOG_GUIDANCE = 'If the user names a skill, or the task clearly matches a skill\'s description, call the `Skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill\'s instructions until it has been loaded.\nA user may also invoke a skill directly; its instructions then appear in this conversation. Follow them, and do not call the `Skill` tool again for that skill.'
const INCOMPLETE_NOTICE = 'Some skills could not be checked. Only confirmed skills are listed; a lower-priority definition of the same name may be selected when a preferred source is unavailable. Discovery will be retried on the next request.'
const EMPTY_INCOMPLETE_INITIAL = 'No skills could be confirmed in this discovery attempt.\nWait for an updated catalog before calling the `Skill` tool. Do not infer skill instructions from an empty catalog.'
const EMPTY_COMPLETE_UPDATE = 'No skills are currently available in this session. Do not use names from earlier skill catalogs. Do not infer skill instructions from an empty catalog.'
const EMPTY_INCOMPLETE_UPDATE = 'No skills could be confirmed in this discovery attempt. Do not use names from earlier skill catalogs.'

export interface RenderSkillCatalogInput {
  /** Policy/budget-applied `<available_skills>` lines. */
  lines: readonly string[]
  incomplete: boolean
  /** True for a replacement catalog rather than the session's first. */
  update: boolean
}

function availableSkillsBlock(lines: readonly string[]): string {
  return `<available_skills>\n${lines.join('\n')}\n</available_skills>`
}

/** Render one catalog message. Empty + complete with no visible predecessor is
 *  never called (reconcile returns null); every other combination renders a
 *  framed reminder so the model sees the replacement/retirement semantics. */
export function renderSkillCatalog(input: RenderSkillCatalogInput): string {
  const hasEntries = input.lines.length > 0
  if (!input.update) {
    if (!hasEntries) {
      if (!input.incomplete) return ''
      return systemReminderFrame(EMPTY_INCOMPLETE_INITIAL, INCOMPLETE_NOTICE)
    }
    const parts = [INITIAL_INTRO, availableSkillsBlock(input.lines), CATALOG_GUIDANCE]
    if (input.incomplete) parts.push(INCOMPLETE_NOTICE)
    return systemReminderFrame(...parts)
  }
  if (!hasEntries) {
    const parts = [input.incomplete ? EMPTY_INCOMPLETE_UPDATE : EMPTY_COMPLETE_UPDATE]
    if (input.incomplete) parts.push(INCOMPLETE_NOTICE)
    return systemReminderFrame(...parts)
  }
  const parts = [UPDATE_INTRO, availableSkillsBlock(input.lines), CATALOG_GUIDANCE]
  if (input.incomplete) parts.push(INCOMPLETE_NOTICE)
  return systemReminderFrame(...parts)
}