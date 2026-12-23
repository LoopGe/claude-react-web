// Shared Team error type. Kept out of team-service.ts so pure helpers (e.g.
// team-member-config.ts) can throw the same error without importing the
// service's filesystem/lock machinery.

import { HttpError } from './errors.js'
import type { TeamErrorCode } from '../shared/team.js'

export class TeamError extends HttpError {
  readonly code: TeamErrorCode
  constructor(code: TeamErrorCode, message: string, status = 400) {
    super(status, message, { error: message, code })
    this.name = 'TeamError'
    this.code = code
  }
}
