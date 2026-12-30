import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildPlugin } from './plugin-build.mjs'

const roots: string[] = []

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function plugin(
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'crw-plugin-build-'))
  roots.push(dir)
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify(manifest))
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return dir
}

describe('plugin-build', () => {
  it('builds a source-backed plugin through the shared SDK aliases and banner, then detects drift', async () => {
    const dir = plugin(
      { id: 'test.plugin', runtime: { service: 'dist/service.mjs' } },
      {
        'src/service.ts':
          "import { createRequire } from 'node:module'\n" +
          "import { rpcSchema } from '@claude-react-web/plugin-api/rpc'\n" +
          'export const ping = rpcSchema((value: unknown) => value)\n' +
          'export const hasRequire = typeof createRequire === "function"\n',
      },
    )

    const built = await buildPlugin(dir)
    expect(built.built).toEqual(['dist/service.mjs'])

    const out = readFileSync(join(dir, 'dist/service.mjs'), 'utf8')
    expect(out).toContain("import { createRequire as __crwCreateRequire } from 'node:module'")
    expect(out).toContain('import { createRequire } from "node:module"')
    expect(out).not.toContain('@claude-react-web/plugin-api')
    // The bundle must be valid ESM even when source also imports createRequire.
    const probe = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(pathToFileURL(join(dir, 'dist/service.mjs')).href)}); console.log(JSON.stringify({ hasRequire: m.hasRequire }))`,
      ],
      { encoding: 'utf8' },
    )
    expect(JSON.parse(probe.trim())).toEqual({ hasRequire: true })

    const fresh = await buildPlugin(dir, { check: true })
    expect(fresh.drifted).toEqual([])

    writeFileSync(join(dir, 'src/service.ts'), "import { rpcSchema } from '@claude-react-web/plugin-api/rpc'\nexport const ping = rpcSchema((value: unknown) => ({ value }))\n")
    const stale = await buildPlugin(dir, { check: true })
    expect(stale.drifted).toHaveLength(1)
    expect(stale.drifted[0].reason).toContain('differs from fresh build')
    // Check mode never rewrites the committed bundle.
    expect(readFileSync(join(dir, 'dist/service.mjs'), 'utf8')).toBe(out)
  })

  it('skips static plugins and flags missing declared runtime files', async () => {
    const dir = plugin({ id: 'static.plugin', runtime: { service: 'dist/service.mjs' } })

    const missing = await buildPlugin(dir, { check: true })
    expect(missing.built).toEqual([])
    expect(missing.skipped).toEqual(['dist/service.mjs'])
    expect(missing.drifted).toHaveLength(1)
    expect(missing.drifted[0].reason).toContain('declared runtime file is missing')

    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'dist/service.mjs'), 'export default {}\n')
    const present = await buildPlugin(dir, { check: true })
    expect(present.drifted).toEqual([])
  })

  it('builds client bundles without the node banner', async () => {
    const dir = plugin(
      { id: 'client.plugin', runtime: { client: 'dist/client.mjs' } },
      { 'src/client.ts': 'export const label: string = "ok"\n' },
    )

    const built = await buildPlugin(dir)
    expect(built.built).toEqual(['dist/client.mjs'])
    expect(readFileSync(join(dir, 'dist/client.mjs'), 'utf8')).not.toContain('createRequire')
  })
})
