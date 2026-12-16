// Resolves the fixed user-global instruction roots: the harness state dir
// (<stateDir>/AGENTS.md) and the shared ~/.agents root (same root as the
// agents-user skills root). Host-owned policy: not configuration, not env;
// tests inject stateDir/home.

import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  AGENTS_GLOBAL_DIR_KEY,
  USER_GLOBAL_DIR_KEY,
} from '../providers/native/vocabulary/instruction-files.js'

export interface UserInstructionRoot {
  readonly dir: string
  readonly dirKey: string
}

export interface ResolveUserInstructionRootsOptions {
  /** Harness state dir; omitted = only the shared ~/.agents root. */
  stateDir?: string
  /** Home directory override for tests; defaults to os.homedir(). */
  home?: string
}

/** Precedence order: state dir (user-global), then ~/.agents (agents-global).
 *  Roots resolving to the same directory are deduplicated, keeping the first
 *  (so `--state-dir ~/.agents` reads once under the state-dir identity). */
export function resolveUserInstructionRoots(opts: ResolveUserInstructionRootsOptions = {}): UserInstructionRoot[] {
  const home = opts.home ?? homedir()
  const roots: UserInstructionRoot[] = []
  const add = (dir: string, dirKey: string): void => {
    const resolved = resolve(dir)
    if (roots.some((root) => root.dir === resolved)) return
    roots.push({ dir: resolved, dirKey })
  }
  if (opts.stateDir !== undefined && opts.stateDir.trim() !== '') add(opts.stateDir, USER_GLOBAL_DIR_KEY)
  add(join(home, '.agents'), AGENTS_GLOBAL_DIR_KEY)
  return roots
}

/** Logical directory key for one user-scope instruction file under these
 *  roots. A user file outside both roots (e.g. the Claude memory plugin's
 *  ~/.claude/CLAUDE.md) falls back to the harness user-global key. */
export function userInstructionDirKey(filePath: string, roots: readonly UserInstructionRoot[]): string {
  const dir = dirname(resolve(filePath))
  return roots.find((root) => root.dir === dir)?.dirKey ?? USER_GLOBAL_DIR_KEY
}