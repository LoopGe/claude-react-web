// Git Host API adapter.
//
// Read/write access is scoped to a session's cwd. Every call goes through
// GitGateway, which resolves cwd from the session id, asserts the plugin's
// permission (including per-operation allowlists), applies the confirm policy,
// serializes writes per repo, and emits one post-write snapshot event.
//
// No raw `runGit` is exposed. The legacy read(op) method remains as a
// compatibility shim for existing plugins while `forSession` is the new API.

import type { PermissionChecker } from '../permission-manager.js'
import type { GitGateway } from '../../git/gateway.js'
import type { SessionGitApi } from '../../../shared/git-api.js'

export class GitAdapter {
  constructor(
    private readonly checker: PermissionChecker,
    private readonly gateway: GitGateway,
    private readonly pluginId: string,
  ) {}

  forSession(sessionId: string): SessionGitApi {
    return this.gateway.forPlugin(sessionId, this.pluginId, this.checker)
  }

  /** @deprecated compatibility shim; new plugins use forSession(sessionId). */
  async read(op: 'status' | 'diff' | 'log', sessionId: string, params?: { path?: string; limit?: number }): Promise<unknown> {
    const git = this.forSession(sessionId)
    switch (op) {
      case 'status':
        return git.status()
      case 'diff':
        return git.diff({ path: params?.path ?? '', staged: false })
      case 'log':
        return git.log({ limit: params?.limit ?? 20 })
    }
  }
}
