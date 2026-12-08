import { readFile, stat } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { validateManifest } from '../../shared/app-plugins/manifest-validator.js'

const root = new URL('../../plugins/git-panel/', import.meta.url)

describe('git-panel bundled plugin', () => {
  it('validates as a client-only v2 manifest with a side-panel git panel', async () => {
    const manifest = JSON.parse(await readFile(new URL('crw-plugin.json', root), 'utf8'))
    const result = validateManifest(manifest, { hostVersion: '0.8.0', hostNodeMajor: 20 })
    expect(result.ok).toBe(true)
    expect(result.warnings).toEqual([])
    expect(manifest.runtime).toEqual({ client: 'dist/client.mjs' })
    // `session.side` (plugin API 2.2): the host's Git page hosts it on wide
    // viewports; narrow viewports fall back to the overlay.
    expect(manifest.contributes.panels).toEqual([
      { id: 'git', title: 'Git', icon: 'git', location: 'session.side', width: 480, order: 10 },
    ])
    expect(manifest.engines.pluginApi).toBe('^2.2.0')
    expect(result.permissions).toEqual([])
  })

  it('ships a small prebuilt client bundle', async () => {
    const info = await stat(new URL('dist/client.mjs', root))
    expect(info.isFile()).toBe(true)
    expect(info.size).toBeGreaterThan(1000)
    expect(info.size).toBeLessThan(4 * 1024 * 1024)
    const source = await readFile(new URL('dist/client.mjs', root), 'utf8')
    expect(source).toContain('registerPanel')
    expect(source).not.toContain('from"react"')
  })
})
