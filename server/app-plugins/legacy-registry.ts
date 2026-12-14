// Parsing for the pre-split, shared App Plugin registry. Migration reads it
// once and writes desired.json + hosts/web/registry.json; the live manager
// never reads this file again.

import { normalisePermissions, type PermissionSpec } from '../../shared/app-plugins/permissions.js'
import type { AppPluginRecord } from '../../shared/app-plugins/runtime-state.js'

interface LegacyRegistryShape {
  version?: number
  plugins?: Record<string, unknown>
}

const KNOWN_STATES = new Set([
  'disabled',
  'inactive',
  'activating',
  'active',
  'deactivating',
  'crashed',
  'quarantined',
  'incompatible',
  'permission-required',
  'corrupted',
])

function coerceSource(source: Record<string, unknown> | undefined): AppPluginRecord['source'] | null {
  if (!source || typeof source !== 'object') return null
  const addedAt = typeof source.addedAt === 'number' ? source.addedAt : 0
  const sourceDir = typeof source.sourceDir === 'string' ? source.sourceDir : undefined
  const mode =
    source.mode === 'store' || source.mode === 'dev-linked' || source.mode === 'legacy'
      ? source.mode
      : 'legacy'
  if (source.type === 'local' && typeof source.path === 'string') {
    return { type: 'local', path: source.path, mode, sourceDir, addedAt }
  }
  if (
    source.type === 'marketplace'
    && typeof source.path === 'string'
    && typeof source.marketplaceId === 'string'
    && typeof source.pluginName === 'string'
  ) {
    return {
      type: 'marketplace',
      marketplaceId: source.marketplaceId,
      pluginName: source.pluginName,
      path: source.path,
      mode,
      sourceDir,
      ...(typeof source.commit === 'string' ? { commit: source.commit } : {}),
      addedAt,
    }
  }
  return null
}

export function coerceLegacyRecord(raw: unknown, fallbackId: string): AppPluginRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && r.id ? r.id : fallbackId
  const sourceRecord = coerceSource(r.source as Record<string, unknown> | undefined)
  if (!sourceRecord) return null
  const runtimeState = (typeof r.runtimeState === 'string' && KNOWN_STATES.has(r.runtimeState)
    ? r.runtimeState
    : 'disabled') as AppPluginRecord['runtimeState']
  const grantedRaw = Array.isArray(r.grantedPermissions) ? (r.grantedPermissions as unknown[]) : []
  const { permissions: grantedPermissions } = normalisePermissions(grantedRaw as PermissionSpec[])
  return {
    id,
    installedVersion: typeof r.installedVersion === 'string' ? r.installedVersion : '0.0.0',
    enabled: r.enabled === true,
    source: sourceRecord,
    manifestHash: typeof r.manifestHash === 'string' ? r.manifestHash : '',
    manifest: r.manifest,
    grantedPermissions,
    runtimeState,
    lastError: typeof r.lastError === 'string' ? r.lastError : undefined,
    crashTimestamps: Array.isArray(r.crashTimestamps)
      ? (r.crashTimestamps.filter((t): t is number => typeof t === 'number'))
      : undefined,
  }
}

/** Parse the legacy `{ version, plugins: Record<id, record> }` document. */
export function parseLegacyRegistry(raw: string): AppPluginRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const obj = parsed as LegacyRegistryShape
  if (!obj.plugins || typeof obj.plugins !== 'object' || Array.isArray(obj.plugins)) return []
  const out: AppPluginRecord[] = []
  for (const [id, value] of Object.entries(obj.plugins)) {
    const record = coerceLegacyRecord(value, id)
    if (record) out.push(record)
  }
  return out
}