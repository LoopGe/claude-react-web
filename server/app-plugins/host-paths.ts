// Paths for the split App Plugin state:
//   <stateDir>/app-plugins/desired.json          shared intent
//   <stateDir>/app-plugins/artifacts/<id>/<ver>/ shared immutable plugin files
//   <stateDir>/app-plugins/hosts/<host>/...      per-host materialization
//
// The host id comes from ServerContextOptions.host; the web host is the
// default. A host never reads another host's registry.

import { join } from 'node:path'
import type { AppPluginHostId } from '../../shared/app-plugins/runtime-state.js'

export type { AppPluginHostId }

export function resolveAppPluginHostId(host?: string): AppPluginHostId {
  return host === 'desktop' ? 'desktop' : 'web'
}

export function appPluginsRoot(stateDir: string): string {
  return join(stateDir, 'app-plugins')
}

export function appPluginHostRoot(stateDir: string, host: AppPluginHostId): string {
  return join(appPluginsRoot(stateDir), 'hosts', host)
}

export function appPluginHostRegistryFile(stateDir: string, host: AppPluginHostId): string {
  return join(appPluginHostRoot(stateDir, host), 'registry.json')
}

export function appPluginArtifactsRoot(stateDir: string): string {
  return join(appPluginsRoot(stateDir), 'artifacts')
}

/** Pre-split location of copied plugin versions. Migration renames it to the
 *  shared artifacts root. */
export function legacyPluginStoreRoot(stateDir: string): string {
  return join(stateDir, 'plugin-store')
}

export function legacyRegistryFile(stateDir: string): string {
  return join(appPluginsRoot(stateDir), 'registry.json')
}

export function legacyMarketplacesFile(stateDir: string): string {
  return join(appPluginsRoot(stateDir), 'marketplaces.json')
}

export function defaultsMarkerFile(stateDir: string): string {
  return join(appPluginsRoot(stateDir), 'default-installed.json')
}