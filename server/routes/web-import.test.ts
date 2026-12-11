import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpConfigStore } from '../mcp-config.js'
import { rmRf, tempDir } from '../__test-utils__/index.js'
import type { WebImportEnumeration, WebImportResult } from '../../shared/web-import.js'
import { buildWebImportRouter } from './web-import.js'

const dirs: string[] = []

function temp(suffix: string): string {
  const dir = tempDir(suffix)
  dirs.push(dir)
  return dir
}

function seedSource(dir: string): void {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    profiles: [{
      id: 'default',
      name: 'Default',
      authToken: 'sk-ant-secret-token',
      baseUrl: 'https://api.example.com',
      modelList: ['model-a'],
    }],
    activeProfileId: 'default',
  }))
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmRf(dir)
})

describe('/config/web-import', () => {
  it('reports nothing importable when the desktop shares the source dir', async () => {
    const configDir = temp('web-import-target')
    seedSource(configDir)
    const app = buildWebImportRouter({
      configDir,
      mcpStore: new McpConfigStore({ stateDir: configDir }),
      sourceDir: configDir,
    })

    const res = await app.request('/config/web-import')
    expect(res.status).toBe(200)
    const body = await res.json() as WebImportEnumeration
    expect(body.exists).toBe(false)
    expect(body.credentials).toBeNull()
    expect(body.mcp).toEqual([])
  })

  it('treats a same-dir POST as a no-op', async () => {
    const configDir = temp('web-import-target')
    seedSource(configDir)
    const app = buildWebImportRouter({
      configDir,
      mcpStore: new McpConfigStore({ stateDir: configDir }),
      sourceDir: configDir,
    })

    const res = await app.request('/config/web-import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentials: true, mcp: ['server'] }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      credentials: null,
      mcp: { imported: [], skipped: [], failed: [] },
    } satisfies WebImportResult)
  })

  it('still enumerates a distinct legacy source without leaking the token', async () => {
    const configDir = temp('web-import-target')
    const sourceDir = temp('web-import-source')
    seedSource(sourceDir)
    const app = buildWebImportRouter({
      configDir,
      mcpStore: new McpConfigStore({ stateDir: configDir }),
      sourceDir,
    })

    const res = await app.request('/config/web-import')
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('sk-ant-secret-token')
    const body = JSON.parse(text) as WebImportEnumeration
    expect(body.exists).toBe(true)
    expect(body.credentials).toMatchObject({
      available: true,
      hasToken: true,
    })
    expect(body.credentials?.authTokenMasked).toBeDefined()
  })
})