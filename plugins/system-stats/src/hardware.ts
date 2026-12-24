// Hardware collector selection for the system-stats service: on Windows with
// the native helper present, samples come from the persistent helper (no
// PowerShell/WMI per sample); otherwise (or if the helper fails) the legacy
// `systeminformation` + PDH/PowerShell path is used. The native collector
// disables itself and disposes its helper on the first failed sample so a
// broken executable cannot keep spawning every cadence.

import { existsSync } from 'node:fs'
import si from 'systeminformation'
import { collectSnapshot } from './collect.js'
import type { RawSnapshot } from './collect.js'
import { StatsHelperClient, resolveHelperPath, type StatsHelperRequestClient } from './helper-client.js'
import { createNativeSi } from './native-si.js'
import { createPdhGpuUtilProbe } from './pdh.js'
import { withSensorCache } from './sensor-cache.js'

export interface HardwareCollector {
  collect(disks: string[]): Promise<RawSnapshot>
  dispose(): void
}

export interface NativeCollectorOptions {
  platform?: NodeJS.Platform
  helperPath?: string
  exists?: (path: string) => boolean
  createClient?: (helperPath: string) => StatsHelperRequestClient
  legacy?: () => HardwareCollector
  onFallback?: () => void
}

/** The legacy backend: systeminformation plus the Windows PDH PowerShell
 *  probe/CPU temperature/brand TTL caches. Used off Windows and as fallback. */
export function createLegacyCollector(): HardwareCollector {
  const pdh = process.platform === 'win32' ? createPdhGpuUtilProbe() : null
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
    collect: (disks) =>
      collectSnapshot({
        si,
        disks,
        gpuUtil: pdh ? (signal) => pdh.probe(signal) : undefined,
        cpuTempProbe,
        cpuBrandProbe,
      }),
    dispose: () => {},
  }
}

/** Build the native collector when on Windows and the helper executable is
 *  present; returns null so the caller can use the legacy collector. */
export function createNativeCollector(options: NativeCollectorOptions = {}): HardwareCollector | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null
  const helperPath = options.helperPath ?? resolveHelperPath(import.meta.url)
  const exists = options.exists ?? existsSync
  if (!exists(helperPath)) return null

  const client = (options.createClient ?? ((path: string) => new StatsHelperClient({ helperPath: path })))(helperPath)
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

  let disabled = false
  let legacy: HardwareCollector | null = null
  const legacyFactory = options.legacy ?? createLegacyCollector
  const getLegacy = (): HardwareCollector => {
    legacy ??= legacyFactory()
    return legacy
  }

  return {
    async collect(disks) {
      if (disabled) return getLegacy().collect(disks)
      const snapshot = await collectSnapshot({ si: nativeSi, disks, cpuTempProbe, cpuBrandProbe })
      if (!nativeSi.consumeFailure()) return snapshot
      disabled = true
      client.dispose()
      options.onFallback?.()
      return getLegacy().collect(disks)
    },
    dispose() {
      client.dispose()
      legacy?.dispose()
    },
  }
}
