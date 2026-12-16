import { describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createHostMemoryPort, MemorySourceRegistry } from './registry.js'
import type { NativeMemoryPort } from '../providers/native/ports.js'
import { agentInstructionScopeKey } from '../providers/native/vocabulary/source.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, type WorkspaceInstructionConfig } from '../../shared/workspace-instructions.js'
import { resolveUserInstructionRoots } from '../instructions/user-roots.js'

const abs = (name: string) => resolve(join(tmpdir(), 'memory-sources-fixture', name))

function builtin(files: Array<{ path: string; scope: 'user' | 'project' | 'local'; content: string }>, isGitRepo = false): NativeMemoryPort {
  return { read: async () => ({ files, isGitRepo }) }
}

describe('createHostMemoryPort', () => {
  it('merges built-in then sources, dedupes by path, moves user scope first', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.claude-md',
      pluginId: 'p',
      handler: {
        read: () => ({
          files: [
            { path: abs('user.md'), scope: 'user', content: 'U' },
            { path: abs('AGENTS.md'), scope: 'project', content: 'DUP' },
            { path: abs('CLAUDE.md'), scope: 'project', content: 'C' },
          ],
          isGitRepo: true,
        }),
      },
    })
    const port = createHostMemoryPort({
      builtin: builtin([{ path: abs('AGENTS.md'), scope: 'project', content: 'A' }]),
      registry,
    })

    const result = await port.read(abs(''))

    expect(result.files.map((f) => f.content)).toEqual(['U', 'A', 'C'])
    expect(result.isGitRepo).toBe(true)
  })

  it('a throwing, slow or malformed source yields no files and never blocks', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({ id: 'p.throws', pluginId: 'p', handler: { read: () => { throw new Error('boom') } } })
    registry.register({ id: 'p.slow', pluginId: 'p', handler: { read: () => new Promise(() => {}) } })
    registry.register({
      id: 'p.bad',
      pluginId: 'p',
      handler: {
        read: () => ({
          files: [
            { path: 'relative.md', scope: 'project', content: 'R' },
            { path: abs('x.md'), scope: 'nope', content: 'X' },
            { path: abs('n.md'), scope: 'project', content: 42 },
            { path: abs('ok.md'), scope: 'local', content: 'OK' },
          ],
        }) as never,
      },
    })
    const port = createHostMemoryPort({ builtin: builtin([]), registry, timeoutMs: 50 })

    const result = await port.read(abs(''))

    expect(result.files.map((f) => f.content)).toEqual(['OK'])
    expect(result.isGitRepo).toBe(false)
  })

  it('aborts the slow source signal on timeout', async () => {
    const registry = new MemorySourceRegistry()
    let aborted = false
    registry.register({
      id: 'p.slow',
      pluginId: 'p',
      handler: {
        read: (_params, { signal }) => new Promise((resolve) => {
          signal.addEventListener('abort', () => { aborted = true; resolve({ files: [] }) })
        }),
      },
    })
    await createHostMemoryPort({ builtin: builtin([]), registry, timeoutMs: 20 }).read(abs(''))
    expect(aborted).toBe(true)
  })

  it('a denied permission skips the source', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.denied',
      pluginId: 'p',
      handler: { read: () => ({ files: [{ path: abs('d.md'), scope: 'project', content: 'D' }] }) },
      assertAllowed: () => { throw new Error('denied') },
    })
    const result = await createHostMemoryPort({ builtin: builtin([]), registry }).read(abs(''))
    expect(result.files).toEqual([])
  })

  it('unregister removes the source; a duplicate id is rejected', async () => {
    const registry = new MemorySourceRegistry()
    const entry = { id: 'p.a', pluginId: 'p', handler: { read: () => ({ files: [] }) } }
    const off = registry.register(entry)
    expect(() => registry.register(entry)).toThrow(/already registered/)
    off()
    expect(registry.list()).toEqual([])
  })

  it('readInstructions forwards activeDirs to the built-in readDirs and plugin sources', async () => {
    const registry = new MemorySourceRegistry()
    const seen: Array<readonly string[] | undefined> = []
    registry.register({
      id: 'p.claude-md',
      pluginId: 'p',
      handler: {
        read: (params) => {
          seen.push(params.dirs)
          return { files: [] }
        },
      },
    })
    const builtinPort: NativeMemoryPort = {
      read: async () => ({ files: [{ path: abs('AGENTS.md'), scope: 'project', content: 'ROOT' }], isGitRepo: false }),
      readDirs: async (dirs) => ({
        files: dirs.includes(abs('pkg'))
          ? [{ path: abs('pkg/AGENTS.md'), scope: 'project', content: 'NESTED' }]
          : [],
        unavailable: dirs.includes(abs('pkg'))
          ? [{ path: abs('pkg/AGENTS.local.md'), scope: 'local' }]
          : [],
      }),
    }
    const port = createHostMemoryPort({ builtin: builtinPort, registry })

    const result = await port.readInstructions!(abs(''), { activeDirs: [abs('pkg')] })

    expect(seen).toEqual([[abs('pkg')]])
    expect(result.files.map((f) => f.displayPath)).toEqual(['AGENTS.md', 'pkg/AGENTS.md'])
    expect(result.unavailableScopes).toEqual([agentInstructionScopeKey('pkg', 'AGENTS.local.md')])
  })

  it('sanitizes source unavailable candidates and maps them to scopes', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.claude-md',
      pluginId: 'p',
      handler: {
        read: () => ({
          files: [],
          unavailable: [
            { path: abs('CLAUDE.md'), scope: 'project' },
            { path: 'relative.md', scope: 'project' },
            { path: abs('x.md'), scope: 'nope' },
          ],
        }) as never,
      },
    })
    const port = createHostMemoryPort({ builtin: builtin([]), registry })

    const result = await port.readInstructions!(abs(''))

    expect(result.files).toEqual([])
    expect(result.unavailableScopes).toEqual([agentInstructionScopeKey('.', 'CLAUDE.md')])
    expect(result.unavailableSources).toBeUndefined()
  })

  it('reports unavailableSources when a source that previously succeeded fails', async () => {
    const registry = new MemorySourceRegistry()
    let fail = false
    registry.register({
      id: 'p.claude-md',
      pluginId: 'p',
      handler: {
        read: () => {
          if (fail) throw new Error('boom')
          return { files: [{ path: abs('CLAUDE.md'), scope: 'project', content: 'C' }] }
        },
      },
    })
    const port = createHostMemoryPort({
      builtin: builtin([{ path: abs('AGENTS.md'), scope: 'project', content: 'A' }]),
      registry,
    })

    const first = await port.readInstructions!(abs(''))
    expect(first.files.map((f) => f.displayPath)).toEqual(['AGENTS.md', 'CLAUDE.md'])
    expect(first.unavailableSources).toBeUndefined()

    fail = true
    const second = await port.readInstructions!(abs(''))
    expect(second.files.map((f) => f.displayPath)).toEqual(['AGENTS.md'])
    expect(second.unavailableSources).toEqual(['p.claude-md'])
  })

  it('ignores a malformed unavailable list without failing the source', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.partial',
      pluginId: 'p',
      handler: {
        read: () => ({ files: [{ path: abs('CLAUDE.md'), scope: 'project', content: 'C' }], unavailable: {} as never }),
      },
    })
    const port = createHostMemoryPort({ builtin: builtin([]), registry })

    const result = await port.readInstructions!(abs(''))

    expect(result.files.map((f) => f.displayPath)).toEqual(['CLAUDE.md'])
    expect(result.unavailableSources).toBeUndefined()
  })

  it('reports unavailableSources for denied and timed-out sources', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.denied',
      pluginId: 'p',
      handler: { read: () => ({ files: [] }) },
      assertAllowed: () => { throw new Error('denied') },
    })
    let aborted = false
    registry.register({
      id: 'p.slow',
      pluginId: 'p',
      handler: {
        read: (_params, { signal }) => new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve({ files: [] })
          })
        }),
      },
    })
    const port = createHostMemoryPort({ builtin: builtin([]), registry, timeoutMs: 20 })

    const result = await port.readInstructions!(abs(''))

    expect(result.unavailableSources).toEqual(['p.denied', 'p.slow'])
    expect(aborted).toBe(true)
  })

  it('treats a malformed top-level source result as a failed source', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.bad',
      pluginId: 'p',
      handler: { read: () => null as never },
    })
    const port = createHostMemoryPort({ builtin: builtin([]), registry })

    const result = await port.readInstructions!(abs(''))

    expect(result.files).toEqual([])
    expect(result.unavailableSources).toEqual(['p.bad'])
  })

  it('forwards the live candidate list and source cap, filtering removed conventional names', async () => {
    const registry = new MemorySourceRegistry()
    const seen: Array<{ candidates?: readonly string[]; maxSourceBytes?: number; dirs?: readonly string[] }> = []
    registry.register({
      id: 'p.mixed',
      pluginId: 'p',
      handler: {
        read: (params) => {
          seen.push(params)
          return {
            files: [
              { path: abs('AGENTS.md'), scope: 'project', content: 'A' },
              { path: abs('CLAUDE.md'), scope: 'project', content: 'C' },
              { path: abs('rules.md'), scope: 'project', content: 'R' },
            ],
          }
        },
      },
    })
    let current: WorkspaceInstructionConfig = {
      ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
      instructionFileCandidates: ['CLAUDE.md'],
      localInstructionFileCandidates: ['CLAUDE.local.md'],
      maxSourceBytes: 4096,
    }
    const port = createHostMemoryPort({ builtin: builtin([]), registry, config: () => current })

    const first = await port.readInstructions!(abs(''), { activeDirs: [abs('pkg')] })
    expect(seen[0]).toEqual({
      cwd: abs(''),
      candidates: ['CLAUDE.md', 'CLAUDE.local.md'],
      maxSourceBytes: 4096,
      dirs: [abs('pkg')],
    })
    // AGENTS.md is a removed conventional candidate; the plugin's custom name
    // stays and sorts after the configured one.
    expect(first.files.map((f) => f.displayPath)).toEqual(['CLAUDE.md', 'rules.md'])

    current = { ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG }
    await port.readInstructions!(abs(''), { activeDirs: [] })
    expect(seen[1]).toMatchObject({
      candidates: [
        'AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md',
      ],
      maxSourceBytes: 1_048_576,
    })
  })

  it('treats an over-cap plugin file as unavailable instead of dropping it', async () => {
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.over',
      pluginId: 'p',
      handler: {
        read: () => ({ files: [{ path: abs('CLAUDE.md'), scope: 'project', content: '12345' }] }),
      },
    })
    const port = createHostMemoryPort({
      builtin: builtin([]),
      registry,
      config: () => ({ ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxSourceBytes: 4 }),
    })

    const result = await port.readInstructions!(abs(''))

    expect(result.files).toEqual([])
    expect(result.unavailableScopes).toEqual([agentInstructionScopeKey('.', 'CLAUDE.md')])
    expect(result.unavailableSources).toBeUndefined()
  })

  it('forwards user roots to the composer and keeps built-in user files ahead of plugin user files', async () => {
    const home = abs('home')
    const stateDir = abs('state')
    const userRoots = resolveUserInstructionRoots({ stateDir, home })
    const registry = new MemorySourceRegistry()
    registry.register({
      id: 'p.claude-md',
      pluginId: 'p',
      handler: {
        read: () => ({
          files: [{ path: join(home, '.claude', 'CLAUDE.md'), scope: 'user', content: 'CLAUDE' }],
        }),
      },
    })
    const builtinPort = builtin([
      { path: join(stateDir, 'AGENTS.md'), scope: 'user', content: 'STATE' },
      { path: join(home, '.agents', 'AGENTS.md'), scope: 'user', content: 'SHARED' },
      { path: abs('AGENTS.md'), scope: 'project', content: 'ROOT' },
    ], true)
    const port = createHostMemoryPort({ builtin: builtinPort, registry, userRoots })

    const result = await port.readInstructions!(abs(''))

    expect(result.files.map((f) => `${f.dirKey}:${f.content}`)).toEqual([
      'user-global:STATE',
      'agents-global:SHARED',
      'user-global:CLAUDE',
      '.:ROOT',
    ])
  })
})
