// Action mentions, server side: turn a validated token into ONE directive line
// inside the shared context envelope.
//
// Why the envelope and not a prompt preamble: the directive becomes part of the
// user message text, and anything outside the `[mention-context …]` span is
// printed in the user's bubble (spec §7.1). A preamble would therefore leak
// "Use the Agent tool with name …" into the transcript as user prose. The
// envelope already has exactly one strip path (`splitMentionContext`), so the
// action joins it as a section and the bubble keeps showing what the human
// typed (minus the token, which the rewrite deliberately consumes).
//
// Trust: the directive text is HOST-authored from catalog entries (an agent
// definition name, a plugin manifest name), but those names are user-controlled
// strings, so the line is escaped like every other envelope body. Nothing here
// grants tools or permissions — it is a sentence the model may follow, no more.

import { contextGroupBytes, escapeUntrusted, type ContextGroup } from './mention-context.js'
import type { ActionMention } from '../shared/mention-actions.js'

/** Section heading. The card and docs both key on it. */
export const ACTION_GROUP_HEADING = 'Requested actions'

/** Replace characters that would break the quoted name inside an instruction
 *  sentence. Catalog names rarely contain them; agent names are free-form. */
function quoted(name: string): string {
  return name.replace(/["\\]/g, "'")
}

/** The instruction a single action rewrites into. Soft by design: it asks the
 *  model to use the named thing, never claims the host routed the turn.
 *
 *  The three kinds are deliberately similar in SHAPE ("use <thing> for this
 *  request") and differ only in what the model must DO: run an agent, load a
 *  skill, reach for a plugin's surfaces. Phase 7.4 removed the plugin line's
 *  "prefer" hedge: a user who typed `@plugin:` wants that plugin's commands,
 *  agents and MCP tools used, not a package listing. Phase 7.7 adds the
 *  missing half — a separate `Referenced plugins` section that names what the
 *  plugin actually ships (skills, with their callable names) — but the
 *  directive stays the intent and stays first; the metadata is untrusted
 *  material about the plugin, never a substitute for the request. `$skill`
 *  keeps its body injection (native provider) on top of this line; the
 *  directive is what survives when the body cannot be injected (unknown,
 *  disabled, over budget) and what the transcript shows the user asked for. */
export function actionDirectiveFor(ref: ActionMention): string {
  switch (ref.kind) {
    case 'agent':
      // Same phrasing `RunAsAgentControl` enqueues (src/components/
      // agent-definitions/RunAsAgentControl.tsx), so the model sees one
      // vocabulary for "run as this agent" no matter the entry point.
      return `Use the Agent tool with name "${quoted(ref.name)}" to complete the following task.`
    case 'skill':
      return `Use the "${quoted(ref.name)}" skill for this request.`
    case 'plugin':
      return `The user asked to use the plugin "${quoted(ref.name)}"; use its commands, agents and MCP tools where they fit this request.`
  }
}

/** The resolver's contribution: one section, one ref per action. Returns null
 *  for an empty list so the composer can skip the group entirely. Does not
 *  count toward the payload `kept` tally — actions are directives, not
 *  excerpts (`countsTowardTotals: false`). */
export function buildActionContextGroup(refs: readonly ActionMention[]): ContextGroup | null {
  if (refs.length === 0) return null
  return {
    heading: ACTION_GROUP_HEADING,
    countsTowardTotals: false,
    refs: refs.map((ref) => ({
      marker: ref.kind === 'skill' ? '$' : '@',
      label: ref.kind === 'skill' ? ref.name : `${ref.kind}:${ref.name}`,
      detail: ref.kind,
      lines: [escapeUntrusted(actionDirectiveFor(ref))],
      note: null,
      unavailable: null,
    })),
  }
}

/** Byte cost of one action group's body lines, for the envelope's `bytes=`
 *  tally. Kept as a named entry point because the send path priced actions
 *  before `contextGroupBytes` existed; the arithmetic is shared now. */
export function actionGroupBytes(group: ContextGroup | null): number {
  return contextGroupBytes(group)
}
