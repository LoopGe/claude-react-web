import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { NativeInstructionController } from './instructions.js'
import type {
  NativeInstructionFile,
  NativeInstructionReadOptions,
  NativeInstructionReadResult,
  NativeMemoryPort,
  NativeMemoryReadResult,
} from './ports.js'
import type { RequestMessage, UserMessage } from './vocabulary/message.js'
import { agentInstructionScopeKey, type AgentInstructionsMessageSource } from './vocabulary/source.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, type WorkspaceInstructionConfig } from '../../../shared/workspace-instructions.js'

function instructionDigest(content: string): string {
  return createHash('sha1').update(content, 'utf8').digest('hex')
}

function trimmedInstructionDigest(content: string): string {
  return instructionDigest(content.trim())
}

const roots: string[] = []

function tmpRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'native-instructions-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function instFile(
  root: string,
  dirKey: string,
  candidate: string,
  content: string,
  scope: NativeInstructionFile['scope'] = 'project',
): NativeInstructionFile {
  const relDir = dirKey === '.' ? '' : dirKey
  const relative = candidate === '.claude/CLAUDE.md'
    ? join('.claude', 'CLAUDE.md')
    : candidate
  const path = scope === 'user'
    ? join(root, 'user', candidate)
    : join(root, relDir, relative)
  return {
    path,
    displayPath: scope === 'user' || dirKey === '.' ? candidate : `${dirKey}/${candidate}`,
    scope,
    dirKey,
    candidate,
    content,
    digest: instructionDigest(content),
    trimmedDigest: trimmedInstructionDigest(content),
    dir: candidate === '.claude/CLAUDE.md' ? dirname(dirname(path)) : dirname(path),
  }
}

function instUserFile(
  displayPath: string,
  content: string,
  dirKey = 'user-global',
): NativeInstructionFile {
  const path = join('/home/user', displayPath.replace(/^~\/?/, ''))
  return {
    path,
    displayPath,
    scope: 'user',
    dirKey,
    candidate: 'AGENTS.md',
    content,
    digest: instructionDigest(content),
    trimmedDigest: trimmedInstructionDigest(content),
    dir: dirname(path),
  }
}

function readResult(
  root: string,
  files: NativeInstructionFile[],
  identity = `id:${root}`,
  extra: Partial<NativeInstructionReadResult> = {},
): NativeInstructionReadResult {
  return { files, isGitRepo: true, identity, ...extra }
}

function withSource(file: NativeInstructionFile, source: string): NativeInstructionFile {
  return { ...file, source }
}

function fakePort(initial: NativeInstructionReadResult) {
  let current = initial
  const calls: Array<{ cwd: string; options?: NativeInstructionReadOptions }> = []
  const port: NativeMemoryPort = {
    read: async () => ({ files: [], isGitRepo: false }),
    readInstructions: async (cwd, options) => {
      calls.push({ cwd, options })
      return current
    },
  }
  return {
    port,
    calls,
    set(next: NativeInstructionReadResult) { current = next },
  }
}

function instructionSource(message: UserMessage): AgentInstructionsMessageSource {
  const source = message.source
  if (source.kind !== 'agent-instructions') throw new Error('expected an agent-instructions message')
  return source
}

