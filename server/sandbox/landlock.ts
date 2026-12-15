// Linux Landlock backend (S6): the fallback when bwrap is unavailable. The
// launcher (the prebuilt binary shipped by the optional
// @deepseek-ai/node-addon-system-linux-* packages, BSD-3-Clause) sets
// no_new_privs, installs a Landlock allow-list ruleset on itself and execs the
// command; descendants inherit it. Older kernels enforce only a subset of the
// launcher's access rights; its probe and runs report `partial` enforcement.

import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import type { SandboxEnforcement } from '../../shared/sandbox.js'
import { workspaceWritableRoots } from './roots.js'
import type { SandboxConfinedArgv, SandboxExecutionPolicy, SandboxProvider } from './provider.js'

export const LANDLOCK_LAUNCHER_BIN = 'landlock-run'
/** Every launcher-level failure exits this code without exec'ing the command. */
export const LANDLOCK_FAILURE_EXIT = 125

const PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  'linux-x64': '@deepseek-ai/node-addon-system-linux-x64',
  'linux-arm64': '@deepseek-ai/node-addon-system-linux-arm64',
}

/** Resolve the prebuilt launcher from the host's optional platform package. */
export function resolveLandlockLauncher(
  platform: string = process.platform,
  arch: string = process.arch,
  requireResolve: (specifier: string) => string = createRequire(import.meta.url).resolve,
): string | undefined {
  const pkg = PLATFORM_PACKAGES[`${platform}-${arch}`]
  if (pkg === undefined) return undefined
  let pkgJson: string
  try {
    pkgJson = requireResolve(`${pkg}/package.json`)
  } catch {
    return undefined
  }
  const candidate = join(dirname(pkgJson), 'bin', LANDLOCK_LAUNCHER_BIN)
  // Desktop packages unpack native executables next to app.asar; spawning a
  // path inside the archive cannot execute, so use the unpacked twin.
  const unpacked = candidate.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
  return unpacked !== candidate && existsSync(unpacked) ? unpacked : candidate
}

/** Map a launcher `--probe` exit/report to enforcement or unusable. */
export function parseLandlockProbe(status: number | null, stdout: string): SandboxEnforcement | 'unusable' {
  if (status !== 0) return 'unusable'
  return /partially enforced/.test(stdout) ? 'partial' : 'full'
}

/** Functional probe: `landlock-run --probe` builds and enforces a ruleset. */
export function probeLandlock(launcher: string, options: { timeoutMs?: number } = {}): SandboxEnforcement | 'unusable' {
  const result = spawnSync(launcher, ['--probe'], {
    timeout: options.timeoutMs ?? 5_000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return parseLandlockProbe(result.status, typeof result.stdout === 'string' ? result.stdout : '')
}

/** The Landlock grant arguments for one policy (before the `--` separator). */
export function landlockGrantArgs(policy: SandboxExecutionPolicy): string[] {
  const readWrite = ['/dev/null', '/tmp', ...workspaceWritableRoots(policy)]
  return ['--ro', '/', ...readWrite.flatMap((root) => ['--rw', root])]
}

export interface LandlockProviderOptions {
  launcher: string
  enforcement: SandboxEnforcement
}

export function createLandlockProvider(options: LandlockProviderOptions): SandboxProvider {
  const { launcher, enforcement } = options
  return {
    backend: 'landlock',
    enforcement,
    async confine(argv: readonly string[], policy: SandboxExecutionPolicy): Promise<SandboxConfinedArgv> {
      return {
        argv: [launcher, ...landlockGrantArgs(policy), '--', ...argv],
        env: process.env,
        enforcement,
        denialSignatures: ['permission denied'],
        runnerFailure: { exitCodes: [LANDLOCK_FAILURE_EXIT], stderrPrefix: 'landlock-run: ' },
      }
    },
    releaseSession() {},
  }
}