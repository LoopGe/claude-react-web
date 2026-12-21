import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { PluginStore, isStoreId, isStoreVersion, isStoredPath } from './plugin-store.js'

/** A plugin source tree shaped like a real plugin: build output + assets next
 *  to everything the store must NOT copy. */
function buildSource(root: string, id = 'com.example.demo'): string {
  const dir = join(root, 'source')
  mkdirSync(join(dir, 'dist', 'chunks'), { recursive: true })
  mkdirSync(join(dir, 'assets', 'icons'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'evil'), { recursive: true })
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify({ manifestVersion: 2, id, version: '1.0.0' }))
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}')
  writeFileSync(join(dir, 'README.md'), '# demo')
  writeFileSync(join(dir, 'LICENSE'), 'MIT')
  writeFileSync(join(dir, 'icon.svg'), '<svg/>')
  writeFileSync(join(dir, 'NOTES.txt'), 'not shipped')
  writeFileSync(join(dir, 'dist', 'service.mjs'), 'export const activate = () => {}\n')
  writeFileSync(join(dir, 'dist', 'chunks', 'a.mjs'), 'export const a = 1\n')
  writeFileSync(join(dir, 'dist', 'service.mjs.map'), '{}')
  writeFileSync(join(dir, 'assets', 'icons', 'logo.svg'), '<svg/>')
  writeFileSync(join(dir, 'src', 'service.ts'), 'this is source, not shipped')
  writeFileSync(join(dir, 'node_modules', 'evil', 'index.js'), 'evil')
  writeFileSync(join(dir, '.git', 'config'), 'secret')
  return dir
}

