import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateLegacyMemoryConfig } from './memory-config-migration.js'
import { setConfigPath } from '../config.js'

const dirs: string[] = []

afterEach(async () => {
  setConfigPath(undefined)
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function stateDirWithConfig(config: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'memory-config-migration-'))
  dirs.push(dir)
  await writeFile(join(dir, 'config.json'), JSON.stringify(config))
  return dir
}

const pluginConfigPath = (stateDir: string): string =>
  join(stateDir, 'app-plugins', 'data', 'memory.claude-react-web', 'config.json')

describe('migrateLegacyMemoryConfig', () => {
  it('copies valid legacy dream thresholds into the memory plugin config and strips them from config.json', async () => {
    const dir = await stateDirWithConfig({
      nativeDreamAfterMs: 3600000,
      nativeDreamSessionCount: 3,
      historyCap: 42,
    })
    await migrateLegacyMemoryConfig(dir)
    const pluginConfig = JSON.parse(await readFile(pluginConfigPath(dir), 'utf8')) as Record<string, unknown>
    expect(pluginConfig).toEqual({
      'memory.claude-react-web.dreamAfterMs': 3600000,
      'memory.claude-react-web.dreamSessionCount': 3,
    })
    const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect(config).toEqual({ historyCap: 42 })
  })

  it('keeps existing plugin configuration values over legacy config', async () => {
    const dir = await stateDirWithConfig({ nativeDreamAfterMs: 1000, nativeDreamSessionCount: 2 })
    const target = pluginConfigPath(dir)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, JSON.stringify({ 'memory.claude-react-web.dreamAfterMs': 9999 }))
    await migrateLegacyMemoryConfig(dir)
    const pluginConfig = JSON.parse(await readFile(target, 'utf8')) as Record<string, unknown>
    expect(pluginConfig).toEqual({
      'memory.claude-react-web.dreamAfterMs': 9999,
      'memory.claude-react-web.dreamSessionCount': 2,
    })
  })

  it('ignores invalid legacy values and is idempotent', async () => {
    const dir = await stateDirWithConfig({ nativeDreamAfterMs: -5, nativeDreamSessionCount: 0 })
    await migrateLegacyMemoryConfig(dir)
    await expect(readFile(pluginConfigPath(dir), 'utf8')).rejects.toThrow()
    const second = await stateDirWithConfig({ nativeDreamAfterMs: 0, nativeDreamSessionCount: 1 })
    await migrateLegacyMemoryConfig(second)
    await migrateLegacyMemoryConfig(second)
    const pluginConfig = JSON.parse(await readFile(pluginConfigPath(second), 'utf8')) as Record<string, unknown>
    expect(pluginConfig).toEqual({
      'memory.claude-react-web.dreamAfterMs': 0,
      'memory.claude-react-web.dreamSessionCount': 1,
    })
  })

  it('leaves an unreadable plugin config and the legacy keys untouched', async () => {
    const dir = await stateDirWithConfig({ nativeDreamAfterMs: 1234 })
    const target = pluginConfigPath(dir)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, '{not json')
    await migrateLegacyMemoryConfig(dir)
    expect(await readFile(target, 'utf8')).toBe('{not json')
    const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>
    expect(config.nativeDreamAfterMs).toBe(1234)
  })

  it('uses the configured config path override', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-config-migration-state-'))
    dirs.push(dir)
    const alt = join(dir, 'alt-config.json')
    await writeFile(alt, JSON.stringify({ nativeDreamAfterMs: 1234 }))
    setConfigPath(alt)
    await migrateLegacyMemoryConfig(dir)
    const pluginConfig = JSON.parse(await readFile(pluginConfigPath(dir), 'utf8')) as Record<string, unknown>
    expect(pluginConfig).toEqual({ 'memory.claude-react-web.dreamAfterMs': 1234 })
  })
})
