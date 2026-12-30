// App Plugin Manifest v1 — the declaration file (`crw-plugin.json`) every
// plugin ships at its root.
//
// This module is the TYPE ONLY. Parsing raw JSON + structural validation
// lives in server/app-plugins/manifest-validator.ts (it needs path-security
// + realpath, which are server-side). The shape here is the contract both
// ends import so the server (validate) and client (display) can't drift.

import type { PluginContributions } from './contributions.js'
import type { LocalizedText } from './localized-text.js'
import type { PermissionSpec } from './permissions.js'

export const MANIFEST_VERSION = 2
/** Legacy v1 manifest discriminator — retained in the type only so old
 *  records/fixtures can be read and reported as `incompatible`. No loader
 *  accepts it any more (Phase 1g). */
export const MANIFEST_VERSION_V1 = 1
export const MANIFEST_VERSION_V2 = 2
export const MANIFEST_FILE = 'crw-plugin.json'
export const SUPPORTED_MANIFEST_VERSIONS = [2] as const

/** Host-side plugin API version. The published SDK cannot import host
 *  internals, so `packages/plugin-api` duplicates this value as
 *  `PLUGIN_API_VERSION`; `manifest.test.ts` pins the two equal. */
export const HOST_PLUGIN_API_VERSION = '2.14.0'

export interface PluginManifestEngines {
  /** SemVer range against the host's package version. Required. */
  claudeReactWeb: string
  /** SemVer range against the plugin API version. REQUIRED for manifest v2 —
   *  the host enforces the range and reports an unsatisfied plugin as
   *  `incompatible`. The type stays optional only for the legacy v1 shape,
   *  where the version is inferred from manifestVersion (1 ⟹ pluginApi 1.x). */
  pluginApi?: string
  /** SemVer range against the Node major the host runs. Required. */
  node: string
}

export interface PluginManifestRuntime {
  /** Entry to the background service, relative to the plugin root. A pre-built
   *  ESM `.mjs` artifact — the host never runs install/build steps. Required
   *  for v1; in v2 an plugin may be client-only (then this is absent). */
  service?: string
  /** v2 only: prebuilt client ESM bundle entry (default export
   *  `activate(hostApi)`). Served by the host and `import()`ed with a shared
   *  React scope; the plugin never bundles React itself. */
  client?: string
}

export interface PluginManifest {
  /** Schema URL (informational; not fetched). */
  $schema?: string
  manifestVersion: 1 | 2
  /** Stable reverse-DNS id, lowercase, immutable after install. */
  id: string
  name: LocalizedText
  description?: LocalizedText
  /** Optional relative asset path for the plugin's own icon (cards, detail,
   *  catalog), served through the plugin asset route. */
  icon?: string
  version: string
  publisher?: string
  license?: string
  engines: PluginManifestEngines
  runtime: PluginManifestRuntime
  /** When to activate the runtime. v2 supports only `onStartup` (activate at
   *  host boot); commands activate the runtime lazily on first use. Legacy
   *  values such as `onCommand:<id>` are ignored with a validator warning. */
  activationEvents?: string[]
  permissions: PermissionSpec[]
  contributes: PluginContributions
}

/** Discriminator helper for narrowing parsed JSON. */
export function isManifestShape(v: unknown): v is PluginManifest {
  return (
    !!v &&
    typeof v === 'object' &&
    ((v as { manifestVersion?: unknown }).manifestVersion === 1 ||
      (v as { manifestVersion?: unknown }).manifestVersion === 2) &&
    typeof (v as { id?: unknown }).id === 'string'
  )
}
