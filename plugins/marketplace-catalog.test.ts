import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUNDLED_PLUGIN_IDS } from '../server/app-plugins/builtin-marketplace.js'

const here = dirname(fileURLToPath(import.meta.url))

describe('official App Plugin marketplace catalog', () => {
  const catalog = JSON.parse(readFileSync(join(here, 'app-plugins-marketplace.json'), 'utf8')) as {
    appPlugins: Array<{ name: string; dir: string; version: string }>
  }

  it('every catalog entry points at a directory with a crw-plugin.json', () => {
    expect(catalog.appPlugins.length).toBeGreaterThan(0)
    for (const entry of catalog.appPlugins) {
      expect(existsSync(join(here, entry.dir, 'crw-plugin.json')), `missing crw-plugin.json for ${entry.dir}`).toBe(true)
    }
  })

  it('keeps the launcher bundled-id list in sync with the catalog manifests', () => {
    const manifestIds = catalog.appPlugins.map((entry) => {
      const manifest = JSON.parse(readFileSync(join(here, entry.dir, 'crw-plugin.json'), 'utf8')) as { id: string }
      return manifest.id
    })
    expect([...BUNDLED_PLUGIN_IDS].sort()).toEqual(manifestIds.sort())
  })

  it('keeps every catalog version equal to the plugin manifest version', () => {
    for (const entry of catalog.appPlugins) {
      const manifest = JSON.parse(readFileSync(join(here, entry.dir, 'crw-plugin.json'), 'utf8')) as { version: string }
      expect(entry.version, `catalog drift for ${entry.dir}`).toBe(manifest.version)
    }
  })
})
