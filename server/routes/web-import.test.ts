import { readFileSync, writeFileSync } from 'node:fs'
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

  it('reports and imports the source profile protocol with the credentials', async () => {
    const configDir = temp('web-import-target')
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: '', baseUrl: 'https://api.anthropic.com',
        modelList: ['model-a'], recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    const sourceDir = temp('web-import-openai-source')
    writeFileSync(join(sourceDir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'OpenAI', authToken: 'sk-openai-token',
        baseUrl: 'https://api.openai.com/v1', protocol: 'openai-chat',
        modelList: ['gpt-4o'], recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    const app = buildWebImportRouter({
      configDir,
      mcpStore: new McpConfigStore({ stateDir: configDir }),
      sourceDir,
    })

    const enumeration = await (await app.request('/config/web-import')).json() as WebImportEnumeration
    expect(enumeration.credentials?.protocol).toBe('openai-chat')

    const res = await app.request('/config/web-import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentials: true, mcp: [] }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as WebImportResult
    expect(body.credentials?.imported).toBe(true)

    const written = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')) as {
      profiles: Array<{ protocol?: string; authToken: string; baseUrl: string; modelList: string[] }>
    }
    expect(written.profiles[0].protocol).toBe('openai-chat')
    expect(written.profiles[0].baseUrl).toBe('https://api.openai.com/v1')
    expect(written.profiles[0].modelList).toEqual(['gpt-4o'])
    expect(written.profiles[0].authToken).toBe('sk-openai-token')
  })

  it('uses the source protocol defaults when a dialect switch carries no explicit endpoint/model list', async () => {
    const configDir = temp('web-import-target')
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: '', baseUrl: 'https://api.anthropic.com',
        modelList: ['anthropic/claude-sonnet-4-20250514'], recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    const sourceDir = temp('web-import-openai-minimal')
    writeFileSync(join(sourceDir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'default', name: 'OpenAI', authToken: 'sk-openai-token', protocol: 'openai-chat', recapModel: '' }],
      activeProfileId: 'default',
    }))
    const app = buildWebImportRouter({
      configDir,
      mcpStore: new McpConfigStore({ stateDir: configDir }),
      sourceDir,
    })

    const res = await app.request('/config/web-import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentials: true, mcp: [] }),
    })
    expect(res.status).toBe(200)
    const written = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')) as {
      profiles: Array<{ protocol?: string; baseUrl: string; modelList: string[] }>
    }
    expect(written.profiles[0].protocol).toBe('openai-chat')
    expect(written.profiles[0].baseUrl).toBe('https://api.openai.com/v1')
    expect(written.profiles[0].modelList).toEqual(['gpt-4o', 'gpt-4o-mini'])
  })
})