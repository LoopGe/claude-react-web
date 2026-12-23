// Windows ACL provider for the host sandbox seam.
//
// The provider itself does no FFI: it only builds the native runner argv. The
// runner (native/prebuilds/win32-x64/crw-sandbox-runner.exe) is a separate
// process: it creates the restricted token, materializes the workspace/temp
// grants, spawns the real command and mirrors its exit code. Keeping the
// runner out-of-process is what lets the host stay responsive and lets
// killTree() reap the whole runner tree.

import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalSandboxPath } from './paths.js'
import { resolveNativeRunnerExePath } from './native-runner.js'
import type { SandboxConfinedArgv, SandboxExecutionPolicy, SandboxProvider } from '../provider.js'

/** The Windows ACL backend's denial dialect (kept for S4's denial marker). */
const DENIAL_SIGNATURES = [
  'access is denied',
  'access to the path',
  'permission denied',
  'operation not permitted',
] as const

const RUNNER_FAILURE = { exitCodes: [127] as const, stderrPrefix: 'windows-acl-run:' }

export interface WindowsAclProviderOptions {
  /** Explicit native runner executable (tests / unusual hosts). */
  runnerEntry?: string
  /** Root for the runner's per-command private temp dirs. Created lazily. */
  tempRoot?: string
}

export function createWindowsAclProvider(options: WindowsAclProviderOptions = {}): SandboxProvider | undefined {
  if (process.platform !== 'win32') return undefined
  const tempRoot = options.tempRoot ?? join(tmpdir(), 'claude-react-web-sandbox')
  return {
    backend: 'windows-acl',
    enforcement: 'partial',
    async confine(argv: readonly string[], policy: SandboxExecutionPolicy): Promise<SandboxConfinedArgv> {
      const entry = options.runnerEntry ?? resolveNativeRunnerExePath()
      if (entry === undefined) {
        throw new Error('sandbox runner entry is unavailable (rebuild the app or set CRW_SANDBOX_RUNNER)')
      }
      mkdirSync(tempRoot, { recursive: true })
      const workspaceRoot = canonicalSandboxPath(policy.workspaceRoot)
      const canonicalTemp = canonicalSandboxPath(tempRoot)
      const runnerArgs = [
        '--workspace', workspaceRoot,
        '--temp', canonicalTemp,
        '--mode', 'workspace-write',
        // NOTE: writableRoots (additional directories) are deliberately NOT
        // passed — the Windows process backend grants the workspace + private
        // temp only; the file tools honor additional directories separately.
        '--',
        ...argv,
      ]
      return {
        argv: [entry, ...runnerArgs],
        env: process.env,
        enforcement: 'partial',
        denialSignatures: DENIAL_SIGNATURES,
        runnerFailure: RUNNER_FAILURE,
      }
    },
    releaseSession() {
      // The runner owns and removes its per-command private temp dir; the
      // workspace ACE is the standing cross-session reuse cache.
    },
  }
}
