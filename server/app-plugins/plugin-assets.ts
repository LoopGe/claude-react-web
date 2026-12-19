// Shared reader for plugin-supplied image assets. Both the installed plugin
// asset route (`/:id/assets/*`) and the marketplace catalog asset route
// (`/marketplaces/:id/plugins/:name/assets/*`) serve icons and illustrations
// from a plugin directory under the same containment, extension and size rules.

import { promises as fs } from 'node:fs'
import { extname, resolve as resolvePath } from 'node:path'
import { HttpError } from '../errors.js'
import { isPathInside, validateRelativePath } from '../../shared/app-plugins/path-security.js'

const ASSET_MAX_BYTES = 1024 * 1024 // 1 MB

const ASSET_MIMES: Record<string, string> = {
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

export interface PluginAsset {
  body: Uint8Array<ArrayBuffer>
  mime: string
}

/** Read one contained asset relative to `pluginDir` (already resolved). */
export async function readPluginAsset(pluginDir: string, assetPath: string): Promise<PluginAsset> {
  if (!assetPath) throw new HttpError(400, 'asset path is required')
  const pErr = validateRelativePath(assetPath, { isWindows: process.platform === 'win32' })
  if (pErr) throw new HttpError(400, `invalid asset path: ${pErr}`)
  const ext = extname(assetPath).toLowerCase()
  const mime = ASSET_MIMES[ext]
  if (!mime) throw new HttpError(400, `unsupported asset type: ${ext || '(none)'}`)
  const target = resolvePath(pluginDir, assetPath)
  // realpath both sides + containment check (symlink escape defense).
  const realTarget = await fs.realpath(target).catch(() => {
    throw new HttpError(404, 'asset not found')
  })
  const realPluginDir = await fs.realpath(pluginDir).catch(() => {
    throw new HttpError(404, 'plugin directory not found')
  })
  if (!isPathInside(realTarget, realPluginDir, { isWindows: process.platform === 'win32' })) {
    throw new HttpError(400, 'asset path escapes the plugin directory')
  }
  const stat = await fs.stat(realTarget).catch(() => {
    throw new HttpError(404, 'asset not found')
  })
  if (!stat.isFile()) throw new HttpError(400, 'asset is not a file')
  if (stat.size > ASSET_MAX_BYTES) throw new HttpError(413, `asset exceeds ${ASSET_MAX_BYTES} bytes`)
  const file = await fs.readFile(realTarget)
  return { body: new Uint8Array(file), mime }
}

/** Headers shared by every served plugin asset. */
export function pluginAssetHeaders(mime: string): Record<string, string> {
  return {
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // CSP blocks script execution when the SVG is navigated to directly
    // (same-origin). When loaded via <img> the browser already blocks SVG
    // scripts, but direct navigation doesn't.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  }
}

/** Extract the wildcard asset path after the route's `<anchor>/assets/`
 *  segment. The anchor (plugin id or catalog plugin name) disambiguates when
 *  another path segment is itself named `assets`. */
export function assetPathFromRequestPath(requestPath: string, anchor: string): string {
  const marker = `/${encodeURIComponent(anchor)}/assets/`
  const idx = requestPath.indexOf(marker)
  if (idx === -1) throw new HttpError(400, 'asset path is required')
  try {
    return decodeURIComponent(requestPath.slice(idx + marker.length))
  } catch {
    throw new HttpError(400, 'invalid asset path encoding')
  }
}
