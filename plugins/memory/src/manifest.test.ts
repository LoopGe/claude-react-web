import { describe, expect, it } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateManifest } from '../../../shared/app-plugins/manifest-validator.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'crw-plugin.json'), 'utf8'))

describe('memory plugin manifest', () => {
  const opts = { hostVersion: '0.8.0', hostNodeMajor: 20 }

  it('requires the plugin API 2.12 panel settings surface', () => {
    expect(manifest.engines.pluginApi).toBe('^2.12.0')
  })

  it('validates and resolves its contributions', () => {
    const result = validateManifest(manifest, opts)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.warnings).toEqual([])
    expect(result.contributions?.memoryProvider).toMatchObject({
      id: 'memory.claude-react-web.auto-memory',
      priority: 100,
    })
    expect(result.contributions?.sessionSettings).toHaveLength(1)
    expect(result.contributions?.sessionSettings[0]).toMatchObject({ location: 'panel' })
    expect(result.contributions?.sessionSettings[0].properties.map((p) => p.key)).toEqual([
      'autoMemoryEnabled',
      'autoMemoryDirectory',
      'autoDreamEnabled',
    ])
    expect(result.contributions?.panels[0]).toMatchObject({
      id: 'memory.claude-react-web.memory',
      location: 'session.side',
    })
    expect(result.contributions?.commands[0]).toMatchObject({
      id: 'memory.claude-react-web.rpc',
      clientData: true,
    })
    expect(result.permissions.map((p) => p.permission)).toEqual(['memory.provider'])
  })

  it('ships prebuilt service and client bundles', () => {
    expect(existsSync(join(root, 'dist', 'service.mjs'))).toBe(true)
    expect(existsSync(join(root, 'dist', 'client.mjs'))).toBe(true)
  })
})
