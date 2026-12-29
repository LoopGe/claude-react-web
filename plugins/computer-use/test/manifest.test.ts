import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateManifest } from '../../../shared/app-plugins/manifest-validator.js'

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../crw-plugin.json', import.meta.url)), 'utf8'),
) as unknown
const hostPackage = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'),
) as { version: string }

describe('computer-use manifest', () => {
  it('passes the host App Plugin v2 validator', () => {
    const hostNodeMajor = Number(process.versions.node.split('.')[0])
    const result = validateManifest(manifest, {
      isWindows: process.platform === 'win32',
      hostVersion: hostPackage.version,
      hostNodeMajor,
    })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.permissions.map((permission) => permission.permission)).toEqual(
      expect.arrayContaining(['process.execute', 'storage', 'ui.dialogs']),
    )
    expect(result.contributions?.settingsPages?.map((page) => page.id)).toEqual([
      'computer-use.claude-react-web.permissions',
    ])
    expect(result.contributions?.commands?.map((command) => command.id)).toEqual(
      expect.arrayContaining([
        'computer-use.claude-react-web.permissions',
        'computer-use.claude-react-web.revoke-always',
        'computer-use.claude-react-web.clear-denied',
      ]),
    )
    expect(result.contributions?.commands?.some((command) => command.clientData)).toBe(false)
    expect(manifest).toMatchObject({ version: '0.10.0' })
    const properties = (manifest as {
      contributes?: { configuration?: { properties?: Array<{ key: string; type: string; default?: unknown }> } }
    }).contributes?.configuration?.properties ?? []
    expect(properties).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: 'computer-use.claude-react-web.overlayFeedback',
        type: 'boolean',
        default: true,
      }),
      expect.objectContaining({
        key: 'computer-use.claude-react-web.actionFrame',
        type: 'boolean',
        default: false,
      }),
    ]))
  })
})
