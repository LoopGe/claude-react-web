// Per-host materialization record for an App Plugin. It answers "which
// version has this host loaded, from which directory, with which manifest"
// and carries host-local diagnostics. User intent (enabled, grants) lives in
// desired.json; runtime state lives in memory.

import type { AppPluginRecord, PluginSourceMode } from '../../shared/app-plugins/runtime-state.js'

export interface AppPluginHostRecord {
  id: string
  /** Active version for this host; absent for a failed/never-materialized
   *  desired plugin. This is the pointer into the shared artifact store. */
  installedVersion?: string
  resolvedSourcePath: string
  /** Provenance directory for a copied/linked local install. */
  sourceDir?: string
  mode: PluginSourceMode
  manifestHash: string
  manifest: unknown
  installedAt: number
  updatedAt: number
  lastError?: string
  lastErrorAt?: number
  crashTimestamps?: number[]
}

export interface AppPluginHostDoc {
  version: 1
  host: 'web' | 'desktop'
  records: Record<string, AppPluginHostRecord>
  lastUpdatedAt: number
  /** Heartbeat for cross-host artifact GC; older registries fall back to
   *  their file mtime. */
  lastSeenAt?: number
}

export function emptyHostDoc(host: 'web' | 'desktop'): AppPluginHostDoc {
  return { version: 1, host, records: {}, lastUpdatedAt: 0 }
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function mode(value: unknown): PluginSourceMode {
  return value === 'store' || value === 'dev-linked' || value === 'legacy' ? value : 'legacy'
}

export function coerceHostRecord(raw: unknown, fallbackId: string): AppPluginHostRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const id = typeof obj.id === 'string' && obj.id ? obj.id : fallbackId
  if (!id) return null
  const path = typeof obj.resolvedSourcePath === 'string'
    ? obj.resolvedSourcePath
    : typeof obj.sourcePath === 'string' ? obj.sourcePath : ''
  if (!path) return null
  return {
    id,
    ...(typeof obj.installedVersion === 'string' && obj.installedVersion
      ? { installedVersion: obj.installedVersion }
      : {}),
    resolvedSourcePath: path,
    ...(typeof obj.sourceDir === 'string' ? { sourceDir: obj.sourceDir } : {}),
    mode: mode(obj.mode),
    manifestHash: typeof obj.manifestHash === 'string' ? obj.manifestHash : '',
    manifest: obj.manifest,
    installedAt: num(obj.installedAt, num(obj.updatedAt)),
    updatedAt: num(obj.updatedAt),
    ...(typeof obj.lastError === 'string' ? { lastError: obj.lastError } : {}),
    ...(typeof obj.lastErrorAt === 'number' ? { lastErrorAt: num(obj.lastErrorAt) } : {}),
    ...(Array.isArray(obj.crashTimestamps)
      ? { crashTimestamps: obj.crashTimestamps.filter((t): t is number => typeof t === 'number') }
      : {}),
  }
}

export function parseHostDoc(raw: string): AppPluginHostRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const obj = parsed as Record<string, unknown>
  const records = obj.records
  if (!records || typeof records !== 'object' || Array.isArray(records)) return []
  const out: AppPluginHostRecord[] = []
  for (const [id, value] of Object.entries(records as Record<string, unknown>)) {
    const record = coerceHostRecord(value, id)
    if (record && record.id === id) out.push(record)
  }
  return out
}

export function hostRecordFromMerged(
  record: AppPluginRecord,
  previous: AppPluginHostRecord | undefined,
  now: number,
): AppPluginHostRecord {
  const installedVersion = record.installedVersion || undefined
  return {
    id: record.id,
    ...(installedVersion === undefined ? {} : { installedVersion }),
    resolvedSourcePath: record.source.path,
    ...(record.source.sourceDir === undefined ? {} : { sourceDir: record.source.sourceDir }),
    mode: record.source.mode ?? 'legacy',
    manifestHash: record.manifestHash,
    manifest: record.manifest,
    installedAt: previous?.installedAt ?? record.source.addedAt ?? now,
    updatedAt: now,
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
    ...(record.lastError === undefined ? {} : { lastErrorAt: now }),
    ...(record.crashTimestamps === undefined ? {} : { crashTimestamps: [...record.crashTimestamps] }),
  }
}