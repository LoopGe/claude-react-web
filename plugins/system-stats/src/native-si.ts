// `systeminformation`-shaped facade over the Windows system-stats helper.
//
// `collectSnapshot` asks six probes concurrently (load, mem, disks, graphics,
// temperature, brand). The helper answers one snapshot per request, so this
// adapter coalesces concurrent reads onto one in-flight sample and keeps it
// for a tiny TTL; every probe in the same sample therefore costs one stdio
// round-trip, not six.

import type { RawSnapshot, Si } from './collect.js'
import type { StatsHelperRequestClient } from './helper-client.js'

export const DEFAULT_SAMPLE_TTL_MS = 50

export interface NativeSi extends Si {
  cpu(): Promise<{ brand?: string }>
  /** True when the sample load failed since the last call; the caller uses
   *  this to switch to the legacy backend after an error. */
  consumeFailure(): boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Validate and normalize the helper's snapshot JSON, dropping malformed
 *  fields rather than trusting the executable blindly. Throws when the
 *  response is not a metrics object at all. */
export function normalizeSnapshot(raw: unknown): RawSnapshot {
  if (!isRecord(raw)) throw new Error('stats helper returned a non-object snapshot')
  const hasKnown =
    'cpu' in raw || 'mem' in raw || 'disks' in raw || 'gpus' in raw || 'cpuTemp' in raw
  if (!hasKnown) throw new Error('stats helper snapshot contains no metrics')
  const out: RawSnapshot = {}

  if (isRecord(raw.cpu)) {
    const load = finite(raw.cpu.currentLoad)
    if (load !== undefined) {
      const brand =
        typeof raw.cpu.brand === 'string' && raw.cpu.brand.trim() !== '' ? raw.cpu.brand.trim() : undefined
      out.cpu = { currentLoad: clamp(load, 0, 100), ...(brand !== undefined ? { brand } : {}) }
    }
  }

  if (isRecord(raw.mem)) {
    const total = finite(raw.mem.total)
    const used = finite(raw.mem.used)
    if (total !== undefined && used !== undefined && total > 0 && total >= 0 && used >= 0) {
      out.mem = { total, used: clamp(used, 0, total) }
    }
  }

  if (Array.isArray(raw.disks)) {
    const disks: NonNullable<RawSnapshot['disks']> = []
    for (const item of raw.disks) {
      if (!isRecord(item)) continue
      const size = finite(item.size)
      const used = finite(item.used)
      if (typeof item.fs !== 'string' || typeof item.mount !== 'string' || size === undefined || used === undefined) {
        continue
      }
      if (size < 0 || used < 0) continue
      disks.push({ fs: item.fs, mount: item.mount, size, used: clamp(used, 0, size) })
    }
    out.disks = disks
  }

  if (Array.isArray(raw.gpus)) {
    const gpus: NonNullable<RawSnapshot['gpus']> = []
    for (const item of raw.gpus) {
      if (!isRecord(item)) continue
      const utilization = finite(item.utilizationGpu)
      const temperature = finite(item.temperatureGpu)
      const model = typeof item.model === 'string' && item.model.trim() !== '' ? item.model.trim() : undefined
      gpus.push({
        ...(model !== undefined ? { model } : {}),
        ...(utilization !== undefined ? { utilizationGpu: clamp(utilization, 0, 100) } : {}),
        ...(temperature !== undefined ? { temperatureGpu: temperature } : {}),
      })
    }
    out.gpus = gpus
  }

  const cpuTemp = finite(raw.cpuTemp)
  if (cpuTemp !== undefined) out.cpuTemp = cpuTemp

  return out
}

export function createNativeSi(
  client: StatsHelperRequestClient,
  options: { ttlMs?: number } = {},
): NativeSi {
  const ttlMs = options.ttlMs ?? DEFAULT_SAMPLE_TTL_MS
  let cached: { at: number; snapshot: RawSnapshot } | null = null
  let inflight: Promise<RawSnapshot> | null = null
  let lastFailed = false

  const load = (): Promise<RawSnapshot> => {
    if (cached && Date.now() - cached.at <= ttlMs) return Promise.resolve(cached.snapshot)
    if (inflight) return inflight
    inflight = client
      .sample()
      .then(
        (raw) => {
          const snapshot = normalizeSnapshot(raw)
          cached = { at: Date.now(), snapshot }
          return snapshot
        },
        (err: unknown) => {
          lastFailed = true
          cached = null
          throw err instanceof Error ? err : new Error(String(err))
        },
      )
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  const requireSnapshot = async (): Promise<RawSnapshot> => load()

  return {
    async currentLoad() {
      const snapshot = await requireSnapshot()
      if (!snapshot.cpu) throw new Error('cpu metrics unavailable')
      return { currentLoad: snapshot.cpu.currentLoad }
    },
    async mem() {
      const snapshot = await requireSnapshot()
      if (!snapshot.mem) throw new Error('memory metrics unavailable')
      return { total: snapshot.mem.total, used: snapshot.mem.used }
    },
    async fsSize() {
      const snapshot = await requireSnapshot()
      return snapshot.disks ?? []
    },
    async graphics() {
      const snapshot = await requireSnapshot()
      return { controllers: snapshot.gpus ?? [] }
    },
    async cpuTemperature() {
      const snapshot = await requireSnapshot()
      return { main: snapshot.cpuTemp ?? null }
    },
    async cpu() {
      const snapshot = await requireSnapshot()
      return { brand: snapshot.cpu?.brand }
    },
    consumeFailure() {
      const failed = lastFailed
      lastFailed = false
      return failed
    },
  }
}