describe('NativeInstructionController', () => {
  it('injects a baseline once, then reconciles to nothing while unchanged', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'ROOT-RULES')
    const port = fakePort(readResult(root, [file]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []

    const first = await controller.reconcile(history)
    expect(first).not.toBeNull()
    const source = instructionSource(first!.message)
    expect(source.baseline).toBe(true)
    expect(source.baselineIdentity).toBe(`id:${root}`)
    expect(source.form).toBe('instructions')
    expect(source.changes).toEqual([
      expect.objectContaining({ action: 'set', path: 'AGENTS.md', digest: file.digest }),
    ])
    expect(first!.message.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Instructions from: AGENTS.md'),
    })
    history.push(first!.message)

    expect(await controller.reconcile(history)).toBeNull()
  })

  it('emits a replacement batch when a file changes and a removal when it disappears', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'V1')
    const port = fakePort(readResult(root, [file]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, [instFile(root, '.', 'AGENTS.md', 'V2')]))
    const updated = await controller.reconcile(history)
    expect(updated).not.toBeNull()
    expect(instructionSource(updated!.message).changes).toEqual([
      expect.objectContaining({ action: 'replace', path: 'AGENTS.md' }),
    ])
    expect(updated!.message.content[0]).toMatchObject({
      text: expect.stringContaining('Updated instructions from: AGENTS.md'),
    })
    history.push(updated!.message)
    expect(await controller.reconcile(history)).toBeNull()

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, []))
    const removed = await controller.reconcile(history)
    expect(removed).not.toBeNull()
    expect(instructionSource(removed!.message).changes).toEqual([
      expect.objectContaining({ action: 'remove', path: 'AGENTS.md' }),
    ])
    expect(removed!.message.content[0]).toMatchObject({
      text: expect.stringContaining('Instructions removed: AGENTS.md'),
    })
  })

  it('discovers a nested instruction file after a touch and probes its directory', async () => {
    const root = tmpRoot()
    const nestedDir = join(root, 'packages/app')
    mkdirSync(nestedDir, { recursive: true })
    const rootFile = instFile(root, '.', 'AGENTS.md', 'ROOT')
    const nestedFile = instFile(root, 'packages/app', 'AGENTS.md', 'NESTED')
    const port = fakePort(readResult(root, [rootFile]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    // Relative tool paths resolve against the session cwd, not process.cwd().
    controller.noteTouched('packages/app/src/file.ts')
    port.set(readResult(root, [rootFile, nestedFile]))
    const added = await controller.reconcile(history)
    expect(added).not.toBeNull()
    expect(instructionSource(added!.message).changes).toEqual([
      expect.objectContaining({ action: 'set', path: 'packages/app/AGENTS.md' }),
    ])
    expect(added!.message.content[0]).toMatchObject({
      text: expect.stringContaining('Additional instructions from: packages/app/AGENTS.md'),
    })
    const lastCall = port.calls[port.calls.length - 1]!
    // Every descendant directory between cwd and the touched file's directory is
    // probed (intermediate dirs and the file's directory; cwd itself and
    // outside/user dirs are never nested probes).
    expect(lastCall.options?.activeDirs).toEqual([
      join(root, 'packages'), nestedDir, join(nestedDir, 'src'),
    ].sort())
  })

  it('emits a complete replacement baseline when the discovery identity changes', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'OLD')
    const port = fakePort(readResult(root, [file], 'id:old'))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    port.set(readResult(root, [instFile(root, '.', 'AGENTS.md', 'NEW')], 'id:new'))
    await controller.prepare(history)
    const replaced = await controller.reconcile(history)
    expect(replaced).not.toBeNull()
    const source = instructionSource(replaced!.message)
    expect(source.baseline).toBe(true)
    expect(source.baselineIdentity).toBe('id:new')
    expect(replaced!.message.content[0]).toMatchObject({
      text: expect.stringContaining('This complete workspace instruction baseline replaces all earlier workspace instruction baselines.'),
    })
  })

  it('suppresses an over-budget change until its content changes', async () => {
    const root = tmpRoot()
    const small = instFile(root, 'a', 'AGENTS.md', 'SMALL')
    const port = fakePort(readResult(root, [small]))
    const controller = new NativeInstructionController({
      port: port.port,
      cwd: () => root,
      getConfig: () => ({ ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxBytes: 500 }),
    })
    const history: RequestMessage[] = []
    // Seed a baseline with just the small file.
    history.push((await controller.reconcile(history))!.message)

    // Both change in one batch: the specific small file fits, the broad big
    // file is omitted by the budget and suppressed for the next reconcile.
    port.set(readResult(root, [
      instFile(root, '.', 'AGENTS.md', 'X'.repeat(600)),
      instFile(root, 'a', 'AGENTS.md', 'SMALL-V2'),
    ]))
    const batch = await controller.reconcile(history)
    expect(batch).not.toBeNull()
    expect(instructionSource(batch!.message).changes.map((c) => c.path)).toEqual(['a/AGENTS.md'])
    expect(batch!.message.content[0]).toMatchObject({
      text: expect.stringContaining('omitted: AGENTS.md'),
    })
    history.push(batch!.message)

    // Same digest: suppressed, no repeated message.
    expect(await controller.reconcile(history)).toBeNull()
  })

  it('re-emits the baseline after history is compacted (baseline gone from history)', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'ROOT')
    const port = fakePort(readResult(root, [file]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    const compacted: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'summary' }] }]
    const again = await controller.reconcile(compacted)
    expect(again).not.toBeNull()
    expect(instructionSource(again!.message).baseline).toBe(true)
    expect(instructionSource(again!.message).changes).toHaveLength(1)
  })

  it('falls back to a legacy read-only port with trimmed dedupe and user files first', async () => {
    const root = tmpRoot()
    const legacy: NativeMemoryReadResult = {
      files: [
        { path: join(root, 'AGENTS.md'), scope: 'project', content: 'SAME' },
        { path: join(root, 'CLAUDE.md'), scope: 'project', content: 'SAME\n' },
        { path: join(root, 'CLAUDE.local.md'), scope: 'local', content: 'LOCAL' },
        { path: join(root, 'user/CLAUDE.md'), scope: 'user', content: 'USER' },
      ],
      isGitRepo: true,
    }
    const port: NativeMemoryPort = { read: async () => legacy }
    const controller = new NativeInstructionController({ port, cwd: () => root })

    const result = await controller.reconcile([])
    expect(result).not.toBeNull()
    const source = instructionSource(result!.message)
    expect(source.changes.map((c) => c.path)).toEqual([
      join(root, 'user/CLAUDE.md'),
      join(root, 'AGENTS.md'),
      join(root, 'CLAUDE.local.md'),
    ])
    expect(controller.isGitRepo()).toBe(true)
  })

  it('never forwards user-global or outside-cwd directories as active nested scopes', async () => {
    const root = tmpRoot()
    const home = tmpRoot()
    const userFile: NativeInstructionFile = {
      path: join(home, 'AGENTS.md'), displayPath: '~/AGENTS.md', scope: 'user',
      dirKey: 'user-global', candidate: 'AGENTS.md', content: 'USER',
      digest: instructionDigest('USER'), trimmedDigest: trimmedInstructionDigest('USER'), dir: home,
    }
    const rootFile = instFile(root, '.', 'AGENTS.md', 'ROOT')
    const port = fakePort(readResult(root, [userFile, rootFile]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)
    port.calls.length = 0
    await controller.prepare(history)
    expect(port.calls[0]?.options?.activeDirs ?? []).toEqual([])
  })

  it('keeps a legacy port identity stable when its file set changes', async () => {
    const root = tmpRoot()
    let current: NativeMemoryReadResult = {
      files: [{ path: join(root, 'AGENTS.md'), scope: 'project', content: 'ROOT' }],
      isGitRepo: true,
    }
    const port: NativeMemoryPort = { read: async () => current }
    const controller = new NativeInstructionController({ port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    current = {
      files: [
        { path: join(root, 'AGENTS.md'), scope: 'project', content: 'ROOT' },
        { path: join(root, 'sub/AGENTS.md'), scope: 'project', content: 'SUB' },
      ],
      isGitRepo: true,
    }
    controller.noteTouched(join(root, 'AGENTS.md'))
    const batch = await controller.reconcile(history)
    expect(batch).not.toBeNull()
    const source = instructionSource(batch!.message)
    expect(source.baseline).toBeUndefined()
    expect(source.changes).toEqual([
      expect.objectContaining({ action: 'set', path: join(root, 'sub/AGENTS.md') }),
    ])
  })

  it('keeps last visible instructions when a candidate is unavailable instead of removing', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'V1')
    const port = fakePort(readResult(root, [file]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, [], `id:${root}`, {
      unavailableScopes: [agentInstructionScopeKey('.', 'AGENTS.md')],
    }))
    const blockedPass = await controller.reconcileWithStatus(history)
    expect(blockedPass.result).toBeNull()
    expect(blockedPass.blocked).toBe(true)

    // Recovery: the candidate is truly absent now → removal is emitted.
    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, []))
    const recoveredPass = await controller.reconcileWithStatus(history)
    expect(recoveredPass.blocked).toBe(false)
    expect(recoveredPass.result).not.toBeNull()
    expect(instructionSource(recoveredPass.result!.message).changes).toEqual([
      expect.objectContaining({ action: 'remove', path: 'AGENTS.md' }),
    ])
  })

  it('holds a blocked directory group while healthy directories still update', async () => {
    const root = tmpRoot()
    const port = fakePort(readResult(root, [
      instFile(root, '.', 'AGENTS.md', 'ROOT-V1'),
      instFile(root, 'pkg', 'AGENTS.md', 'NESTED-V1'),
    ]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, [
      instFile(root, '.', 'AGENTS.md', 'ROOT-V2'),
      instFile(root, 'pkg', 'AGENTS.md', 'NESTED-V2'),
    ], `id:${root}`, {
      // An unreadable sibling candidate blocks the whole pkg group.
      unavailableScopes: [agentInstructionScopeKey('pkg', 'CLAUDE.md')],
    }))
    const batch = await controller.reconcileWithStatus(history)
    expect(batch.blocked).toBe(true)
    expect(batch.result).not.toBeNull()
    expect(instructionSource(batch.result!.message).changes).toEqual([
      expect.objectContaining({ action: 'replace', path: 'AGENTS.md' }),
    ])
    expect(batch.result!.message.content[0]).toMatchObject({ text: expect.not.stringContaining('NESTED-V2') })
    expect(batch.result!.message.content[0]).toMatchObject({ text: expect.not.stringContaining('Instructions removed') })
    history.push(batch.result!.message)

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, [
      instFile(root, '.', 'AGENTS.md', 'ROOT-V2'),
      instFile(root, 'pkg', 'AGENTS.md', 'NESTED-V2'),
    ]))
    const recovered = await controller.reconcileWithStatus(history)
    expect(recovered.blocked).toBe(false)
    expect(recovered.result).not.toBeNull()
    expect(instructionSource(recovered.result!.message).changes).toEqual([
      expect.objectContaining({ action: 'replace', path: 'pkg/AGENTS.md' }),
    ])
  })

  it('blocks directory groups owned by a failed source until it recovers', async () => {
    const root = tmpRoot()
    const pluginFile = withSource(instFile(root, '.', 'CLAUDE.md', 'PLUGIN-RULES'), 'p.claude')
    const port = fakePort(readResult(root, [pluginFile]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    const baseline = await controller.reconcile(history)
    expect(instructionSource(baseline!.message).changes).toEqual([
      expect.objectContaining({ action: 'set', path: 'CLAUDE.md', source: 'p.claude' }),
    ])
    history.push(baseline!.message)

    controller.noteTouched(join(root, 'CLAUDE.md'))
    port.set(readResult(root, [], `id:${root}`, { unavailableSources: ['p.claude'] }))
    const failedPass = await controller.reconcileWithStatus(history)
    expect(failedPass.result).toBeNull()
    expect(failedPass.blocked).toBe(true)

    controller.noteTouched(join(root, 'CLAUDE.md'))
    port.set(readResult(root, []))
    const removed = await controller.reconcile(history)
    expect(removed).not.toBeNull()
    expect(instructionSource(removed!.message).changes).toEqual([
      expect.objectContaining({ action: 'remove', path: 'CLAUDE.md' }),
    ])
  })

  it('defers a replacement baseline while a directory group is blocked, then replaces when healthy', async () => {
    const root = tmpRoot()
    const port = fakePort(readResult(root, [
      instFile(root, '.', 'AGENTS.md', 'ROOT-V1'),
      instFile(root, 'pkg', 'AGENTS.md', 'NESTED-V1'),
    ], 'id:old'))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    port.set(readResult(root, [instFile(root, '.', 'AGENTS.md', 'ROOT-V2')], 'id:new', {
      unavailableScopes: [agentInstructionScopeKey('pkg', 'AGENTS.md')],
    }))
    await controller.prepare(history)
    const deferred = await controller.reconcileWithStatus(history)
    expect(deferred.result).toBeNull()
    expect(deferred.blocked).toBe(true)

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, [instFile(root, '.', 'AGENTS.md', 'ROOT-V2')], 'id:new'))
    await controller.prepare(history)
    const replaced = await controller.reconcile(history)
    expect(replaced).not.toBeNull()
    const changes = instructionSource(replaced!.message).changes
    expect(changes.some((c) => c.action === 'set' && c.path === 'AGENTS.md')).toBe(true)
    expect(changes.some((c) => c.action === 'remove' && c.path === 'pkg/AGENTS.md')).toBe(true)
    expect(replaced!.message.content[0]).toMatchObject({
      text: expect.stringContaining('This complete workspace instruction baseline replaces'),
    })
  })

  it('emits readable files in a fresh baseline while a sibling is unavailable', async () => {
    const root = tmpRoot()
    const rootFile = instFile(root, '.', 'AGENTS.md', 'ROOT')
    const port = fakePort(readResult(root, [rootFile], `id:${root}`, {
      unavailableScopes: [agentInstructionScopeKey('.', 'CLAUDE.md')],
    }))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    const firstPass = await controller.reconcileWithStatus(history)
    expect(firstPass.blocked).toBe(true)
    expect(firstPass.result).not.toBeNull()
    expect(instructionSource(firstPass.result!.message).changes).toEqual([
      expect.objectContaining({ action: 'set', path: 'AGENTS.md' }),
    ])
    history.push(firstPass.result!.message)

    controller.noteTouched(join(root, 'AGENTS.md'))
    port.set(readResult(root, [rootFile, instFile(root, '.', 'CLAUDE.md', 'CLAUDE-RULES')]))
    const added = await controller.reconcile(history)
    expect(added).not.toBeNull()
    expect(instructionSource(added!.message).changes).toEqual([
      expect.objectContaining({ action: 'set', path: 'CLAUDE.md' }),
    ])
  })

  it('reports blocked when a source fails even with no visible scope (post-compact)', async () => {
    const root = tmpRoot()
    const port = fakePort(readResult(root, [], `id:${root}`, { unavailableSources: ['p.claude'] }))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const status = await controller.reconcileWithStatus([])
    expect(status.result).toBeNull()
    expect(status.blocked).toBe(true)
  })

  it('maps legacy unavailable candidates to blocked scopes without removing', async () => {
    const root = tmpRoot()
    const path = join(root, 'AGENTS.md')
    let current: NativeMemoryReadResult = {
      files: [{ path, scope: 'project', content: 'ROOT' }],
      isGitRepo: true,
    }
    const port: NativeMemoryPort = { read: async () => current }
    const controller = new NativeInstructionController({ port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    current = { files: [], isGitRepo: true, unavailable: [{ path, scope: 'project' }] }
    controller.noteTouched(path)
    const blocked = await controller.reconcileWithStatus(history)
    expect(blocked.result).toBeNull()
    expect(blocked.blocked).toBe(true)

    current = { files: [], isGitRepo: true }
    controller.noteTouched(path)
    const removed = await controller.reconcile(history)
    expect(removed).not.toBeNull()
    expect(instructionSource(removed!.message).changes).toEqual([
      expect.objectContaining({ action: 'remove', path }),
    ])
  })

  it('disables loading when maxBytes is 0 and resumes when re-enabled', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'ROOT')
    const port = fakePort(readResult(root, [file]))
    let config: WorkspaceInstructionConfig = { ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxBytes: 0 }
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root, getConfig: () => config })
    const history: RequestMessage[] = []

    await controller.prepare(history)
    expect(await controller.reconcile(history)).toBeNull()
    expect(port.calls).toHaveLength(0)

    config = DEFAULT_WORKSPACE_INSTRUCTION_CONFIG
    const baseline = await controller.reconcile(history)
    expect(baseline).not.toBeNull()
    history.push(baseline!.message)

    // Disabling mid-session stops injection; the visible baseline stays in history.
    config = { ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxBytes: 0 }
    const before = port.calls.length
    expect(await controller.reconcile(history)).toBeNull()
    expect(port.calls).toHaveLength(before)
  })

  it('re-reads and emits a replacement baseline when the live config changes', async () => {
    const root = tmpRoot()
    let config: WorkspaceInstructionConfig = DEFAULT_WORKSPACE_INSTRUCTION_CONFIG
    let reads = 0
    const port: NativeMemoryPort = {
      read: async () => ({ files: [], isGitRepo: false }),
      readInstructions: async () => {
        reads += 1
        return readResult(root, [instFile(root, '.', 'AGENTS.md', 'ROOT')], JSON.stringify(config))
      },
    }
    const controller = new NativeInstructionController({ port, cwd: () => root, getConfig: () => config })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)
    expect(reads).toBe(1)
    // Same config: the cached read is reused (no extra port call, no message).
    expect(await controller.reconcile(history)).toBeNull()
    expect(reads).toBe(1)

    config = { ...DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, maxSourceBytes: 2048 }
    const replaced = await controller.reconcile(history)
    expect(reads).toBe(2)
    expect(replaced).not.toBeNull()
    const source = instructionSource(replaced!.message)
    expect(source.baseline).toBe(true)
    expect(replaced!.message.content[0]).toMatchObject({
      text: expect.stringContaining('This complete workspace instruction baseline replaces all earlier workspace instruction baselines.'),
    })
  })

  it('keeps the two user-global roots as distinct scopes in one baseline', async () => {
    const root = tmpRoot()
    const stateFile = instUserFile('~/.claude-react-web/AGENTS.md', 'STATE-GLOBAL')
    const agentsFile = instUserFile('~/.agents/AGENTS.md', 'SHARED-GLOBAL', 'agents-global')
    const port = fakePort(readResult(root, [stateFile, agentsFile]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })

    const baseline = await controller.reconcile([])

    expect(baseline).not.toBeNull()
    const source = instructionSource(baseline!.message)
    expect(source.changes.map((change) => change.scope)).toEqual([
      agentInstructionScopeKey('user-global', 'AGENTS.md'),
      agentInstructionScopeKey('agents-global', 'AGENTS.md'),
    ])
    expect(baseline!.message.content[0]).toMatchObject({
      text: expect.stringContaining('Instructions from: ~/.claude-react-web/AGENTS.md'),
    })
    expect(baseline!.message.content[0]).toMatchObject({
      text: expect.stringContaining('Instructions from: ~/.agents/AGENTS.md'),
    })
  })

  it('escapes a project directory that collides with a reserved user dir key', async () => {
    const root = tmpRoot()
    const userAgents = instUserFile('~/.agents/AGENTS.md', 'SHARED', 'agents-global')
    const projectFile = instFile(root, 'agents-global', 'AGENTS.md', 'PROJECT-AGENTS')
    const port = fakePort(readResult(root, [userAgents, projectFile]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })

    const baseline = await controller.reconcile([])

    expect(baseline).not.toBeNull()
    expect(instructionSource(baseline!.message).changes.map((change) => change.scope)).toEqual([
      agentInstructionScopeKey('agents-global', 'AGENTS.md'),
      agentInstructionScopeKey('./agents-global', 'AGENTS.md'),
    ])
  })

  it('holds the whole user group when the shared root is unavailable', async () => {
    const root = tmpRoot()
    const port = fakePort(readResult(root, [
      instUserFile('~/.claude-react-web/AGENTS.md', 'STATE-V1'),
      instUserFile('~/.agents/AGENTS.md', 'SHARED-V1', 'agents-global'),
    ]))
    const controller = new NativeInstructionController({ port: port.port, cwd: () => root })
    const history: RequestMessage[] = []
    history.push((await controller.reconcile(history))!.message)

    port.set(readResult(
      root,
      [
        instUserFile('~/.claude-react-web/AGENTS.md', 'STATE-V2'),
        instUserFile('~/.agents/AGENTS.md', 'SHARED-V1', 'agents-global'),
      ],
      `id:${root}`,
      { unavailableScopes: [agentInstructionScopeKey('agents-global', 'AGENTS.md')] },
    ))
    await controller.prepare(history)
    const blocked = await controller.reconcileWithStatus(history)

    expect(blocked.result).toBeNull()
    expect(blocked.blocked).toBe(true)
  })

  it('propagates a read rejection unchanged and does not cache the failed read', async () => {
    const root = tmpRoot()
    const file = instFile(root, '.', 'AGENTS.md', 'ROOT')
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    let fail = true
    let reads = 0
    const port: NativeMemoryPort = {
      read: async () => ({ files: [], isGitRepo: false }),
      readInstructions: async () => {
        reads += 1
        if (fail) throw eacces
        return readResult(root, [file])
      },
    }
    const controller = new NativeInstructionController({ port, cwd: () => root })
    const history: RequestMessage[] = []

    await expect(controller.reconcile(history)).rejects.toBe(eacces)
    expect(history).toEqual([])
    await expect(controller.prepare(history)).rejects.toBe(eacces)
    expect(reads).toBe(2)

    fail = false
    const baseline = await controller.reconcile(history)
    expect(baseline).not.toBeNull()
    expect(instructionSource(baseline!.message).baseline).toBe(true)
    expect(reads).toBe(3)
  })
})