describe('plugin store', () => {
  let root: string
  let store: PluginStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'crw-plugin-store-'))
    store = new PluginStore(root)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('copies the whitelist and nothing else', async () => {
    const src = buildSource(root)
    const staged = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    expect(staged.files).toEqual([
      'LICENSE',
      'README.md',
      'assets/icons/logo.svg',
      'crw-plugin.json',
      'dist/chunks/a.mjs',
      'dist/service.mjs',
      'dist/service.mjs.map',
      'icon.svg',
      'package.json',
    ])
    expect(existsSync(join(staged.dir, 'src'))).toBe(false)
    expect(existsSync(join(staged.dir, 'node_modules'))).toBe(false)
    expect(existsSync(join(staged.dir, '.git'))).toBe(false)
    expect(existsSync(join(staged.dir, 'NOTES.txt'))).toBe(false)
    // The whole point: the installed copy is independent of the source.
    rmSync(src, { recursive: true, force: true })
    expect(readFileSync(join(staged.dir, 'dist', 'service.mjs'), 'utf8')).toContain('activate')
  })

  it('refuses a symlink that would be copied', async () => {
    const src = buildSource(root)
    try {
      symlinkSync(join(src, 'src', 'service.ts'), join(src, 'dist', 'linked.mjs'))
    } catch {
      return // Windows without developer mode / privileges — not testable here.
    }
    await expect(
      store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src }),
    ).rejects.toThrow(/refusing symlink dist\/linked\.mjs/)
    expect(await store.listVersions('com.example.demo')).toEqual([])
  })

  it('ignores a stray symlink outside the copied set', async () => {
    const src = buildSource(root)
    try {
      symlinkSync(join(src, 'README.md'), join(src, 'src', 'linked.md'))
    } catch {
      return
    }
    const staged = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    expect(staged.files).not.toContain('src/linked.md')
  })

  it('keeps several published versions and removes only the requested one', async () => {
    const src = buildSource(root)
    const first = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    await store.stage({ id: 'com.example.demo', version: '1.1.0', sourceDir: src })
    expect(await store.listVersions('com.example.demo')).toEqual(['1.1.0', '1.0.0'])
    expect(await store.hasVersion('com.example.demo', '1.0.0')).toBe(true)
    expect(first.dir).toBe(join(store.root, 'com.example.demo', '1.0.0'))
    await store.removeVersion('com.example.demo', '1.0.0')
    expect(await store.listVersions('com.example.demo')).toEqual(['1.1.0'])
  })

  it('reuses a published version instead of replacing it', async () => {
    const src = buildSource(root)
    const first = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    writeFileSync(join(src, 'dist', 'service.mjs'), 'export const activate = () => { /* v2 */ }\n')
    const again = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    expect(again.dir).toBe(first.dir)
    // Immutable: the already-published content wins over a changed source.
    expect(readFileSync(join(again.dir, 'dist', 'service.mjs'), 'utf8')).not.toContain('v2')
    expect(readdirSync(join(store.root, 'com.example.demo'))).toEqual(['1.0.0'])
  })

  it('refuses a different manifest hash for an already-published version', async () => {
    const src = buildSource(root)
    const manifestRaw = readFileSync(join(src, 'crw-plugin.json'), 'utf8')
    const hash = createHash('sha256').update(manifestRaw).digest('hex')
    const first = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src, expectManifestHash: hash })
    expect(first.bytes).toBeGreaterThan(0)

    writeFileSync(join(src, 'crw-plugin.json'), JSON.stringify({ manifestVersion: 2, id: 'com.example.demo', version: '1.0.0', permissions: ['ai.request'] }))
    const changedHash = createHash('sha256').update(readFileSync(join(src, 'crw-plugin.json'))).digest('hex')
    await expect(
      store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src, expectManifestHash: changedHash }),
    ).rejects.toThrow(/already published with different content/)
    // The previously published copy is untouched and no temp dirs remain.
    expect(readFileSync(join(first.dir, 'crw-plugin.json'), 'utf8')).toBe(manifestRaw)
    expect(readdirSync(join(store.root, 'com.example.demo'))).toEqual(['1.0.0'])
  })

  it('shares one published artifact across instances', async () => {
    const src = buildSource(root)
    const manifestRaw = readFileSync(join(src, 'crw-plugin.json'), 'utf8')
    const hash = createHash('sha256').update(manifestRaw).digest('hex')
    const first = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    const reopened = new PluginStore(root)
    const second = await reopened.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src, expectManifestHash: hash })
    expect(second.dir).toBe(first.dir)
    expect(await reopened.listVersions('com.example.demo')).toEqual(['1.0.0'])
  })

  it('serializes concurrent publishes of the same version', async () => {
    const src = buildSource(root)
    const results = await Promise.all([
      store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src }),
      new PluginStore(root).stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src }),
    ])
    expect(results[0].dir).toBe(results[1].dir)
    expect(await store.listVersions('com.example.demo')).toEqual(['1.0.0'])
  })

  it('fails a source without a manifest and leaves nothing behind', async () => {
    const empty = join(root, 'empty')
    mkdirSync(join(empty, 'dist'), { recursive: true })
    writeFileSync(join(empty, 'dist', 'service.mjs'), '')
    await expect(
      store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: empty }),
    ).rejects.toThrow(/no crw-plugin\.json/)
    expect(await store.listVersions('com.example.demo')).toEqual([])
    expect(readdirSync(join(store.root, 'com.example.demo'))).toEqual([])
  })

  it('never lets an id or version escape the store', async () => {
    const src = buildSource(root)
    for (const badId of ['../evil', 'a/b', 'a\\b', 'evil..id', 'Evil', '']) {
      await expect(
        store.stage({ id: badId, version: '1.0.0', sourceDir: src }),
      ).rejects.toThrow(/unsafe plugin id/)
    }
    for (const badVersion of ['../1', '1/2', '1..0', '.hidden', '']) {
      await expect(
        store.stage({ id: 'com.example.demo', version: badVersion, sourceDir: src }),
      ).rejects.toThrow(/unsafe version/)
    }
  })
})

describe('plugin store — name + path predicates', () => {
  it('accepts reverse-DNS ids and semver-ish versions', () => {
    expect(isStoreId('com.example.git-panel')).toBe(true)
    expect(isStoreId('translator.claude-react-web')).toBe(true)
    expect(isStoreId('Bad.Id')).toBe(false)
    expect(isStoreId('a..b')).toBe(false)
    expect(isStoreVersion('1.0.0')).toBe(true)
    expect(isStoreVersion('1.2.0-beta.15+build')).toBe(true)
    expect(isStoreVersion('1.0.0/../x')).toBe(false)
    expect(isStoreVersion('v1')).toBe(false)
  })

  it('whitelists manifest, build output, assets and licence only', () => {
    expect(isStoredPath('crw-plugin.json')).toBe(true)
    expect(isStoredPath('dist/service.mjs')).toBe(true)
    expect(isStoredPath('assets/a/b.png')).toBe(true)
    expect(isStoredPath('LICENSE')).toBe(true)
    expect(isStoredPath('README.md')).toBe(true)
    expect(isStoredPath('icon.svg')).toBe(true)
    expect(isStoredPath('photo.PNG')).toBe(true)
    expect(isStoredPath('images/logo.svg')).toBe(false)
    expect(isStoredPath('notes.svg')).toBe(true)
    expect(isStoredPath('icon.txt')).toBe(false)
    expect(isStoredPath('src/service.ts')).toBe(false)
    expect(isStoredPath('dist/../src/service.ts')).toBe(false)
    expect(isStoredPath('node_modules/x/index.js')).toBe(false)
  })
})
