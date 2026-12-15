// The host-side sandbox provider contract. S2 ships the seam and a service
// that fails closed without a backend; S3 registers the Windows ACL runner and
// S6 the POSIX backends (bwrap / Landlock on Linux, Seatbelt on macOS).

import type { SandboxBackend, SandboxEnforcement } from '../../shared/sandbox.js'
import type { NativeSandboxConfinedArgv } from '../providers/native/sandbox-types.js'

/** One capability call's file-effect policy. Resolved per call so a live cwd
 *  change and the calling run's (narrower) roots are honored. */
export interface SandboxExecutionPolicy {
  mode: 'workspace-write'
  /** Absolute session working directory at call time. */
  workspaceRoot: string
  /** Additional writable roots for this call (never the read-only roots). */
  writableRoots: readonly string[]
  sessionId: string
}

/** A provider's rewritten launch. `env` is the complete environment to spawn
 *  with (a provider may point TMP/TEMP at a private directory). */
export interface SandboxConfinedArgv extends NativeSandboxConfinedArgv {
  /** Case-insensitive stderr fragments a denial of THIS backend produces. */
  denialSignatures: readonly string[]
  /** Evidence that the runner itself failed before executing the command. */
  runnerFailure?: {
    /** Nonzero exit codes that gate the signature match; absent = any nonzero. */
    exitCodes?: readonly number[]
    stderrPrefix: string
  }
}

export interface SandboxProvider {
  readonly backend: SandboxBackend
  /** What this host's selected backend actually enforces. */
  readonly enforcement: SandboxEnforcement
  /** Wrap argv so it executes confined under the policy. Must reject (never
   *  return an unconfined argv) when enforcement is unavailable. */
  confine(argv: readonly string[], policy: SandboxExecutionPolicy): Promise<SandboxConfinedArgv>
  /** Release per-session state (private temp dir/grant). Best-effort. */
  releaseSession(sessionId: string): Promise<void> | void
}