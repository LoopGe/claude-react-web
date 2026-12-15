// Host-side sandbox service: owns the configured mode and the optional
// backend, and hands the native core a per-call execution object. The host
// adapter supplies the platform's local backend (Windows ACL runner, Linux
// bwrap/Landlock, macOS Seatbelt); when none is usable, workspace-write fails
// closed at the first tool call instead of running unconfined.

import type { SandboxMode, SandboxStatus } from '../../shared/sandbox.js'
import type { NativeSandboxExecution, NativeSandboxPolicyInput } from '../providers/native/sandbox-types.js'
import type { SandboxExecutionPolicy, SandboxProvider } from './provider.js'
import { SandboxUnavailableError } from './unavailable.js'

export interface SandboxServiceOptions {
  /** A getter keeps the service aligned with a live config reload. */
  mode: SandboxMode | (() => SandboxMode)
  /** Absent = no enforcing backend on this host. */
  provider?: SandboxProvider
}

export class SandboxService {
  private readonly readMode: () => SandboxMode
  private readonly provider: SandboxProvider | undefined

  constructor(options: SandboxServiceOptions) {
    this.readMode = typeof options.mode === 'function' ? options.mode : () => options.mode as SandboxMode
    this.provider = options.provider
  }

  /** Live configured mode (the config binding is rebuilt on reload). */
  mode(): SandboxMode {
    return this.readMode()
  }

  /** Session-visible status, or undefined when the sandbox is off. */
  status(): SandboxStatus | undefined {
    if (this.mode() === 'off') return undefined
    if (this.provider === undefined) {
      return {
        mode: 'workspace-write',
        backend: null,
        unavailableReason: 'no sandbox backend is available on this host',
      }
    }
    return {
      mode: 'workspace-write',
      enforcement: this.provider.enforcement,
      backend: this.provider.backend,
    }
  }

  /** Resolve one call. Undefined = off (spawn raw). In workspace-write the
   *  object always exists; confine() rejects if the backend is missing. */
  executionFor(input: NativeSandboxPolicyInput): NativeSandboxExecution | undefined {
    if (this.mode() === 'off') return undefined
    const provider = this.provider
    const policy: SandboxExecutionPolicy = {
      mode: 'workspace-write',
      workspaceRoot: input.cwd,
      writableRoots: input.writableRoots ?? [],
      sessionId: input.sessionId,
    }
    return {
      mode: 'workspace-write',
      workspaceRoot: input.cwd,
      writableRoots: policy.writableRoots,
      async confine(argv) {
        if (provider === undefined) {
          throw new SandboxUnavailableError('no sandbox backend is available on this host')
        }
        const confined = await provider.confine(argv, policy)
        return { argv: confined.argv, env: confined.env, enforcement: confined.enforcement }
      },
    }
  }

  async release(sessionId: string): Promise<void> {
    await this.provider?.releaseSession(sessionId)
  }
}