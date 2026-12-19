// REST routes for App Plugin marketplaces, mounted at /api/app-plugins/marketplaces.
//
// Mirrors the Claude Plugin marketplace routes (server/routes/mp-marketplace.ts)
// but for App Plugins — own store, own parser, routes through AppPluginManager
// for install (so the WS state-changed frame fires). Reuses the safe git-clone
// helpers (server/git-clone.ts): HTTPS-only URLs, no shell, fixed argv.

import { Hono } from 'hono'
import { promises as fs } from 'node:fs'
import { HttpError, createErrorHandler } from '../errors.js'
import { safeJson, safeJsonOptional } from '../routes/index.js'
import { gitLsRemoteHead } from '../git-clone.js'
import { addAppPluginMarketplaceByUrl } from './marketplace-ops.js'
import { pluginDirInClone } from './marketplace-parser.js'
import { assetPathFromRequestPath, pluginAssetHeaders, readPluginAsset } from './plugin-assets.js'
import { isPathInside } from '../../shared/app-plugins/path-security.js'
import { createLogger } from '../log.js'
import { LOG_PREVIEW_CAP, ERROR_DETAIL_CAP } from '../constants.js'
import type { AppPluginMarketplaceStore } from './marketplace-store.js'
import type { AppPluginManager } from './app-plugin-manager.js'
import type {
  AppPluginMarketplaceInfo,
  AppPluginMarketplaceRecord,
  AppPluginMarketplaceUpdateStatus,
} from '../../shared/app-plugins/marketplace.js'
import type { AppPluginRecord } from '../../shared/app-plugins/runtime-state.js'

const log = createLogger('app-plugins:mp-routes')

// `:id` / `:pluginName` must be URL-safe slugs — reject anything else to keep
// path params from being misinterpreted.
const SAFE_NAME = /^[a-zA-Z0-9._-]+$/

