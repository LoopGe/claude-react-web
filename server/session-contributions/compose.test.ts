import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeSessionContributions, type ContributionEntry } from './compose.js'
import type { ContributionKind, ContributionSource, SourcePayload } from '../../shared/session-contributions/types.js'
import type { SkillRecord } from '../../shared/skills.js'

const QUERY = { sessionId: 's1', cwd: '/tmp', providerId: 'native' }

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crw-session-contrib-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function source(
  id: string,
  payload: SourcePayload,
  opts: { priority?: number; kinds?: ContributionKind[] } = {},
): ContributionSource {
  return {
    id,
    trust: 'third-party',
    priority: opts.priority ?? 1000,
    kinds: opts.kinds ?? ['skill', 'command', 'agent', 'hook', 'mcpServer'],
    list: async () => payload,
  }
}

function entry(src: ContributionSource, order: number): ContributionEntry {
  return { source: src, order }
}

function skill(name: string, path: string): SkillRecord {
  return {
    scope: 'plugin',
    name,
    description: 'd',
    path,
    relativePath: 'SKILL.md',
    readOnly: true,
    valid: true,
    errors: [],
  }
}

describe('composeSessionContributions', () => {
  it('orders sources by priority then registration order and keeps provenance', async () => {
    const low = source('low', {
      namespace: 'low',
      commands: [{ name: 'about', description: '', argumentHint: '', body: 'LOW' }],
    }, { priority: 2000 })
    const high = source('high', {
      namespace: 'high',
      commands: [{ name: 'about', description: '', argumentHint: '', body: 'HIGH' }],
    }, { priority: 100 })
    const snapshot = await composeSessionContributions([entry(low, 0), entry(high, 1)], QUERY)
    expect(snapshot.commands.map((c) => `${c.namespace}:${c.name}`)).toEqual(['high:about', 'low:about'])
    expect(snapshot.commands[0]!.sourceId).toBe('high')
  })

  it('keeps the earlier source on a qualified command collision and reports the loser', async () => {
    const first = source('first', {
      namespace: 'demo',
      commands: [{ name: 'about', description: '', argumentHint: '', body: 'A' }],
    }, { priority: 1 })
    const second = source('second', {
      namespace: 'demo',
      commands: [{ name: 'about', description: '', argumentHint: '', body: 'B' }],
    }, { priority: 2 })
    const snapshot = await composeSessionContributions([entry(first, 0), entry(second, 1)], QUERY)
    expect(snapshot.commands).toHaveLength(1)
    expect(snapshot.commands[0]!.body).toBe('A')
    expect(snapshot.errors).toContainEqual({
      sourceId: 'second',
      kind: 'name-collision',
      detail: 'command "demo:about" is already provided by first; keeping the earlier source',
    })
  })

  it('drops a kind the source did not declare and reports it', async () => {
    const src = source('src', { namespace: 'demo', mcpServers: { srv: { command: 'node' } } }, { kinds: ['command'] })
    const snapshot = await composeSessionContributions([entry(src, 0)], QUERY)
    expect(Object.keys(snapshot.mcpServers)).toHaveLength(0)
    expect(snapshot.errors).toContainEqual({
      sourceId: 'src',
      kind: 'undeclared-kind',
      detail: 'source emitted mcpServer without declaring it',
    })
  })

  it('dedupes skills by realpath, first source wins', async () => {
    const file = join(root, 'SKILL.md')
    await writeFile(file, '# skill', 'utf8')
    const first = source('first', { namespace: 'a', skills: [skill('a:demo', file)] })
    const second = source('second', { namespace: 'b', skills: [skill('b:demo', file)] })
    const snapshot = await composeSessionContributions([entry(first, 0), entry(second, 1)], QUERY)
    expect(snapshot.skills.map((s) => s.name)).toEqual(['a:demo'])
  })

  it('concatenates hooks in source order and keeps the first MCP declaration', async () => {
    const a = source('a', {
      namespace: 'a',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'a' }] }] },
      mcpServers: { srv: { command: 'a' } },
    }, { priority: 1 })
    const b = source('b', {
      namespace: 'b',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'b' }] }] },
      mcpServers: { srv: { command: 'b' } },
    }, { priority: 2 })
    const snapshot = await composeSessionContributions([entry(b, 1), entry(a, 0)], QUERY)
    const commands = snapshot.hooks.PreToolUse?.map((m) => {
      const hook = m.hooks[0]
      return hook && hook.type === 'command' ? hook.command : ''
    })
    expect(commands).toEqual(['a', 'b'])
    expect(snapshot.mcpServers.srv).toEqual({ command: 'a' })
  })

  it('keeps a hostile MCP server name an own data property', async () => {
    const src = source('src', { namespace: 'x', mcpServers: { ['__proto__']: { command: 'x' } } })
    const snapshot = await composeSessionContributions([entry(src, 0)], QUERY)
    expect(Object.getPrototypeOf(snapshot.mcpServers)).toBeNull()
    expect(Object.hasOwn(snapshot.mcpServers, '__proto__')).toBe(true)
  })

  it('contains a throwing source instead of failing the pass', async () => {
    const ok = source('ok', { namespace: 'ok', commands: [{ name: 'c', description: '', argumentHint: '', body: 'x' }] })
    const broken: ContributionSource = {
      id: 'broken', trust: 'third-party', priority: 1, kinds: ['command'],
      list: async () => { throw new Error('boom') },
    }
    const snapshot = await composeSessionContributions([entry(broken, 0), entry(ok, 1)], QUERY)
    expect(snapshot.commands).toHaveLength(1)
    expect(snapshot.errors).toContainEqual({ sourceId: 'broken', kind: 'source', detail: 'boom' })
  })

  it('filters unselected sources before calling list()', async () => {
    let calls = 0
    const selectable: ContributionSource = {
      id: 'selectable',
      trust: 'third-party',
      priority: 1,
      kinds: ['command'],
      selectionKey: 'tok',
      list: async () => {
        calls++
        return { namespace: 'sel', commands: [{ name: 'c', description: '', argumentHint: '', body: 'x' }] }
      },
    }
    const skipped = await composeSessionContributions([entry(selectable, 0)], {
      ...QUERY,
      selection: ['other'],
    })
    expect(skipped.commands).toHaveLength(0)
    expect(calls).toBe(0)
    const included = await composeSessionContributions([entry(selectable, 0)], {
      ...QUERY,
      selection: ['tok'],
    })
    expect(included.commands).toHaveLength(1)
    expect(calls).toBe(1)
    const unpinned = await composeSessionContributions([entry(selectable, 0)], QUERY)
    expect(unpinned.commands).toHaveLength(1)
    expect(calls).toBe(2)
  })

  it('fetches sources in parallel while merging in priority order', async () => {
    let releaseFirst!: () => void
    const firstStarted = new Promise<void>((resolve) => { releaseFirst = resolve })
    const first: ContributionSource = {
      id: 'first',
      trust: 'third-party',
      priority: 1,
      kinds: ['command'],
      // Waits for the SECOND source to run. A sequential pass deadlocks here.
      list: async () => {
        await firstStarted
        return { namespace: 'a', commands: [{ name: 'c', description: '', argumentHint: '', body: 'a' }] }
      },
    }
    const second: ContributionSource = {
      id: 'second',
      trust: 'third-party',
      priority: 2,
      kinds: ['command'],
      list: async () => {
        releaseFirst()
        return { namespace: 'b', commands: [{ name: 'c', description: '', argumentHint: '', body: 'b' }] }
      },
    }
    const snapshot = await composeSessionContributions([entry(first, 0), entry(second, 1)], QUERY)
    expect(snapshot.commands.map((c) => c.namespace)).toEqual(['a', 'b'])
  }, 1000)
})
