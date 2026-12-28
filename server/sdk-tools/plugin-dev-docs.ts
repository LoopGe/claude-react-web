// Resolver and reader for the bundled App Plugin authoring documentation.
//
// Source runs (tsx) read docs/plugin-api and schemas/app-plugin-v2.json from
// the repository; built hosts read dist/plugin-docs, the copy produced by
// scripts/copy-plugin-docs.mjs (shared by the npm and desktop bundles).
// Resolution walks candidate directories relative to this module so the same
// code works under `tsx`, the bundled `dist/cli.mjs`, and the desktop main
// bundle. Nothing here touches the network or executes plugin code.

import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Marker doc every docs directory carries. */
const MANIFEST_DOC = 'manifest.md'
const SCHEMA_ID = 'schema'
const MAX_DOC_CHARS = 64 * 1024

export interface PluginDocsLocation {
  /** Directory holding the markdown authoring docs. */
  dir: string
  /** Absolute path to the manifest JSON Schema. */
  schemaFile: string
}

export interface PluginDocEntry {
  id: string
  title: string
  bytes: number
}

export interface PluginDocRead {
  id: string
  content: string
  truncated: boolean
}

/** Locate the bundled or in-repo docs relative to `here` (defaults to this
 *  module's directory). Returns null when no complete copy exists. */
export function resolvePluginDocsLocation(
  here = dirname(fileURLToPath(import.meta.url)),
): PluginDocsLocation | null {
  const candidates: PluginDocsLocation[] = [
    // Bundled `dist/cli.mjs` → dist/plugin-docs
    { dir: join(here, 'plugin-docs'), schemaFile: join(here, 'plugin-docs', 'app-plugin-v2.json') },
    // Bundled `dist/desktop/main.mjs` → dist/plugin-docs
    { dir: join(here, '..', 'plugin-docs'), schemaFile: join(here, '..', 'plugin-docs', 'app-plugin-v2.json') },
    // Source run `server/sdk-tools/...` → repo docs/plugin-api
    {
      dir: join(here, '..', '..', 'docs', 'plugin-api'),
      schemaFile: join(here, '..', '..', 'schemas', 'app-plugin-v2.json'),
    },
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate.dir, MANIFEST_DOC)) && existsSync(candidate.schemaFile)) return candidate
  }
  return null
}

function docIdForFile(name: string): string {
  return name === 'README.md' ? 'readme' : name.slice(0, -3)
}

function fileNameForDocId(id: string): string {
  return id === 'readme' ? 'README.md' : `${id}.md`
}

function headingOf(content: string, fallback: string): string {
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith('# ')) return line.slice(2).trim() || fallback
  }
  return fallback
}

/** List the available docs (README first, schema last). Each entry carries
 *  the document id, its first heading and its byte size. */
export async function listPluginDocs(location: PluginDocsLocation): Promise<PluginDocEntry[]> {
  const names = (await fs.readdir(location.dir)).filter((name) => name.endsWith('.md')).sort()
  const entries: PluginDocEntry[] = []
  for (const name of names) {
    const full = join(location.dir, name)
    let stat
    try {
      stat = await fs.stat(full)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    const content = await fs.readFile(full, 'utf8')
    entries.push({
      id: docIdForFile(name),
      title: headingOf(content, name),
      bytes: stat.size,
    })
  }
  entries.sort((a, b) => {
    if (a.id === 'readme') return -1
    if (b.id === 'readme') return 1
    return a.id.localeCompare(b.id)
  })
  try {
    const stat = await fs.stat(location.schemaFile)
    if (stat.isFile()) {
      entries.push({ id: SCHEMA_ID, title: 'crw-plugin.json JSON Schema (manifest v2)', bytes: stat.size })
    }
  } catch {
    /* schema omitted when absent */
  }
  return entries
}

/** Read one doc by id. Ids are validated against a strict slug grammar, so a
 *  caller can only reach a markdown file inside the docs directory (or the
 *  schema file). Long docs are truncated at MAX_DOC_CHARS. */
export async function readPluginDoc(location: PluginDocsLocation, id: string): Promise<PluginDocRead> {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`unknown plugin doc: ${id}`)
  const file = id === SCHEMA_ID ? location.schemaFile : join(location.dir, fileNameForDocId(id))
  let content: string
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile()) throw new Error('not a file')
    content = await fs.readFile(file, 'utf8')
  } catch {
    throw new Error(`unknown plugin doc: ${id}`)
  }
  if (content.length > MAX_DOC_CHARS) {
    return { id, content: content.slice(0, MAX_DOC_CHARS), truncated: true }
  }
  return { id, content, truncated: false }
}
