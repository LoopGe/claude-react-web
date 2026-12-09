import type { SubagentStatus } from '../session-store/types'

/** Transcript-namespace i18n key for a subagent's lifecycle status. Shared by
 *  the overlay header and the subagent resource header so the two hosts cannot
 *  drift (the resource used to print the raw English enum). */
export const SUBAGENT_STATUS_KEY: Record<SubagentStatus, `subagent.status.${SubagentStatus}`> = {
  running: 'subagent.status.running',
  background: 'subagent.status.background',
  pending: 'subagent.status.pending',
  dismissed: 'subagent.status.dismissed',
  done: 'subagent.status.done',
  rejected: 'subagent.status.rejected',
  interrupted: 'subagent.status.interrupted',
}