export function buildAppPluginMarketplaceRouter(store: AppPluginMarketplaceStore, manager: AppPluginManager): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[app-plugins:mp]'))

  app.get('/', (c) => c.json({ marketplaces: store.list().map(toInfo) }))

  app.post('/', async (c) => {
    const body = await safeJson<{ url?: string; ref?: string; subdir?: string }>(c.req)
    const url = body.url?.trim()
    if (!url) throw new HttpError(400, 'url is required')
    const ref = typeof body.ref === 'string' && body.ref.trim() ? body.ref.trim() : undefined
    const subdir = typeof body.subdir === 'string' && body.subdir.trim() ? body.subdir.trim() : undefined
    const { record } = await addAppPluginMarketplaceByUrl(store, { url, ref, subdir })
    log.info(`added marketplace ${record.id} (${record.manifest.plugins.length} plugins) from ${url}`)
    return c.json({ ok: true, marketplace: toInfo(record) })
  })

  // ─── Check for updates (non-mutating) ───────────────────────────────
  // Mirrors the Claude Plugin marketplace route of the same name: `git
  // ls-remote` each https upstream and compare to the stored lastSha.
  // Promise.allSettled isolates per-marketplace failures (dead URL,
  // auth-required repo, timeout) so one bad marketplace can't blank the
  // result for the rest. Pure read — no store / disk mutation.
  //
  // `local` (bundled) records are excluded rather than reported: they have no
  // upstream, so there is nothing to be behind, and the UI renders no Update
  // control for them either.
  app.post('/check-updates', async (c) => {
    const entries = store.list().filter(
      (e): e is AppPluginMarketplaceRecord & { source: { type: 'https'; url: string; ref?: string } } =>
        e.source.type === 'https',
    )
    const settled = await Promise.allSettled(
      entries.map((e) => gitLsRemoteHead(e.source.url, e.source.ref)),
    )
    const updates: AppPluginMarketplaceUpdateStatus[] = entries.map((e, i) => {
      const r = settled[i]
      if (r.status === 'fulfilled') {
        return { id: e.id, hasUpdate: r.value !== e.lastSha, remoteSha: r.value }
      }
      // An HttpError carries a deliberate message (bad url, no parseable SHA);
      // anything else is a transport failure. Both are worth surfacing.
      const reason = r.reason
      const msg =
        reason instanceof HttpError
          ? reason.message
          : reason instanceof Error
            ? reason.message
            : String(reason)
      log.warn(`check-updates failed for ${e.id}: ${msg.slice(0, LOG_PREVIEW_CAP)}`)
      return { id: e.id, hasUpdate: false, error: msg.slice(0, ERROR_DETAIL_CAP) }
    })
    return c.json({ ok: true, updates })
  })

  app.post('/:id/refresh', async (c) => {
    const id = c.req.param('id')
    if (!SAFE_NAME.test(id)) throw new HttpError(400, 'invalid marketplace id')
    if (!store.get(id)) throw new HttpError(404, 'marketplace not found')
    const { record: updated, updated: didUpdate } = await store.refresh(id)
    // Re-validate every plugin installed from this marketplace so version /
    // permission changes from the refreshed content surface (escalation →
    // permission-required; new version → updated record).
    for (const pluginRecord of manager.recordsForMarketplace(id)) {
      try {
        await manager.revalidatePlugin(pluginRecord.id)
      } catch (err) {
        log.warn(`revalidate ${pluginRecord.id} after marketplace refresh failed: ${(err as Error).message}`)
      }
    }
    return c.json({ ok: true, updated: didUpdate, marketplace: toInfo(updated) })
  })

  app.delete('/:id', async (c) => {
    const id = c.req.param('id')
    if (!SAFE_NAME.test(id)) throw new HttpError(400, 'invalid marketplace id')
    const body = await safeJsonOptional<{ confirm?: boolean }>(c.req, {})
    if (!body.confirm) throw new HttpError(400, 'removal requires { confirm: true }')
    const record = store.get(id)
    if (!record) throw new HttpError(404, 'marketplace not found')
    // Uninstall every plugin sourced from this marketplace (its clone — their
    // source path — is about to be deleted). Keep plugin data in case the
    // user re-adds the marketplace.
    for (const pluginRecord of manager.recordsForMarketplace(id)) {
      try {
        await manager.uninstall(pluginRecord.id, { deleteData: false })
      } catch (err) {
        log.warn(`uninstall ${pluginRecord.id} during marketplace removal failed: ${(err as Error).message}`)
      }
    }
    await store.removeMarketplace(id)
    return c.json({ ok: true })
  })

  app.get('/:id/plugins', (c) => {
    const id = c.req.param('id')
    if (!SAFE_NAME.test(id)) throw new HttpError(400, 'invalid marketplace id')
    const record = store.get(id)
    if (!record) throw new HttpError(404, 'marketplace not found')
    // Annotate each catalog plugin with its install state so the UI can show
    // "Installed" / "Update" instead of a bare Install button. Match against
    // this marketplace's own installed records by catalog name (the install
    // route stores source.pluginName === catalog entry name).
    const installed = new Map<string, AppPluginRecord>()
    for (const r of manager.recordsForMarketplace(id)) {
      if (r.source.type === 'marketplace') installed.set(r.source.pluginName, r)
    }
    const plugins = record.manifest.plugins.map((p) => {
      const rec = installed.get(p.name)
      return rec ? { ...p, installed: true, installedVersion: rec.installedVersion } : { ...p, installed: false }
    })
    return c.json({ plugins })
  })

  // Catalog plugin assets (connector icons before install). Same reading,
  // extension, MIME, size and symlink-containment rules as the installed
  // plugin asset route; also verifies the catalog plugin dir is inside the
  // marketplace clone, since the clone is untrusted content.
  app.get('/:id/plugins/:pluginName/assets/*', async (c) => {
    const id = c.req.param('id')
    const pluginName = c.req.param('pluginName')
    if (!SAFE_NAME.test(id) || !SAFE_NAME.test(pluginName)) {
      throw new HttpError(400, 'invalid id or plugin name')
    }
    const record = store.get(id)
    if (!record) throw new HttpError(404, 'marketplace not found')
    const entry = record.manifest.plugins.find((p) => p.name === pluginName)
    if (!entry) throw new HttpError(404, `plugin '${pluginName}' not found in marketplace`)
    const pluginDir = pluginDirInClone(record.cloneDir, entry.dir, record.subdir)
    const pluginDirReal = await fs.realpath(pluginDir).catch(() => {
      throw new HttpError(404, 'plugin directory not found')
    })
    const cloneReal = await fs.realpath(record.cloneDir).catch(() => {
      throw new HttpError(404, 'marketplace directory not found')
    })
    if (!isPathInside(pluginDirReal, cloneReal, { isWindows: process.platform === 'win32' })) {
      throw new HttpError(400, `marketplace plugin '${pluginName}' dir escapes the clone`)
    }
    const assetPath = assetPathFromRequestPath(c.req.path, pluginName)
    const { body, mime } = await readPluginAsset(pluginDirReal, assetPath)
    return c.body(body, 200, pluginAssetHeaders(mime))
  })

  app.post('/:id/plugins/:pluginName/install', async (c) => {
    const id = c.req.param('id')
    const pluginName = c.req.param('pluginName')
    if (!SAFE_NAME.test(id) || !SAFE_NAME.test(pluginName)) throw new HttpError(400, 'invalid id or plugin name')
    const record = store.get(id)
    if (!record) throw new HttpError(404, 'marketplace not found')
    if (!record.manifest.plugins.some((p) => p.name === pluginName)) {
      throw new HttpError(404, `plugin '${pluginName}' not found in marketplace`)
    }
    const result = await manager.install({ type: 'marketplace', marketplaceId: id, pluginName })
    return c.json({ ok: true, result })
  })

  return app
}

function toInfo(r: AppPluginMarketplaceRecord): AppPluginMarketplaceInfo {
  return {
    id: r.id,
    displayName: r.displayName,
    sourceType: r.source.type,
    url: r.source.type === 'https' ? r.source.url : undefined,
    ref: r.source.type === 'https' ? r.source.ref : undefined,
    subdir: r.subdir,
    addedAt: r.addedAt,
    lastRefreshedAt: r.lastRefreshedAt,
    lastSha: r.lastSha,
    pluginCount: r.manifest.plugins.length,
  }
}
