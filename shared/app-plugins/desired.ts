// Shared App Plugin desired state.
//
// This is the user's intent — what should be installed, enabled, granted,
// and which marketplaces are configured. It is shared by every host that
// shares the state root. Host-specific materialization (which version this
// process has activated, runtime crashes) and marketplace catalogs live in
// per-host stores.

import { normalisePermissions, type NormalisedPermission, type PermissionSpec } from './permissions.js'

export type DesiredSource =
  | { type: 'builtin'; pluginName: string }
  | { type: 'local'; path: string; mode: 'linked' | 'store' }
  | { type: 'marketplace'; marketplaceId: string; pluginName: string }

export type DesiredVersion =
  | { kind: 'pinned'; version: string; manifestHash?: string; commit?: string }
  | { kind: 'linked'; manifestHash?: string }
  | { kind: 'builtin' }

export interface DesiredPlugin {
  id: string
  source: DesiredSource
  version: DesiredVersion
  enabled: boolean
  grantedPermissions: NormalisedPermission[]
  /** Manifest hash the grant was made for. */
  consentManifestHash?: string
  /** A newer version declares permissions the shared grant does not cover. */
  pendingConsent?: {
    version: string
    manifestHash: string
    declaredPermissions: NormalisedPermission[]
  }
  /** Version to restore if the user declines the escalation. */
  previousVersion?: DesiredVersion
  addedAt: number
  updatedAt: number
}

/** A field-scoped update to one desired plugin. The store applies it to the
 *  freshly read document under the lock, so a host that changed `enabled`
 *  does not overwrite another host's concurrent permission grant. */
export interface DesiredPluginPatch {
  id: string
  create?: boolean
  source?: DesiredSource
  version?: DesiredVersion
  enabled?: boolean
  grantedPermissions?: NormalisedPermission[]
  /** null clears a pending consent request. */
  pendingConsent?: DesiredPlugin['pendingConsent'] | null
  /** null clears the grant-binding hash. */
  consentManifestHash?: string | null
  addedAt?: number
}

export interface DesiredMarketplace {
  id: string
  displayName: string
  source:
    | { type: 'https'; url: string; ref?: string }
    | { type: 'local'; path: string }
  subdir?: string
  addedAt: number
  updatedAt: number
}

export interface AppPluginDesiredDoc {
  version: 1
  revision: number
  plugins: Record<string, DesiredPlugin>
  marketplaces: Record<string, DesiredMarketplace>
  /** Bundled ids whose first-install pass is done (including uninstalled). */
  defaultsHandled: string[]
  updatedAt: number
}

export function emptyDesiredDoc(): AppPluginDesiredDoc {
  return {
    version: 1,
    revision: 0,
    plugins: {},
    marketplaces: {},
    defaultsHandled: [],
    updatedAt: 0,
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function coerceSource(raw: unknown): DesiredSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  switch (obj.type) {
    case 'builtin': {
      const pluginName = asString(obj.pluginName)
      return pluginName === null ? null : { type: 'builtin', pluginName }
    }
    case 'local': {
      const path = asString(obj.path)
      if (path === null) return null
      return { type: 'local', path, mode: obj.mode === 'linked' ? 'linked' : 'store' }
    }
    case 'marketplace': {
      const marketplaceId = asString(obj.marketplaceId)
      const pluginName = asString(obj.pluginName)
      return marketplaceId === null || pluginName === null
        ? null
        : { type: 'marketplace', marketplaceId, pluginName }
    }
    default:
      return null
  }
}

function coerceVersion(raw: unknown): DesiredVersion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  switch (obj.kind) {
    case 'pinned': {
      const version = asString(obj.version)
      if (version === null) return null
      const manifestHash = typeof obj.manifestHash === 'string' ? obj.manifestHash : undefined
      const commit = typeof obj.commit === 'string' ? obj.commit : undefined
      return {
        kind: 'pinned',
        version,
        ...(manifestHash === undefined ? {} : { manifestHash }),
        ...(commit === undefined ? {} : { commit }),
      }
    }
    case 'linked':
      return {
        kind: 'linked',
        ...(typeof obj.manifestHash === 'string' ? { manifestHash: obj.manifestHash } : {}),
      }
    case 'builtin':
      return { kind: 'builtin' }
    default:
      return null
  }
}

