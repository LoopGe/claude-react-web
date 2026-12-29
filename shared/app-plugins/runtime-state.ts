// Runtime state for App Plugins — the state machine, the server-side record,
// and the client-facing info shape that flows over the WS snapshot frames.
//
// The state machine is the single source of truth for "what is this plugin
// doing right now". Transitions are validated in the manager; the values
// here are the legal nodes. v1 keeps the full set from the original plan
// (the runtime needs them all) — `permission-required` and `incompatible`
// are reachable at enable time even though `.crwp` updates are deferred.

import type { NormalisedPermission } from './permissions.js'
import type { ResolvedPluginContributions } from './contributions.js'
import type { LocalizedText } from './localized-text.js'

// ── State machine ────────────────────────────────────────────────────

export type PluginRuntimeState =
  | 'disabled' // user disabled; no subprocess, contributions unregistered
  | 'inactive' // enabled, no subprocess running (lazy activation)
  | 'activating' // subprocess spawning / activate() in flight
  | 'active' // subprocess up, activate() completed
  | 'deactivating' // deactivate() in flight (teardown)
  | 'crashed' // subprocess exited unexpectedly (under crash-loop window)
  | 'quarantined' // 3 crashes in 5 min; no auto-restart
  | 'incompatible' // engines/manifestVersion check failed at load
  | 'permission-required' // new version needs re-consent
  | 'corrupted' // manifest/entry failed to (re)load after install

export const ENABLED_RUNTIME_STATES: PluginRuntimeState[] = [
  'inactive',
  'activating',
  'active',
  'deactivating',
  'crashed',
  'quarantined',
]

export function isEnabledState(s: PluginRuntimeState): boolean {
  return s !== 'disabled'
}

/** Legal forward transitions from a given state. The manager calls this
 *  before mutating; illegal transitions throw (a programming error, not a
 *  user-facing condition). `crashed`→`activating` is allowed (re-activation
 *  on next command) unless the crash loop has quarantined the plugin. */
export function canTransition(from: PluginRuntimeState, to: PluginRuntimeState): boolean {
  if (from === to) return true
  const allowed: Record<PluginRuntimeState, PluginRuntimeState[]> = {
    disabled: ['inactive', 'incompatible', 'permission-required', 'corrupted', 'disabled'],
    inactive: ['activating', 'active', 'disabled', 'corrupted', 'incompatible', 'permission-required', 'inactive'],
    activating: ['active', 'crashed', 'inactive', 'quarantined', 'disabled', 'activating'],
    active: ['deactivating', 'crashed', 'inactive', 'disabled', 'permission-required', 'active'],
    deactivating: ['inactive', 'disabled', 'crashed', 'deactivating'],
    crashed: ['activating', 'active', 'quarantined', 'disabled', 'inactive', 'crashed'],
    quarantined: ['inactive', 'disabled', 'activating', 'quarantined'],
    incompatible: ['disabled', 'incompatible'],
    'permission-required': ['inactive', 'disabled', 'permission-required'],
    corrupted: ['disabled', 'corrupted'],
  }
  return allowed[from].includes(to)
}

/** Persisted states that cannot survive a host restart — AppPluginManager
 *  clamps these back to `inactive` on boot (initialize):
 *  - `activating` / `active` / `deactivating` describe live subprocess
 *    activity, and no subprocess survives the process.
 *  - `crashed` records a hit in the in-memory 5-min crash window, which is
 *    fresh every boot, so a lone crash (e.g. the Windows shutdown artifact
 *    where the console signal kills the plugin child mid-teardown) must not
 *    brick an onStartup plugin across a restart.
 *  `quarantined` is deliberately NOT here: 3 crashes in 5 min is a live
 *  crash loop, kept down until the user re-enables. */
export const EPHEMERAL_RUNTIME_STATES: ReadonlySet<PluginRuntimeState> = new Set([
  'activating',
  'active',
  'deactivating',
  'crashed',
])

// ── Server-side merged record ────────────────────────────────────────
//
// AppPluginStore builds this view from the shared desired document (enabled,
// grants, version/source) and this host's materialization registry
// (`hosts/<host>/registry.json`: installedVersion, path, manifest, lastError).
// `runtimeState` and crash timestamps are host-local and never written to the
// shared desired document. Big data / cache live in their own partitioned
// dirs, not in this record.

/** Where a record's files actually live.
 *  - `store`: copied into `<stateDir>/app-plugins/artifacts/<id>/<version>/`; `path` is
 *    that copy, `sourceDir` remembers where it came from. The source may be
 *    deleted afterwards without affecting the plugin.
 *  - `dev-linked`: NOT copied; `path` is the author's directory (dev HMR).
 *  - `legacy`: installed before the store existed, `path` still points at the
 *    source. Boot keeps working; it can be repaired into `store` later. */
