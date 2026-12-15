// macOS Seatbelt backend (S6): sandbox-exec applies an allow-default SBPL
// profile that denies every file write except /dev/null and the canonical
// writable roots (workspace, additional directories, /tmp and the per-user
// temp directory).

import { spawnSync } from 'node:child_process'
import { seatbeltWritableRoots } from './roots.js'
import type { SandboxConfinedArgv, SandboxExecutionPolicy, SandboxProvider } from './provider.js'

const BASE_FORMS = [
  '(version 1)',
  '(allow default)',
  '(deny file-write*)',
  '(allow file-write* (literal "/dev/null"))',
]

function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/** The SBPL profile for one policy. */
export function seatbeltProfile(policy: SandboxExecutionPolicy): string {
  const roots = seatbeltWritableRoots(policy)
  const forms = roots.length > 0
    ? [...BASE_FORMS, `(allow file-write* ${roots.map((root) => `(subpath ${sbplString(root)})`).join(' ')})`]
    : BASE_FORMS
  return forms.join(' ')
}

/** The sandbox-exec arguments for one policy (before the `--` separator). */
export function seatbeltProfileArgs(policy: SandboxExecutionPolicy): string[] {
  return ['-p', seatbeltProfile(policy)]
}

/** Functional probe: apply the base deny-write profile around `true`. */
export function probeSeatbelt(options: { seatbeltExec?: string; timeoutMs?: number } = {}): boolean {
  const result = spawnSync(options.seatbeltExec ?? 'sandbox-exec', [
    '-p', BASE_FORMS.join(' '),
    '--', 'true',
  ], {
    timeout: options.timeoutMs ?? 5_000,
    stdio: 'ignore',
  })
  return result.status === 0
}

export interface SeatbeltProviderOptions {
  seatbeltExec?: string
}

export function createSeatbeltProvider(options: SeatbeltProviderOptions = {}): SandboxProvider {
  const seatbeltExec = options.seatbeltExec ?? 'sandbox-exec'
  return {
    backend: 'seatbelt',
    enforcement: 'full',
    async confine(argv: readonly string[], policy: SandboxExecutionPolicy): Promise<SandboxConfinedArgv> {
      return {
        argv: [seatbeltExec, ...seatbeltProfileArgs(policy), '--', ...argv],
        env: process.env,
        enforcement: 'full',
        denialSignatures: ['operation not permitted'],
        runnerFailure: { stderrPrefix: 'sandbox-exec: ' },
      }
    },
    releaseSession() {},
  }
}