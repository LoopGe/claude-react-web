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
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify({ manifestVersion: 1, id, version: '1.0.0' }))
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}')
  writeFileSync(join(dir, 'README.md'), '# demo')
  writeFileSync(join(dir, 'LICENSE'), 'MIT')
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

  it('keeps several versions and refuses to remove the active one', async () => {
    const src = buildSource(root)
    await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    await store.stage({ id: 'com.example.demo', version: '1.1.0', sourceDir: src })
    await store.setActive('com.example.demo', '1.1.0')

    expect(await store.getActive('com.example.demo')).toBe('1.1.0')
    expect(await store.listVersions('com.example.demo')).toEqual(['1.1.0', '1.0.0'])
    expect(await store.activeDir('com.example.demo')).toBe(join(store.root, 'com.example.demo', '1.1.0'))

    // Rollback is a pointer flip, not a reinstall: both dirs are still there.
    await store.setActive('com.example.demo', '1.0.0')
    expect(await store.listVersions('com.example.demo')).toEqual(['1.1.0', '1.0.0'])
    await expect(store.removeVersion('com.example.demo', '1.0.0')).rejects.toThrow(/active/)
    await store.removeVersion('com.example.demo', '1.1.0')
    expect(await store.listVersions('com.example.demo')).toEqual(['1.0.0'])
  })

  it('replaces an existing version without leaving temp dirs behind', async () => {
    const src = buildSource(root)
    await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    writeFileSync(join(src, 'dist', 'service.mjs'), 'export const activate = () => { /* v2 */ }\n')
    const staged = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    expect(readFileSync(join(staged.dir, 'dist', 'service.mjs'), 'utf8')).toContain('v2')
    const entries = readdirSync(join(store.root, 'com.example.demo'))
    expect(entries).toEqual(['1.0.0'])
  })

  it('aborts on a manifest that changed since validation, keeping the old copy', async () => {
    const src = buildSource(root)
    const manifestRaw = readFileSync(join(src, 'crw-plugin.json'), 'utf8')
    const hash = createHash('sha256').update(manifestRaw).digest('hex')
    const first = await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src, expectManifestHash: hash })
    expect(first.bytes).toBeGreaterThan(0)

    // The integration's job is to pass the hash it validated; this proves the
    // store refuses to swap when the source moved under it.
    writeFileSync(join(src, 'crw-plugin.json'), JSON.stringify({ manifestVersion: 1, id: 'com.example.demo', version: '1.0.0', permissions: ['ai.request'] }))
    await expect(
      store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src, expectManifestHash: hash }),
    ).rejects.toThrow(/changed since it was validated/)
    // The previously staged copy is untouched and no temp dirs remain.
    expect(readFileSync(join(first.dir, 'crw-plugin.json'), 'utf8')).toBe(manifestRaw)
    expect(readdirSync(join(store.root, 'com.example.demo'))).toEqual(['1.0.0'])
  })

  it('persists the active pointer across instances', async () => {
    const src = buildSource(root)
    await store.stage({ id: 'com.example.demo', version: '1.0.0', sourceDir: src })
    await store.setActive('com.example.demo', '1.0.0')
    const reopened = new PluginStore(root)
    expect(await reopened.getActive('com.example.demo')).toBe('1.0.0')
  })

  it('rejects an active version that was never staged', async () => {
    await expect(store.setActive('com.example.demo', '9.9.9')).rejects.toThrow(/no version 9\.9\.9/)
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
    expect(isStoredPath('src/service.ts')).toBe(false)
    expect(isStoredPath('dist/../src/service.ts')).toBe(false)
    expect(isStoredPath('node_modules/x/index.js')).toBe(false)
  })
})
