// Shared copy of the public App Plugin authoring docs.
//
// The plugin-dev-tools MCP server serves these documents to sessions creating
// plugins. The npm package (build.mjs) and the desktop bundle
// (desktop/build.mjs) both ship the same copy at dist/plugin-docs, so source
// runs (docs/plugin-api) and built hosts resolve a single corpus. The manifest
// JSON Schema is copied beside them as app-plugin-v2.json.

import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const docsRoot = join(root, 'docs', 'plugin-api')
const schemaFile = join(root, 'schemas', 'app-plugin-v2.json')

/** Copy the docs and schema to `dest` (repo-root relative). The previous copy
 *  is removed first so stale documents never survive into a build. */
export function copyPluginDocs(dest) {
  const target = resolvePath(root, dest)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(docsRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    copyFileSync(join(docsRoot, entry.name), join(target, entry.name))
  }
  copyFileSync(schemaFile, join(target, 'app-plugin-v2.json'))
}
