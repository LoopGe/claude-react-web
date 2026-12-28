import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { HOST_PLUGIN_API_VERSION } from '../shared/app-plugins/manifest.js'
import { validateManifest } from '../shared/app-plugins/manifest-validator.js'

const script = fileURLToPath(new URL('../packages/create-plugin/index.mjs', import.meta.url))

function rmRf(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

describe('create-plugin scaffold', () => {
  it('writes a dependency-free, host-valid plugin with no npm/build step', () => {
    const dir = mkdtempSync(join(tmpdir(), 'create-plugin-'))
    try {
      execFileSync(process.execPath, [script, 'demo-plugin'], { cwd: dir, encoding: 'utf8' })

      expect(existsSync(join(dir, 'crw-plugin.json'))).toBe(true)
      expect(existsSync(join(dir, 'dist', 'service.mjs'))).toBe(true)
      expect(existsSync(join(dir, 'README.md'))).toBe(true)
      // No SDK dependency, package.json, or build config is generated.
      for (const omitted of ['package.json', 'build.mjs', 'tsconfig.json', 'src']) {
        expect(existsSync(join(dir, omitted))).toBe(false)
      }

      const manifest = JSON.parse(readFileSync(join(dir, 'crw-plugin.json'), 'utf8')) as Record<string, unknown>
      expect(manifest.id).toBe('com.example.demo-plugin')
      const engines = manifest.engines as Record<string, string>
      expect(engines.pluginApi).toBe(`^${HOST_PLUGIN_API_VERSION}`)
      expect(engines.claudeReactWeb).toBe(`^${pkg.version}`)
      const validation = validateManifest(manifest, { hostVersion: pkg.version, hostNodeMajor: 20 })
      expect(validation.errors).toEqual([])
      expect(validation.ok).toBe(true)

      const service = readFileSync(join(dir, 'dist', 'service.mjs'), 'utf8')
      expect(service).not.toContain('@claude-react-web/plugin-api')
      expect(service).toContain('activate(ctx)')
      expect(service).toContain('ctx.tools.register')
      expect(service).toContain('ctx.tools.z')
      execFileSync(process.execPath, ['--check', join(dir, 'dist', 'service.mjs')], { encoding: 'utf8' })

      const readme = readFileSync(join(dir, 'README.md'), 'utf8')
      expect(readme).toContain('dist/service.mjs')
      expect(readme).toContain('Add plugin')
    } finally {
      rmRf(dir)
    }
  })

  it('keeps an explicit reverse-DNS plugin id and refuses to overwrite existing files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'create-plugin-'))
    try {
      execFileSync(process.execPath, [script, 'com.acme.tools'], { cwd: dir, encoding: 'utf8' })
      const manifest = JSON.parse(readFileSync(join(dir, 'crw-plugin.json'), 'utf8')) as {
        id: string
        contributes: { toolServers: Array<{ id: string }> }
      }
      expect(manifest.id).toBe('com.acme.tools')
      expect(manifest.contributes.toolServers[0]?.id).toBe('com-acme-tools')

      const before = readFileSync(join(dir, 'crw-plugin.json'), 'utf8')
      expect(() => execFileSync(process.execPath, [script, 'com.acme.tools'], {
        cwd: dir,
        stdio: 'pipe',
        encoding: 'utf8',
      })).toThrow()
      expect(readFileSync(join(dir, 'crw-plugin.json'), 'utf8')).toBe(before)
    } finally {
      rmRf(dir)
    }
  })
})
