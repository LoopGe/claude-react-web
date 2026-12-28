import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  listPluginDocs,
  readPluginDoc,
  resolvePluginDocsLocation,
} from './plugin-dev-docs.js'

function rmRf(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

describe('plugin-dev-docs', () => {
  let root: string
  let docsDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-docs-'))
    docsDir = join(root, 'plugin-docs')
    mkdirSync(docsDir, { recursive: true })
    writeFileSync(join(docsDir, 'manifest.md'), '# `crw-plugin.json` (manifest v2)\n\nManifest docs.\n')
    writeFileSync(join(docsDir, 'README.md'), '# Plugin authoring guide\n\nIndex docs.\n')
    writeFileSync(join(docsDir, 'tool-provider.md'), '# Tool providers\n\nRegister tools.\n')
    writeFileSync(join(docsDir, 'app-plugin-v2.json'), JSON.stringify({ $schema: 'test', type: 'object' }))
  })

  afterEach(() => {
    rmRf(root)
  })

  it('resolves the bundled layout and the source checkout layout', () => {
    const bundled = resolvePluginDocsLocation(root)
    expect(bundled).toEqual({
      dir: docsDir,
      schemaFile: join(docsDir, 'app-plugin-v2.json'),
    })

    // Source layout: <repo>/server/sdk-tools + <repo>/docs/plugin-api + schemas.
    const repo = mkdtempSync(join(tmpdir(), 'plugin-docs-src-'))
    try {
      mkdirSync(join(repo, 'docs', 'plugin-api'), { recursive: true })
      mkdirSync(join(repo, 'schemas'), { recursive: true })
      mkdirSync(join(repo, 'server', 'sdk-tools'), { recursive: true })
      writeFileSync(join(repo, 'docs', 'plugin-api', 'manifest.md'), '# Manifest\n')
      writeFileSync(join(repo, 'schemas', 'app-plugin-v2.json'), '{}')
      const source = resolvePluginDocsLocation(join(repo, 'server', 'sdk-tools'))
      expect(source).toEqual({
        dir: join(repo, 'docs', 'plugin-api'),
        schemaFile: join(repo, 'schemas', 'app-plugin-v2.json'),
      })
    } finally {
      rmRf(repo)
    }
  })

  it('returns null when no complete docs copy exists', () => {
    const empty = mkdtempSync(join(tmpdir(), 'plugin-docs-empty-'))
    try {
      expect(resolvePluginDocsLocation(empty)).toBeNull()
    } finally {
      rmRf(empty)
    }
  })

  it('lists docs with README first, schema last and headings as titles', async () => {
    const docs = await listPluginDocs({ dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') })
    expect(docs.map((d) => d.id)).toEqual(['readme', 'manifest', 'tool-provider', 'schema'])
    expect(docs[0]).toMatchObject({ title: 'Plugin authoring guide' })
    expect(docs[1]).toMatchObject({ title: '`crw-plugin.json` (manifest v2)' })
    expect(docs.at(-1)).toMatchObject({ id: 'schema', title: 'crw-plugin.json JSON Schema (manifest v2)' })
    expect(docs[1]!.bytes).toBeGreaterThan(0)
  })

  it('reads markdown and the schema by id', async () => {
    const location = { dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') }
    const manifest = await readPluginDoc(location, 'manifest')
    expect(manifest.content).toContain('Manifest docs.')
    expect(manifest.truncated).toBe(false)
    const readme = await readPluginDoc(location, 'readme')
    expect(readme.content).toContain('Index docs.')
    const schema = await readPluginDoc(location, 'schema')
    expect(schema.content).toContain('"type":"object"')
  })

  it('rejects traversal ids and unknown topics', async () => {
    const location = { dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') }
    await expect(readPluginDoc(location, '../README')).rejects.toThrow(/unknown plugin doc/)
    await expect(readPluginDoc(location, 'MANIFEST')).rejects.toThrow(/unknown plugin doc/)
    await expect(readPluginDoc(location, 'missing')).rejects.toThrow(/unknown plugin doc/)
  })

  it('truncates overly long docs', async () => {
    writeFileSync(join(docsDir, 'big.md'), `# Big\n${'x'.repeat(70 * 1024)}\n`)
    const location = { dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') }
    const big = await readPluginDoc(location, 'big')
    expect(big.truncated).toBe(true)
    expect(big.content.length).toBe(64 * 1024)
  })
})
