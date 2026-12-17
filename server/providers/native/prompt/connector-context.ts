// Model-facing rendering for durable connector runtime-context messages:
// `<system-reminder>` frames carrying the initial or replacement sections
// (managed MCP guidance + CLI absolute paths), or the retirement notice.

import { systemReminderFrame } from './frame.js'

const INITIAL_INTRO = 'Connector runtime context:'
const UPDATE_INTRO = 'This connector runtime context replaces every earlier connector runtime context in this session:'
const RETIRED = 'No connector runtime context is active in this session. Connector-provided tools and CLIs from earlier context are no longer available.'

export interface RenderConnectorContextInput {
  sections: ReadonlyArray<{ name: string; text: string }>
  /** True when a previous connector-context message existed. */
  update: boolean
}

export function renderConnectorContext(input: RenderConnectorContextInput): string {
  if (input.sections.length === 0) {
    return input.update ? systemReminderFrame(RETIRED) : ''
  }
  const body = input.sections.map((section) => section.text).join('\n\n')
  return systemReminderFrame(input.update ? UPDATE_INTRO : INITIAL_INTRO, body)
}
