import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeMarketplaceSource } from './source.js'
import type { EnabledPluginEntry, MpStore } from './store.js'

let root: string

const QUERY = { sessionId: 's1', cwd: '/tmp', providerId: 'native' }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crw-claude-marketplace-source-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, JSON.stringify(value), 'utf8')
}

async function makePlugin(name: string, manifestName?: string): Promise<EnabledPluginEntry> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeJson(join(dir, '.claude-plugin', 'plugin.json'), manifestName ? { name: manifestName } : {})
  await writeJson(join(dir, 'hooks', 'hooks.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
    // Executable modules are data the native surface refuses; the error must
    // still reach the composed snapshot.
    modules: ['index.mjs'],
  })
  await writeJson(join(dir, '.mcp.json'), { mcpServers: { srv: { command: 'node' } } })
  return { key: `${name}@mp`, name, dir, cloneDir: join(root, 'mp-clone') }
}

function stub(entries: EnabledPluginEntry[]): MpStore {
  return {
    getEnabledPluginEntries: (keys?: string[]) =>
      keys === undefined ? entries : entries.filter((e) => keys.includes(e.key)),
  } as unknown as MpStore
}

describe('claude marketplace contribution sources', () => {
  it('derives one attributed source id per plugin entry', () => {
    const store = stub([])
    const a = createClaudeMarketplaceSource(store, { key: 'a@mp', name: 'a', dir: '/a', cloneDir: '/m' }, 'test-plugin')
    const b = createClaudeMarketplaceSource(store, { key: 'b@team/market', name: 'b', dir: '/b', cloneDir: '/m' }, 'test-plugin')
    expect(a.id).toBe('test-plugin:marketplace:a@mp')
    expect(b.id).toBe('test-plugin:marketplace:b@team/market')
    expect(a.selectionKey).toBe('a@mp')
    expect(b.selectionKey).toBe('b@team/market')
  })

  it('resolves namespace from the manifest, plus commands, hooks, MCP and contained errors', async () => {
    const entry = await makePlugin('demo', 'demo-manifest')
    await mkdir(join(entry.dir, 'commands'), { recursive: true })
    await writeFile(join(entry.dir, 'commands', 'about.md'), 'Tell me about $ARGUMENTS\n', 'utf8')
    await mkdir(join(entry.dir, 'skills', 'demo-skill'), { recursive: true })
    await writeFile(
      join(entry.dir, 'skills', 'demo-skill', 'SKILL.md'),
      '---\ndescription: A demo skill\n---\n\nBody\n',
      'utf8',
    )

    const src = createClaudeMarketplaceSource(stub([entry]), entry, 'test-plugin')
    const payload = await src.list(QUERY)

    expect(payload.namespace).toBe('demo-manifest')
    expect(payload.commands?.map((c) => c.name)).toEqual(['about'])
    expect(payload.skills?.map((s) => s.name)).toEqual(['demo-manifest:demo-skill'])
    expect(payload.mcpServers).toEqual({ srv: { command: 'node' } })
    expect(payload.hooks?.PreToolUse).toHaveLength(1)
    expect(payload.errors).toContainEqual({
      kind: 'modules',
      detail: expect.stringContaining('executable hook modules are not loaded'),
    })
  })

  it('drops out of the payload when the session selection excludes the entry', async () => {
    const entry = await makePlugin('demo', 'demo')
    const src = createClaudeMarketplaceSource(stub([entry]), entry, 'test-plugin')
    const payload = await src.list({ ...QUERY, selection: ['other@mp'] })
    expect(payload.namespace).toBe('demo')
    expect(payload.commands).toBeUndefined()
    expect(payload.skills).toBeUndefined()
  })

  it('reports a scan failure for an entry without a resolvable record', async () => {
    const entry = await makePlugin('gone', 'gone')
    await rm(entry.dir, { recursive: true, force: true })
    const src = createClaudeMarketplaceSource(stub([entry]), entry, 'test-plugin')
    const payload = await src.list(QUERY)
    expect(payload.namespace).toBe('gone')
    expect(payload.errors).toContainEqual({
      kind: 'scan',
      detail: expect.stringContaining('realpath'),
    })
  })

  it('describes the catalog entry with MCP names', async () => {
    const entry = await makePlugin('demo', 'demo')
    const src = createClaudeMarketplaceSource(stub([entry]), entry, 'test-plugin')
    const descriptor = await src.describe?.()
    expect(descriptor).toMatchObject({ name: 'demo', selectionKey: 'demo@mp', mcpServers: ['srv'] })
  })
})