// P4: a manifest may carry per-language labels on every user-visible field.
// Plain strings remain valid — this file only pins the map form, and the
// existing validator suite keeps covering the string form untouched.

import { describe, expect, it } from 'vitest'
import { validateManifest } from './manifest-validator.js'
import type { PluginManifest } from './manifest.js'

const opts = { hostVersion: '2.6.0', hostNodeMajor: 20 }

const localized: PluginManifest = {
  manifestVersion: 2,
  id: 'com.example.localized',
  name: { en: 'Localized', zh: '本地化示例' },
  description: { en: 'Every label has two languages.', zh: '每个标签都有两种语言。' },
  version: '1.0.0',
  engines: { claudeReactWeb: '^2.5.0', pluginApi: '^2.0.0', node: '>=20' },
  runtime: { service: 'dist/service.mjs' },
  permissions: ['storage'],
  contributes: {
    commands: [{ id: 'com.example.localized.run', title: { en: 'Run', zh: '运行' } }],
    contextMenus: [
      {
        id: 'com.example.localized.menu',
        location: 'message.selectionContextMenu',
        commandId: 'com.example.localized.run',
        title: { en: 'Localized', zh: '本地化示例' },
      },
    ],
    actions: [
      {
        id: 'com.example.localized.header',
        location: 'chat.header',
        commandId: 'com.example.localized.run',
        title: { en: 'Run', zh: '运行' },
      },
    ],
    configuration: {
      properties: [
        {
          key: 'com.example.localized.target',
          type: 'string',
          title: { en: 'Target', zh: '目标' },
          description: { en: 'Where to send it.', zh: '发到哪里。' },
          default: 'a',
        },
      ],
    },
  },
}

describe('validateManifest — localized labels', () => {
  it('accepts a fully localized v2 manifest', () => {
    const r = validateManifest(localized, opts)
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.contributions?.commands).toHaveLength(1)
    expect(r.contributions?.contextMenus).toHaveLength(1)
    expect(r.contributions?.actions).toHaveLength(1)
  })

  it('keeps the map verbatim rather than resolving at load time', () => {
    const r = validateManifest(localized, opts)
    expect(r.contributions?.commands?.[0].title).toEqual({ en: 'Run', zh: '运行' })
  })

  it('still rejects a missing name, in either form', () => {
    const r = validateManifest({ ...localized, name: '' }, opts)
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/name is required/)
  })

  it('rejects a map whose values are all blank, with the same message as an empty string', () => {
    const r = validateManifest(
      { ...localized, contributes: { ...localized.contributes, commands: [{ id: 'com.example.localized.run', title: { en: '  ' } }] } },
      opts,
    )
    // Contribution diagnostics are warnings, not blockers: offending items are
    // dropped and the manifest still loads, exactly as for the string form.
    expect(r.warnings.join()).toMatch(/command 'com\.example\.localized\.run' title is required/)
    expect(r.contributions?.commands).toEqual([])
  })

  it('rejects a non-string value inside the map', () => {
    const r = validateManifest(
      { ...localized, name: { en: 42 } as unknown as PluginManifest['name'] },
      opts,
    )
    expect(r.ok).toBe(false)
    expect(r.errors.join()).toMatch(/name is required/)
  })

  it('rejects a malformed configuration label', () => {
    const r = validateManifest(
      {
        ...localized,
        contributes: {
          ...localized.contributes,
          configuration: {
            properties: [
              { key: 'com.example.localized.target', type: 'string', title: [] as unknown as string, default: 'a' },
            ],
          },
        },
      },
      opts,
    )
    expect(r.warnings.join()).toMatch(/configuration 'com\.example\.localized\.target' title must be a string or language map/)
    expect(r.contributions?.configuration.properties).toEqual([])
  })
})
