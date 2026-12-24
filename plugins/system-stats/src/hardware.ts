// Hardware collector selection for the system-stats service.
//
// Windows uses ONLY the persistent native helper (no systeminformation, PDH
// PowerShell, or WMI fallback): a missing helper disables metrics, and a
// failed sample disposes the helper and retries it after a short cooldown.
// Non-Windows keeps the systeminformation backend (its Windows-only PDH probe
// was removed with the zero-shell-out cleanup).

import { existsSync } from 'node:fs'
import si from 'systeminformation'
import { collectSnapshot } from './collect.js'
import type { RawSnapshot } from './collect.js'
import { StatsHelperClient, resolveHelperPath, type StatsHelperRequestClient } from './helper-client.js'
import { createNativeSi, type NativeSi } from './native-si.js'
import { withSensorCache } from './sensor-cache.js'

export const DEFAULT_RETRY_AFTER_MS = 30_000

export interface HardwareCollector {
  collect(disks: string[]): Promise<RawSnapshot>
  dispose(): void
}

export interface NativeCollectorOptions {
  platform?: NodeJS.Platform
  helperPath?: string
  exists?: (path: string) => boolean
  createClient?: (helperPath: string) => StatsHelperRequestClient
  /** Called once per failed sample (before cooldown) for logging. */
  onFailure?: () => void
  retryAfterMs?: number
  now?: () => number
}

/** Collector that yields an empty snapshot; Windows uses this when the native
 *  helper executable is missing so no legacy shell-out backend can run. */
export function createEmptyCollector(): HardwareCollector {
  return {
    collect: async () => ({}),
    dispose: () => {},
  }
}

/** Non-Windows backend: systeminformation plus CPU temp/brand TTL caches. */
export function createLegacyCollector(): HardwareCollector {
  const cpuTempProbe = withSensorCache(
    () =>
      si
        .cpuTemperature()
        .then(
          (t) => (t && typeof t.main === 'number' && Number.isFinite(t.main) ? t.main : undefined),
          () => undefined,
        ),
    10_000,
  )
  const cpuBrandProbe = withSensorCache(
    () =>
      si
        .cpu()
        .then(
          (c) => (c && typeof c.brand === 'string' && c.brand.trim() ? c.brand.trim() : undefined),
          () => undefined,
        ),
    3600_000,
  )
  return {
    collect: (disks) => collectSnapshot({ si, disks, cpuTempProbe, cpuBrandProbe }),
    dispose: () => {},
  }
}

interface NativeSession {
  client: StatsHelperRequestClient
  si: NativeSi
  cpuTempProbe: () => Promise<number | undefined>
  cpuBrandProbe: () => Promise<string | undefined>
}

/** Build the Windows native collector when the helper executable is present;
 *  returns null when off Windows or the helper file is missing. */
export function createNativeCollector(options: NativeCollectorOptions = {}): HardwareCollector | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null
  const helperPath = options.helperPath ?? resolveHelperPath(import.meta.url)
  const exists = options.exists ?? existsSync
  if (!exists(helperPath)) return null

  const createClient =
    options.createClient ?? ((path: string) => new StatsHelperClient({ helperPath: path }))
  const retryAfterMs = options.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
  const now = options.now ?? (() => Date.now())

  let session: NativeSession | null = null
  let retryAt = 0

  const makeSession = (): NativeSession => {
    const client = createClient(helperPath)
    const nativeSi = createNativeSi(client)
    const cpuTempProbe = withSensorCache(
      () =>
        nativeSi
          .cpuTemperature()
          .then(
            (t) => (t && typeof t.main === 'number' && Number.isFinite(t.main) ? t.main : undefined),
            () => undefined,
          ),
      10_000,
    )
    const cpuBrandProbe = withSensorCache(
      () =>
        nativeSi
          .cpu()
          .then(
            (c) => (c && typeof c.brand === 'string' && c.brand.trim() ? c.brand.trim() : undefined),
            () => undefined,
          ),
      3600_000,
    )
    return { client, si: nativeSi, cpuTempProbe, cpuBrandProbe }
  }

  const dropSession = (): void => {
    const current = session
    session = null
    try {
      current?.client.dispose()
    } catch {
      // Best-effort cleanup; the next sample retries after cooldown.
    }
  }

  return {
    async collect(disks) {
      if (session === null) {
        if (now() < retryAt) return {}
        try {
          session = makeSession()
        } catch {
          retryAt = now() + retryAfterMs
          options.onFailure?.()
          return {}
        }
      }
      const current = session
      try {
        const snapshot = await collectSnapshot({
          si: current.si,
          disks,
          cpuTempProbe: current.cpuTempProbe,
          cpuBrandProbe: current.cpuBrandProbe,
        })
        if (!current.si.consumeFailure()) return snapshot
      } catch {
        // collectSnapshot normally absorbs probe failures; a thrown path is
        // treated the same as a failed helper sample.
      }
      // Failed sample: never fall back to systeminformation/PDH on Windows.
      dropSession()
      retryAt = now() + retryAfterMs
      options.onFailure?.()
      return {}
    },
    dispose() {
      dropSession()
      retryAt = 0
    },
  }
}
