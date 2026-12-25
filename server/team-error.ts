// Shared Team error type. Kept out of team-service.ts so pure helpers (e.g.
// team-member-config.ts) can throw the same error without importing the
// service's filesystem/lock machinery.

import { HttpError } from './errors.js'
import type { TeamErrorCode } from '../shared/team.js'

export class TeamError extends HttpError {
  readonly code: TeamErrorCode
  /** Optional machine-readable fields merged into the REST error body (e.g.
   *  worktree conflict file list) so clients can localize without parsing prose. */
  constructor(code: TeamErrorCode, message: string, status = 400, details?: Record<string, unknown>) {
    super(status, message, { error: message, code, ...details })
    this.name = 'TeamError'
    this.code = code
  }
}