export type PluginSourceMode = 'store' | 'dev-linked' | 'legacy'

export interface AppPluginRecord {
  id: string
  installedVersion: string
  enabled: boolean
  /** Install source. `path` is the EFFECTIVE plugin dir (the store copy when
   *  `mode` is `store`, the author's dir for `dev-linked`). `sourceDir` is
   *  provenance, never a runtime dependency. For a marketplace install,
   *  `marketplaceId`/`pluginName` link it back for updates/GC. */
  source:
    | { type: 'local'; path: string; mode: PluginSourceMode; sourceDir?: string; addedAt: number }
    | {
        type: 'marketplace'
        marketplaceId: string
        pluginName: string
        path: string
        mode: PluginSourceMode
        sourceDir?: string
        /** Marketplace checkout commit this version was installed from. */
        commit?: string
        addedAt: number
      }
  manifestHash: string
  /** Manifest as last validated. Re-validated on every load; a mismatch
   *  with the on-disk file transitions to `corrupted`. */
  manifest: unknown
  /** Permissions the user has explicitly granted. Compared against the
   *  declared set on (re)enable / update to detect escalation. */
  grantedPermissions: NormalisedPermission[]
  runtimeState: PluginRuntimeState
  lastError?: string
  /** Crash timestamps (ms epoch) within the rolling 5-min window used by
   *  the crash-loop quarantine check. Trimmed to the window on each push. */
  crashTimestamps?: number[]
}

/** A plugin source without `addedAt` (used while building a record — the
 *  install branches stamp `addedAt` per-branch). */
export type PluginSourceBase =
  | { type: 'local'; path: string }
  | { type: 'marketplace'; marketplaceId: string; pluginName: string; path: string; commit?: string }

// ── Client-facing info (WS snapshot / REST GET) ──────────────────────

/** Host that produced a materialization/runtime view. Intent is shared, so
 *  `enabled`/grants are the same everywhere; runtime status and the installed
 *  pointer are host-local. */
export type AppPluginHostId = 'web' | 'desktop'

export interface AppPluginClientInfo {
  /** Host this record describes. Runtime state, quarantine and the installed
   *  pointer are host-local; the UI labels status with this. */
  host: AppPluginHostId
  /** Version pinned by the shared desired document (absent for linked
   *  installs, which track the source directory). */
  desiredVersion?: string
  /** The shared desired version is not materialized on this host yet. Usually
   *  a transient reconcile gap; persistent when materialization failed. */
  pendingUpdate: boolean
  /** Shared consent gate for a newer version. Present on every host, so the
   *  UI can name the version that is waiting for permissions. */
  pendingConsent?: {
    version: string
    declaredPermissions: NormalisedPermission[]
  }
  id: string
  /** Name/description travel unresolved: the host does not know the window's
   *  language, and a desktop window can switch it while the host runs. */
  name: LocalizedText
  description?: LocalizedText
  /** Optional relative asset path for the plugin's own icon, served through
   *  the plugin asset route. */
  icon?: string
  version: string
  publisher?: string
  license?: string
  enabled: boolean
  runtimeState: PluginRuntimeState
  lastError?: string
  /** Declared permissions (what the manifest asks for). */
  declaredPermissions: NormalisedPermission[]
  /** Granted permissions (what the user consented to). */
  grantedPermissions: NormalisedPermission[]
  /** Whether the current installed version requires re-consent. */
  permissionRequired: boolean
  /** True for plugins shipped with the app (installed from the built-in
   *  marketplace). Bundled plugins are removable like any other plugin; their
   *  files stay in the app bundle and are replaced on app upgrade. */
  bundled?: boolean
  /** Whether the host considers this version compatible. */
  compatible: boolean
  /** True when the manifest ships a `runtime.client` bundle. The client
   *  bootstrap uses this to avoid probing service-only plugins. */
  hasClientRuntime?: boolean
  /** Where the installed FILES live. `legacy` / `dev-linked` mean the runtime
   *  still reads the author's directory, so the UI can offer "move to store"
   *  (a same-version reinstall with `store: true`). */
  sourceMode: PluginSourceMode
  /** Secrets storage backend in effect (honest — 'plaintext' when keychain
   *  unavailable). Surfaced as a per-plugin banner in the management UI. */
  secretsBackend: 'keychain' | 'plaintext' | 'none'
  /** Static contributions, available without activating the subprocess. */
  contributions: ResolvedPluginContributions
}
