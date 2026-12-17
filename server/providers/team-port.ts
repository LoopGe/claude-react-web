// Neutral port between the native core's Team tools/policy and the host's
// TeamService. The core only sees shared/team.ts types + this interface; the
// host implementation maps TeamError into TeamToolError so stable TEAM_*
// codes cross the boundary without importing host service modules.

import type {
  TeamAgent,
  TeamErrorCode,
  TeamMemberSpawnInput,
  TeamMessage,
  TeamRole,
  TeamTask,
  TeamTaskCreateInput,
  TeamTaskStatus,
  TeamTaskUpdateInput,
} from '../../shared/team.js'

export interface TeamToolContext {
  rootId: string
  selfId: string
  /** `lead` for the root session, the unique member slug otherwise. */
  name: string
  role: TeamRole
  /** Live Team mode flag (root's `teamMode`, mirrored for members). Tools and
   *  policy mount only while this is true. */
  enabled: boolean
}

/** Stable model-visible error carried across the port. */
export class TeamToolError extends Error {
  readonly code: TeamErrorCode
  constructor(code: TeamErrorCode, message: string) {
    super(message)
    this.name = 'TeamToolError'
    this.code = code
  }
}

export interface TeamToolPort {
  /** Live identity/role/mode for the calling session; null when the session
   *  is not part of a team. Read on every tool rebuild and every turn so a
   *  Team mode toggle lands on the next turn without a respawn. */
  context(sessionId: string): TeamToolContext | null
  spawnMember(sessionId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }>
  listAgents(sessionId: string): Promise<TeamAgent[]>
  sendMessage(
    sessionId: string,
    input: { to: string; text: string; steer?: boolean },
  ): Promise<TeamMessage>
  createTask(sessionId: string, input: TeamTaskCreateInput): Promise<TeamTask>
  listTasks(
    sessionId: string,
    filter?: { status?: TeamTaskStatus; owner?: string },
  ): Promise<TeamTask[]>
  getTask(sessionId: string, taskId: string): Promise<TeamTask>
  updateTask(sessionId: string, input: TeamTaskUpdateInput): Promise<TeamTask>
}