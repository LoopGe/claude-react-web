// Linux bwrap backend (S6). bubblewrap mounts the host tree read-only and
// rebinds the workspace-write roots writable, with a private PID namespace and
// a fresh ephemeral /tmp. bwrap is preferred over Landlock when available: its
// mount profile is closest to the mode vocabulary and needs no ABI negotiation.

import { spawnSync } from 'node:child_process'
import { workspaceWritableRoots } from './roots.js'
import type { SandboxConfinedArgv, SandboxExecutionPolicy, SandboxProvider } from './provider.js'

const BASE_ARGS = [
  '--ro-bind', '/', '/',
  '--dev', '/dev',
  '--unshare-pid',
  '--proc', '/proc',
  '--die-with-parent',
]

/** The bwrap profile arguments for one policy (before the `--` separator). */
export function bwrapProfileArgs(policy: SandboxExecutionPolicy): string[] {
  return [
    ...BASE_ARGS,
    '--tmpfs', '/tmp',
    ...workspaceWritableRoots(policy).flatMap((root) => ['--bind', root, root]),
  ]
}

/** Functional probe: apply the read-only base profile around `true`. */
export function probeBwrap(options: { bwrap?: string; timeoutMs?: number } = {}): boolean {
  const result = spawnSync(options.bwrap ?? 'bwrap', [...BASE_ARGS, '--', 'true'], {
    timeout: options.timeoutMs ?? 5_000,
    stdio: 'ignore',
  })
  return result.status === 0
}

export function createBwrapProvider(options: { bwrap?: string } = {}): SandboxProvider {
  const bwrap = options.bwrap ?? 'bwrap'
  return {
    backend: 'bwrap',
    enforcement: 'full',
    async confine(argv: readonly string[], policy: SandboxExecutionPolicy): Promise<SandboxConfinedArgv> {
      return {
        argv: [bwrap, ...bwrapProfileArgs(policy), '--', ...argv],
        env: process.env,
        enforcement: 'full',
        denialSignatures: ['read-only file system'],
        runnerFailure: { stderrPrefix: 'bwrap: ' },
      }
    },
    releaseSession() {},
  }
}