// Neutral per-call sandbox types inside the native provider.
//
// The host injects a NativeSandboxPort (ports.ts); the native core never
// imports server/sandbox. A tool receives a resolved NativeSandboxExecution
// through ToolContext and asks it to rewrite the child argv/env. `undefined`
// means the sandbox is off (or bypassPermissions): spawn raw.

import type { SandboxEnforcement, SandboxMode } from '../../../shared/sandbox.js'

export interface NativeSandboxPolicyInput {
  /** The owning session (temp-directory lifecycle / grant identity). */
  sessionId: string
  /** The call's working directory; a session may change cwd between turns. */
  cwd: string
  /** Extra writable roots for this call (the same roots the file tools get:
   *  additional directories, plus the auto-memory own dir on the main thread). */
  writableRoots?: readonly string[]
}

export interface NativeSandboxConfinedArgv {
  /** The argv to spawn instead of the caller's own. */
  argv: string[]
  /** The environment to spawn with (TMP/TEMP may point at the private temp). */
  env: NodeJS.ProcessEnv
  enforcement: SandboxEnforcement
}

export interface NativeSandboxExecution {
  readonly mode: Exclude<SandboxMode, 'off'>
  readonly workspaceRoot: string
  readonly writableRoots: readonly string[]
  /** Rewrite one child argv. A configured sandbox whose backend is missing
   *  rejects (the caller fails closed and spawns nothing). */
  confine(argv: readonly string[]): Promise<NativeSandboxConfinedArgv>
}

/** The model-facing fail-closed result every shell tool returns when confine()
 *  rejects: the command never ran. */
export function sandboxUnavailableText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `SANDBOX_UNAVAILABLE: ${message}`
}