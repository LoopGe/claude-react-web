// App Plugin Marketplace types.
//
// A marketplace is a git repo (GitHub) the host clones. It either ships an
// `app-plugins-marketplace.json` at root listing its plugins, or the host
// auto-scans top-level subdirectories for a `crw-plugin.json` (the plugin
// manifests are the catalog). This is the App Plugin analogue of the Claude
// Plugin Marketplace — deliberately separate (own store/parser/routes/UI).

import type { LocalizedText } from './localized-text.js'

/** One plugin entry discovered in a marketplace clone. `dir` is relative to
 *  the clone root (validated for containment — no `..` / absolute). The
 *  catalog's `name` is the stable key used by install routes and installed
 *  matching — never localized. Each plugin's own `crw-plugin.json` is the
 *  source of truth for display metadata: the parser enriches
 *  `displayName`/`description`/`version` (and connector metadata) from it, so
 *  the marketplace card shows the same localized text as the installed card,
 *  falling back to the catalog's string hints when the manifest is unreadable.
 *
 *  `installed` / `installedVersion` are NOT part of the persisted catalog —
 *  they are annotated by `GET /:id/plugins` so the UI can show an already-
 *  installed plugin as "Installed" (or "Update" on a newer catalog version)
 *  instead of a bare Install button. */
export interface AppPluginMarketplacePlugin {
  /** Stable catalog key (install route segment + installed matching). */
  name: string
  dir: string
  /** Localized display name from the plugin's manifest (`name`); render sites
   *  fall back to `name` when the manifest could not be read. */
  displayName?: LocalizedText
  description?: LocalizedText
  /** Optional relative asset path from the plugin's manifest (`icon`), served
   *  by the marketplace catalog asset route. */
  icon?: string
  version?: string
  /** Static connector metadata read from the plugin's manifest
   *  (`contributes.connector`), so the Connectors pane can list uninstalled
   *  connectors with their icon/title. Only set when the plugin declares one. */
  connector?: {
    kind: 'mcp' | 'cli'
    title?: LocalizedText
    description?: LocalizedText
    icon?: string
  }
  /** True when a plugin with this catalog name is already installed from
   *  this marketplace. Omitted on the persisted manifest; set only by the
   *  plugins route's annotation. */
  installed?: boolean
  /** Installed version, present when `installed`. */
  installedVersion?: string
}

/** Parsed marketplace catalog. */
export interface AppPluginMarketplaceManifest {
  name?: string
  plugins: AppPluginMarketplacePlugin[]
}

/** Where a marketplace's plugin content comes from. `https` = a user-added
 *  cloned git repo; `local` = a bundled dir shipped with the app
 *  (dist/plugins/) that is read in place, never cloned. */
export type AppPluginMarketplaceSource =
  | { type: 'https'; url: string; ref?: string }
  | { type: 'local'; path: string }

/** A marketplace record persisted in the store (one per cloned repo). */
export interface AppPluginMarketplaceRecord {
  /** URL-safe slug used as the on-disk clone dir name + route :id. */
  id: string
  displayName: string
  source: AppPluginMarketplaceSource
  /** Optional relative path within cloneDir that holds the marketplace
   *  content (catalog + plugin dirs). The official host repo keeps its
   *  catalog in `plugins/`, so a marketplace seeded from it uses
   *  subdir: 'plugins'. Absent = content is at cloneDir root. */
  subdir?: string
  /** Absolute path to the cloned repo on disk. */
  cloneDir: string
  addedAt: number
  lastRefreshedAt: number
  /** HEAD SHA of the most recent successful clone/pull. */
  lastSha: string
  /** Cached parsed catalog. Refreshed on every clone/pull. */
  manifest: AppPluginMarketplaceManifest
}

/** Per-marketplace update-check result, mirroring the Claude Plugin
 *  marketplace's `MpUpdateStatusItem`. `hasUpdate` is true when the upstream
 *  tip differs from the stored `lastSha` (a pull would move HEAD). Only
 *  `https` marketplaces are checked — a `local` (bundled) marketplace has no
 *  upstream to compare against.
 *
 *  This is the *repo* signal only. An App Plugin is installed as a copy, so it
 *  can also lag its catalog with the repo already at HEAD — that second signal
 *  has no upstream to check and is surfaced per plugin in `GET /:id/plugins`
 *  instead (whose Update buttons are what clear it). */
export interface AppPluginMarketplaceUpdateStatus {
  id: string
  hasUpdate: boolean
  remoteSha?: string
  error?: string
}

/** Client-facing marketplace DTO (no cloneDir / raw manifest blob). */
export interface AppPluginMarketplaceInfo {
  id: string
  displayName: string
  sourceType: 'https' | 'local'
  url?: string
  ref?: string
  subdir?: string
  addedAt: number
  lastRefreshedAt: number
  lastSha: string
  pluginCount: number
}
