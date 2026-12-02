// Git domain errors. One error model for HTTP routes, MCP tools and plugins so
// callers can branch on a stable code instead of parsing git stderr.

import { HttpError } from '../errors.js'

export type GitErrorCode =
  | 'not-found'
  | 'not-a-repo'
  | 'confirm-required'
  | 'busy'
  | 'invalid-argument'
  | 'invalid-path'
  | 'invalid-ref'
  | 'conflict'
  | 'nothing-to-stash'
  | 'nothing-to-commit'
  | 'worktree-exists'
  | 'permission-denied'
  | 'internal'

export class GitError extends Error {
  constructor(
    public readonly code: GitErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'GitError'
  }
}

/** Normalize a lower-level failure (HttpError from the legacy helpers, a
 *  thrown string, …) into GitError without changing its message. */
export function asGitError(err: unknown): GitError {
  if (err instanceof GitError) return err
  if (err instanceof HttpError) {
    const code: GitErrorCode =
      err.status === 404
        ? 'not-found'
        : err.status === 409
          ? 'conflict'
          : err.status === 403
            ? 'permission-denied'
            : err.status >= 500
              ? 'internal'
              : 'invalid-argument'
    return new GitError(code, err.message)
  }
  return new GitError('internal', err instanceof Error ? err.message : String(err))
}

export function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err
  const g = asGitError(err)
  const status =
    g.code === 'not-found'
      ? 404
      : g.code === 'permission-denied'
        ? 403
        : g.code === 'busy' || g.code === 'conflict' || g.code === 'worktree-exists'
          ? 409
          : g.code === 'internal'
            ? 500
            : 400
  return new HttpError(status, g.message)
}
