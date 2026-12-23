// Windows ACL provider for the host sandbox seam (S3/S6).
//
// The provider itself does no FFI: it only builds the runner argv. The runner
// is a separate process: either the native Rust executable
// (native/prebuilds/win32-x64/crw-sandbox-runner.exe) or, during migration,
// the bundled Node/Electron-as-Node script. Keeping the runner out-of-process
// lets the host stay responsive and lets killTree() reap the whole runner tree.

import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalSandboxPath } from './paths.js'
import { isLegacyScriptRunner, resolveNativeRunnerExePath } from './native-runner.js'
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
  /** Explicit runner entry (tests / unusual hosts). Native exe by default,
   *  legacy Node script when the path ends with .mjs/.js. */
  runnerEntry?: string
  /** Root for the runner's per-command private temp dirs. Created lazily. */
  tempRoot?: string
}

/** Legacy bundled Node runner next to the built server/desktop entry. */
function legacyRunnerEntry(): string | undefined {
  // Bundled entry: dist/sandbox-runner.mjs (web) or
  // dist/desktop/sandbox-runner.mjs (desktop main.mjs).
  const bundled = fileURLToPath(new URL('./sandbox-runner.mjs', import.meta.url))
  if (existsSync(bundled)) return bundled
  // Dev fallback: the server CLI entry, spawned with the inherited execArgv
  // (tsx loader) and the hidden __sandbox-run subcommand.
  const cli = process.argv[1]
  if (cli && existsSync(cli) && !/[\\/]node_modules[\\/]/.test(cli)) return cli
  return undefined
}

function defaultRunnerEntry(): string | undefined {
  const override = process.env.CRW_SANDBOX_RUNNER
  if (override) return existsSync(override) ? override : undefined
  const native = resolveNativeRunnerExePath()
  if (native) return native
  return legacyRunnerEntry()
}

export function createWindowsAclProvider(options: WindowsAclProviderOptions = {}): SandboxProvider | undefined {
  if (process.platform !== 'win32') return undefined
  const tempRoot = options.tempRoot ?? join(tmpdir(), 'claude-react-web-sandbox')
  return {
    backend: 'windows-acl',
    enforcement: 'partial',
    async confine(argv: readonly string[], policy: SandboxExecutionPolicy): Promise<SandboxConfinedArgv> {
      const entry = options.runnerEntry ?? defaultRunnerEntry()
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
      if (!isLegacyScriptRunner(entry)) {
        // Native exe: direct argv, no Node/Electron-as-Node indirection.
        return {
          argv: [entry, ...runnerArgs],
          env: process.env,
          enforcement: 'partial',
          denialSignatures: DENIAL_SIGNATURES,
          runnerFailure: RUNNER_FAILURE,
        }
      }
      const entryIsCli = basename(entry).startsWith('cli.')
      const prefix = entryIsCli ? ['__sandbox-run'] : []
      const electron = Boolean(process.versions.electron)
      const spawnArgv = electron
        // Electron's process.execPath is the Electron binary; the runner is a
        // plain Node script, so run it as Node via ELECTRON_RUN_AS_NODE.
        ? [process.execPath, entry, ...prefix, ...runnerArgs]
        : [process.execPath, ...process.execArgv, entry, ...prefix, ...runnerArgs]
      return {
        argv: spawnArgv,
        env: electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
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
