import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateManifest } from '../../../shared/app-plugins/manifest-validator.js'

const here = dirname(fileURLToPath(import.meta.url))

describe('quota-monitor manifest', () => {
  const manifest = JSON.parse(readFileSync(join(here, '..', 'crw-plugin.json'), 'utf8'))

  it('is a valid v2 manifest with the widget + broker allowlist intact', () => {
    const r = validateManifest(manifest, { hostVersion: '0.8.0', hostNodeMajor: 20 })
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(manifest.manifestVersion).toBe(2)
    expect(r.contributions?.widgets?.[0].id).toBe('quota-monitor.claude-react-web.overview')
    expect(r.contributions?.widgets?.[0].location).toBe('global.bottomLeft')
    // The widget id checked by the host's v2 sink is the manifest's own id.
    expect(r.permissions.map((p) => p.permission)).toContain('network.fetch')
  })
})
