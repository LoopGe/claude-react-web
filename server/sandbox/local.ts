// Platform selection for the host sandbox provider (S2 seam).
//
// Windows keeps the ACL restricted-token runner; Linux probes bwrap first and
// falls back to the prebuilt Landlock launcher; macOS probes sandbox-exec.
// Selection is cached for the process lifetime (the probes are one-shot facts),
// and a platform with no usable backend returns undefined so SandboxService
// reports fail-closed status instead of running commands unconfined.

import type { SandboxEnforcement } from '../../shared/sandbox.js'
import { createBwrapProvider, probeBwrap } from './bwrap.js'
import { createLandlockProvider, probeLandlock, resolveLandlockLauncher } from './landlock.js'
import { createSeatbeltProvider, probeSeatbelt } from './seatbelt.js'
import { createWindowsAclProvider } from './windows-acl/provider.js'
import type { SandboxProvider } from './provider.js'

export interface LocalSandboxSelectionOptions {
  /** Test hook: exercise another platform's chain on this host. */
  platform?: NodeJS.Platform | string
  /** Test hooks: replace the functional probes. */
  probeBwrap?: () => boolean
  probeLandlock?: (launcher: string) => SandboxEnforcement | 'unusable'
  probeSeatbelt?: (exec: string) => boolean
  /** Test hooks: explicit runner paths. `landlockLauncher: null` forces the
   *  no-launcher branch without touching the host package. */
  landlockLauncher?: string | null
  seatbeltExec?: string
  bwrapExec?: string
  /** Test hook: replace the Windows ACL provider factory. */
  createWindowsProvider?: () => SandboxProvider | undefined
}

/** Choose the platform's usable backend, probing in preference order. */
export function selectLocalSandboxProvider(options: LocalSandboxSelectionOptions = {}): SandboxProvider | undefined {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    return (options.createWindowsProvider ?? createWindowsAclProvider)()
  }
  if (platform === 'linux') {
    const bwrapExec = options.bwrapExec ?? 'bwrap'
    const bwrapUsable = (options.probeBwrap ?? (() => probeBwrap({ bwrap: bwrapExec })))()
    if (bwrapUsable) return createBwrapProvider({ bwrap: bwrapExec })
    const launcher = options.landlockLauncher === null
      ? undefined
      : options.landlockLauncher ?? resolveLandlockLauncher()
    if (launcher === undefined) return undefined
    const enforcement = (options.probeLandlock ?? ((path) => probeLandlock(path)))(launcher)
    if (enforcement === 'unusable') return undefined
    return createLandlockProvider({ launcher, enforcement })
  }
  if (platform === 'darwin') {
    const seatbeltExec = options.seatbeltExec ?? 'sandbox-exec'
    const usable = (options.probeSeatbelt ?? ((exec) => probeSeatbelt({ seatbeltExec: exec })))(seatbeltExec)
    return usable ? createSeatbeltProvider({ seatbeltExec }) : undefined
  }
  return undefined
}

let cached: SandboxProvider | null | undefined

/** Process-lifetime cached selection for the live host ports. */
export function createLocalSandboxProvider(): SandboxProvider | undefined {
  if (cached === undefined) cached = selectLocalSandboxProvider() ?? null
  return cached ?? undefined
}

/** Test hook: clear the process-lifetime selection cache. */
export function __resetLocalSandboxProviderForTest(): void {
  cached = undefined
}