function coercePermissions(raw: unknown): NormalisedPermission[] {
  if (!Array.isArray(raw)) return []
  const specs: PermissionSpec[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      specs.push(item as PermissionSpec)
      continue
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const permission = (item as Record<string, unknown>).permission
      if (typeof permission === 'string') specs.push(item as PermissionSpec)
    }
  }
  return normalisePermissions(specs).permissions
}

function coercePendingConsent(raw: unknown): DesiredPlugin['pendingConsent'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const version = asString(obj.version)
  const manifestHash = asString(obj.manifestHash)
  if (version === null || manifestHash === null) return undefined
  return { version, manifestHash, declaredPermissions: coercePermissions(obj.declaredPermissions) }
}

export function coerceDesiredPlugin(raw: unknown, fallbackId?: string): DesiredPlugin | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const id = asString(obj.id) ?? fallbackId ?? null
  const source = coerceSource(obj.source)
  const version = coerceVersion(obj.version)
  if (id === null || !source || !version) return null
  const pendingConsent = coercePendingConsent(obj.pendingConsent)
  const previousVersion = coerceVersion(obj.previousVersion)
  return {
    id,
    source,
    version,
    enabled: obj.enabled === true,
    grantedPermissions: coercePermissions(obj.grantedPermissions),
    ...(typeof obj.consentManifestHash === 'string' ? { consentManifestHash: obj.consentManifestHash } : {}),
    ...(pendingConsent ? { pendingConsent } : {}),
    ...(previousVersion ? { previousVersion } : {}),
    addedAt: asTimestamp(obj.addedAt),
    updatedAt: asTimestamp(obj.updatedAt),
  }
}

function coerceMarketplace(raw: unknown, fallbackId?: string): DesiredMarketplace | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const id = asString(obj.id) ?? fallbackId ?? null
  if (id === null || !obj.source || typeof obj.source !== 'object' || Array.isArray(obj.source)) return null
  const displayName = asString(obj.displayName) ?? id
  const source = obj.source as Record<string, unknown>
  let parsed: DesiredMarketplace['source']
  if (source.type === 'https') {
    const url = asString(source.url)
    if (url === null) return null
    parsed = { type: 'https', url, ...(typeof source.ref === 'string' ? { ref: source.ref } : {}) }
  } else if (source.type === 'local') {
    const path = asString(source.path)
    if (path === null) return null
    parsed = { type: 'local', path }
  } else {
    return null
  }
  return {
    id,
    displayName,
    source: parsed,
    ...(typeof obj.subdir === 'string' ? { subdir: obj.subdir } : {}),
    addedAt: asTimestamp(obj.addedAt),
    updatedAt: asTimestamp(obj.updatedAt),
  }
}

export function coerceDesiredDoc(raw: unknown): AppPluginDesiredDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyDesiredDoc()
  const obj = raw as Record<string, unknown>
  const doc = emptyDesiredDoc()
  doc.revision = asTimestamp(obj.revision)
  doc.updatedAt = asTimestamp(obj.updatedAt)
  if (obj.plugins && typeof obj.plugins === 'object' && !Array.isArray(obj.plugins)) {
    for (const [id, value] of Object.entries(obj.plugins as Record<string, unknown>)) {
      const plugin = coerceDesiredPlugin(value, id)
      if (plugin && plugin.id === id) doc.plugins[id] = plugin
    }
  }
  if (obj.marketplaces && typeof obj.marketplaces === 'object' && !Array.isArray(obj.marketplaces)) {
    for (const [id, value] of Object.entries(obj.marketplaces as Record<string, unknown>)) {
      const marketplace = coerceMarketplace(value, id)
      if (marketplace && marketplace.id === id) doc.marketplaces[id] = marketplace
    }
  }
  if (Array.isArray(obj.defaultsHandled)) {
    doc.defaultsHandled = [...new Set(obj.defaultsHandled.filter((id): id is string => typeof id === 'string'))]
  }
  return doc
}

/** Stable comparison for the desired fields a record maps to. */
export function desiredPluginSignature(plugin: DesiredPlugin): string {
  return JSON.stringify({
    source: plugin.source,
    version: plugin.version,
    enabled: plugin.enabled,
    grantedPermissions: plugin.grantedPermissions,
    pendingConsent: plugin.pendingConsent ?? null,
    consentManifestHash: plugin.consentManifestHash ?? null,
    addedAt: plugin.addedAt,
  })
}