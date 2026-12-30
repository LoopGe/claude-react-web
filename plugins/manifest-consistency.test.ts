// Invariants for the bundled marketplace manifests (`plugins/*/crw-plugin.json`).
// Individual plugins keep their own manifest tests for behavior; this scan keeps
// the whole catalog consistent (API ranges, activation events, runtime assets,
// and clean validator output) when a new bundled plugin is added.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { PluginManifest } from '../shared/app-plugins/manifest.js'
import { validateManifest } from '../shared/app-plugins/manifest-validator.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pluginsRoot = join(root, 'plugins')
const hostVersion = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
const hostNodeMajor = Number(process.versions.node.split('.')[0])

// Policy: `engines.pluginApi` is the minimum API surface a bundled plugin
// actually uses (not automatically the current host API). Bumping a plugin to
// a newer feature requires updating this table in the same change; see
// docs/plugin-api/manifest.md.
const EXPECTED_PLUGIN_API: Record<string, string> = {
  'claude-plugins': '^2.3.0',
  'computer-use': '^2.14.0',
  dingtalk: '^2.5.0',
  feishu: '^2.5.0',
  'git-tools': '^2.0.0',
  linear: '^2.5.0',
  memory: '^2.14.0',
  notion: '^2.5.0',
  'quota-monitor': '^2.0.0',
  'system-stats': '^2.0.0',
  'tencent-docs': '^2.5.0',
  'tencent-meeting': '^2.5.0',
  translator: '^2.0.0',
  wecom: '^2.5.0',
}

const bundledDirs = readdirSync(pluginsRoot)
  .filter(
    (name) =>
      statSync(join(pluginsRoot, name)).isDirectory() &&
      existsSync(join(pluginsRoot, name, 'crw-plugin.json')),
  )
  .sort()

function readManifest(dir: string): PluginManifest {
  return JSON.parse(readFileSync(join(pluginsRoot, dir, 'crw-plugin.json'), 'utf8')) as PluginManifest
}

describe('bundled plugin manifests', () => {
  it('covers every bundled plugin in the API range policy table', () => {
    expect(bundledDirs).toEqual(Object.keys(EXPECTED_PLUGIN_API).sort())
  })

  it('validates cleanly and matches the declared pluginApi range', () => {
    for (const dir of bundledDirs) {
      const manifest = readManifest(dir)
      const result = validateManifest(manifest, {
        hostVersion,
        hostNodeMajor,
        isWindows: process.platform === 'win32',
      })
      expect(result.errors, `${dir}: unexpected validation errors`).toEqual([])
      expect(result.warnings, `${dir}: unexpected validation warnings`).toEqual([])
      expect(result.ok, `${dir}: manifest should be valid`).toBe(true)
      expect(manifest.engines.pluginApi, `${dir}: pluginApi range changed without updating the policy table`).toBe(
        EXPECTED_PLUGIN_API[dir],
      )
    }
  })

  it('uses only supported activation events', () => {
    for (const dir of bundledDirs) {
      const manifest = readManifest(dir)
      for (const event of manifest.activationEvents ?? []) {
        expect(event, `${dir}: unsupported activation event`).toBe('onStartup')
      }
    }
  })

  it('declares runtime entries that exist in the plugin dist', () => {
    for (const dir of bundledDirs) {
      const manifest = readManifest(dir)
      const runtime = manifest.runtime
      expect(runtime.service ?? runtime.client, `${dir}: missing runtime entry`).toBeTruthy()
      for (const field of ['service', 'client'] as const) {
        const entry = runtime[field]
        if (entry === undefined) continue
        expect(entry.endsWith('.mjs'), `${dir}: ${field} must be a prebuilt .mjs`).toBe(true)
        expect(existsSync(join(pluginsRoot, dir, entry)), `${dir}: missing runtime.${field} ${entry}`).toBe(true)
      }
    }
  })

  it('qualifies contribution ids with the plugin id', () => {
    for (const dir of bundledDirs) {
      const manifest = readManifest(dir)
      const contributes = manifest.contributes
      const prefix = `${manifest.id}.`
      for (const key of ['commands', 'contextMenus', 'actions'] as const) {
        for (const item of contributes[key] ?? []) {
          expect(item.id.startsWith(prefix), `${dir}: ${key} id '${item.id}' lacks prefix '${prefix}'`).toBe(true)
        }
      }
      for (const prop of contributes.configuration?.properties ?? []) {
        expect(prop.key.startsWith(prefix), `${dir}: configuration key '${prop.key}' lacks prefix '${prefix}'`).toBe(
          true,
        )
      }
    }
  })
})
