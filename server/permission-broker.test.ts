import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PermissionBroker, firstPartyReadOnlyTools, isQuestionResult, type BrokerPermissionResult } from './permission-broker.js'
import { toolServerRegistry } from './tool-servers/registry.js'
import type { PluginToolContext, PluginToolDefinition } from './tool-servers/types.js'

// The production registry no longer statically registers git tools (they are
// a bundled Tool Provider plugin now); these broker tests exercise the
// read-only exemption using the same tool names as a fixture registered in
// the generic ToolServerRegistry — FQNs are derived from readOnlyHint.
const fixtureTool = (name: string, readOnly: boolean): PluginToolDefinition => ({
  name,
  description: name,
  input: {},
  annotations: readOnly ? { readOnlyHint: true } : undefined,
  handler: async () => ({ content: [] }),
})
toolServerRegistry.register({
  serverId: 'git-tools',
  pluginId: 'git-tools.claude-react-web',
  source: 'bundled',
  title: 'Git',
  defaultEnabled: true,
  requiresCwd: true,
  tools: [
    ...['git_status', 'git_branches', 'git_stashes', 'git_log'].map((n) => fixtureTool(n, true)),
    ...['git_stage', 'git_unstage', 'git_discard', 'git_commit'].map((n) => fixtureTool(n, false)),
  ],
  createContext: () => ({}) as unknown as PluginToolContext,
})
import type { Session, PendingPermission } from './session-types.js'
import { __setConfigForTest } from './config.js'

// The auto-mode classifier is stubbed so a test can assert which model the
// broker asks it to run on (the injected aux-fallback resolver) without an
// API call. Nothing else in this file exercises the classifier.
vi.mock('./auto-classifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auto-classifier.js')>()),
  classifyToolAction: vi.fn(async () => ({ allow: true, reason: 'mocked' })),
}))

// 鈹€鈹€鈹€ Helpers 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function makeFakeSession(overrides: Partial<Session> = {}): Session {
  const ac = new AbortController()
  const messages = {
    [Symbol.asyncIterator]() {
      return {
        next() { return Promise.resolve({ value: undefined as never, done: true }) },
        return() { return Promise.resolve({ value: undefined as never, done: true }) },
      }
    },
  }
  return {
    id: 'test-session',
    provider: 'test',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    spawnProfile: { id: 'default', name: 'default', authToken: '', baseUrl: '', modelList: [], recapModel: '', commitMessageModel: '' },
    pluginSubscribers: new Map(),
    handle: {
      provider: 'test',
      messages,
      enqueueUserMessage: vi.fn(),
      sendControlMessage: vi.fn(),
      clearQueuedInput: vi.fn(() => 0),
      queueDepth: 0,
      closed: false,
      abortSignal: ac.signal,
      processExited: Promise.resolve(),
      abort: vi.fn(() => ac.abort()),
      destroy: vi.fn(),
      interrupt: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      setPermissionMode: vi.fn(async () => {}),
      applyFlagSettings: vi.fn(async () => {}),
      supportedModels: vi.fn(async () => []),
      supportedCommands: vi.fn(async () => []),
      supportedAgents: vi.fn(async () => []),
      mcpServerStatus: vi.fn(async () => ({})),
      reconnectMcpServer: vi.fn(async () => {}),
      toggleMcpServer: vi.fn(async () => {}),
      setMcpServers: vi.fn(async () => ({})),
      reloadPlugins: vi.fn(async () => ({})),
      getContextUsage: vi.fn(async () => ({})),
      reloadSkills: vi.fn(async () => ({})),
    },
    subscribers: new Map(),
    permissionSubscribers: new Map(),
    pending: new Map(),
    elicitationSubscribers: new Map(),
    elicitationPending: new Map(),
    dialogSubscribers: new Map(),
    dialogPending: new Map(),
    history: [],
    subagentHistory: [],
    contextUsageSubscribers: new Set(),
    promptSuggestionSubscribers: new Set(),
    tasks: new Map(),
    taskSubscribers: new Set(),
    gitStatusSubscribers: new Set(),
    tasklistSubscribers: new Set(),
    messageStatusSubscribers: new Set(),
    withdrawnUuids: [],
    steeredInFlight: new Map(),
    commandSubscribers: new Set(),
    hookRuns: [],
    hookRunSubscribers: new Set(),
    recapSubscribers: new Set(),
    sessionClearedSubscribers: new Set(),
    pumpTask: Promise.resolve(),
    running: true,
    terminated: false,
    pendingTurns: 0,
    autoCompacting: false,
    ...overrides,
  }
}

function makeToolPermission(overrides: Partial<PendingPermission> = {}): PendingPermission {
  const ac = new AbortController()
  const base: PendingPermission = {
    kind: 'permission',
    id: 'perm-1',
    toolName: 'Bash',
    input: { command: 'ls' },
    title: 'Run bash',
    displayName: 'Bash',
    description: 'Execute a bash command',
    suggestions: [],
    toolUseID: 'tu-1',
    createdAt: Date.now(),
    resolve: vi.fn() as PendingPermission['resolve'],
    signal: ac.signal,
    abortHandler: vi.fn(),
  }
  return { ...base, ...overrides } as PendingPermission
}

function makeQuestionPermission(overrides: Record<string, unknown> = {}): PendingPermission {
  const ac = new AbortController()
  const base: Record<string, unknown> = {
    kind: 'question',
    id: 'q-1',
    toolName: 'AskUserQuestion',
    questions: [
      {
        question: 'Pick a color',
        options: [
          { label: 'Red' },
          { label: 'Blue' },
        ],
      },
    ],
    toolUseID: 'tu-q1',
    createdAt: Date.now(),
    resolve: vi.fn(),
    signal: ac.signal,
    abortHandler: vi.fn(),
  }
  return { ...base, ...overrides } as unknown as PendingPermission
}

// 鈹€鈹€鈹€ Tests 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('PermissionBroker', () => {
  let broker: PermissionBroker

  beforeEach(() => {
    vi.useFakeTimers()
    // The constructor's legacy CLI-steering probe is ignored in soft plan
    // mode, but keep passing it to prove the parameter stays inert.
    broker = new PermissionBroker(() => undefined, () => false)
  })

  afterEach(() => {
    vi.useRealTimers()
    __setConfigForTest({ allowSensitivePathEdits: false })
  })

  // 鈹€鈹€鈹€ buildCanUseTool 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('buildCanUseTool', () => {
    it('auto-allows in bypassPermissions mode', async () => {
      const session = makeFakeSession({ permissionMode: 'bypassPermissions' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })
      expect(result).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'ls' },
        toolUseID: 'tu-1',
      })
    })

    it('uses one explicit per-call mode for dontAsk, bypass, and acceptEdits decisions', async () => {
      const session = makeFakeSession({ permissionMode: 'bypassPermissions', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const input = { file_path: '/work/app/src/x.ts', content: 'x' }
      const options = {
        toolUseID: 'tu-mode-override',
        requestId: 'req-mode-override',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      }

      const locked = await canUseTool('Write', input, { ...options, permissionMode: 'dontAsk' })
      expect(locked.behavior).toBe('deny')

      session.permissionMode = 'dontAsk'
      const bypassed = await canUseTool('Write', input, { ...options, permissionMode: 'bypassPermissions' })
      expect(bypassed.behavior).toBe('allow')

      session.permissionMode = 'default'
      const accepted = await canUseTool('Write', input, { ...options, permissionMode: 'acceptEdits' })
      expect(accepted.behavior).toBe('allow')
      expect(session.pending.size).toBe(0)
    })

    it('allows sensitive paths and destructive commands in bypassPermissions mode', async () => {
      const session = makeFakeSession({ permissionMode: 'bypassPermissions', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const editResult = await canUseTool('Write', { file_path: '/work/app/.claude/settings.json', content: 'x' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      const gitResult = await canUseTool('Bash', { command: 'cat /work/app/.git/config' }, {
        toolUseID: 'tu-2',
        requestId: 'req-tu-2',
        signal: new AbortController().signal,
        title: 'Run bash', displayName: 'Bash', description: '', suggestions: [],
      })
      const rmResult = await canUseTool('Bash', { command: 'rm -rf /work/app/src' }, {
        toolUseID: 'tu-3',
        requestId: 'req-tu-3',
        signal: new AbortController().signal,
        title: 'Run bash', displayName: 'Bash', description: '', suggestions: [],
      })
      expect(editResult.behavior).toBe('allow')
      expect(gitResult.behavior).toBe('allow')
      expect(rmResult.behavior).toBe('allow')
      expect(session.pending.size).toBe(0)
    })

    it('auto-allows edit tools targeting paths inside cwd in acceptEdits mode', async () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const input = { file_path: '/work/app/src/x.ts', content: 'hi' }
      const result = await canUseTool('Write', input, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file',
        displayName: 'Write',
        description: '',
        suggestions: [],
      })
      expect(result).toEqual({
        behavior: 'allow',
        updatedInput: input,
        toolUseID: 'tu-1',
      })
      // No prompt was raised.
      expect(session.pending.size).toBe(0)
    })

    it('still prompts for edit tools targeting paths OUTSIDE cwd in acceptEdits mode', () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('Write', { file_path: '/etc/passwd', content: 'x' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].toolName).toBe('Write')
    })

    it('auto-allows edit tools targeting an additional working directory in acceptEdits mode', async () => {
      const session = makeFakeSession({
        permissionMode: 'acceptEdits',
        cwd: '/work/app',
        additionalDirectories: ['/work/shared'],
      })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const input = { file_path: '/work/shared/x.ts', content: 'hi' }
      const result = await canUseTool('Write', input, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file',
        displayName: 'Write',
        description: '',
        suggestions: [],
      })
      expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-1' })
      expect(session.pending.size).toBe(0)
    })

    it('still prompts for paths outside cwd and every additional directory', () => {
      const session = makeFakeSession({
        permissionMode: 'acceptEdits',
        cwd: '/work/app',
        additionalDirectories: ['/work/shared'],
      })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('Write', { file_path: '/work/other/x.ts', content: 'x' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      expect(session.pending.size).toBe(1)
    })

    it('keeps the sensitive-path guard for .git inside an additional directory', () => {
      const session = makeFakeSession({
        permissionMode: 'acceptEdits',
        cwd: '/work/app',
        additionalDirectories: ['/work/shared'],
      })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('Write', { file_path: '/work/shared/.git/config', content: 'x' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      expect(session.pending.size).toBe(1)
    })

    it('still prompts for edit tools targeting sensitive paths inside cwd in acceptEdits mode', () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('Write', { file_path: '/work/app/.git/config', content: 'x' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].toolName).toBe('Write')
    })

    it('auto-allows sensitive-path edits in acceptEdits mode when allowSensitivePathEdits is on', async () => {
      __setConfigForTest({ allowSensitivePathEdits: true })
      const session = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const input = { file_path: '/work/app/.claude/settings.json', content: 'x' }
      const result = await canUseTool('Write', input, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-1' })
      expect(session.pending.size).toBe(0)
    })

    it('still prompts for OUT-of-cwd edits in acceptEdits mode even when allowSensitivePathEdits is on', () => {
      __setConfigForTest({ allowSensitivePathEdits: true })
      const session = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('Write', { file_path: '/etc/passwd', content: 'x' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Write file', displayName: 'Write', description: '', suggestions: [],
      })
      expect(session.pending.size).toBe(1)
    })

    it('still prompts for non-edit tools (Bash) in acceptEdits mode', () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].toolName).toBe('Bash')
    })

    it('auto-approves whitelisted filesystem Bash commands in acceptEdits mode', async () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Bash', { command: 'mkdir -p src/new' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })
      expect(result).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'mkdir -p src/new' },
        toolUseID: 'tu-1',
      })
      expect(session.pending.size).toBe(0)
    })

    it('still prompts for dangerous Bash (absolute path / shell features) in acceptEdits mode', () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      // Absolute path — must NOT be auto-approved.
      canUseTool('Bash', { command: 'rm -rf /etc/passwd' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Run bash', displayName: 'Bash', description: '', suggestions: [],
      })
      // Shell chaining — must NOT be auto-approved.
      canUseTool('Bash', { command: 'mkdir ok && curl evil' }, {
        toolUseID: 'tu-2',
        requestId: 'req-tu-2',
        signal: new AbortController().signal,
        title: 'Run bash', displayName: 'Bash', description: '', suggestions: [],
      })
      expect(session.pending.size).toBe(2)
    })

    it('still raises a plan review for ExitPlanMode while planning, in acceptEdits mode', () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits', planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('ExitPlanMode', { plan: '# do the thing' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Plan',
        displayName: 'ExitPlanMode',
        description: '',
        suggestions: [],
      })
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].toolName).toBe('ExitPlanMode')
    })

    it('carries the SDK defaultToNo / suppressAlwaysAllowRule hints onto the request snapshot', () => {
      const session = makeFakeSession()
      const onRequest = vi.fn()
      const canUseTool = broker.buildCanUseTool(session, onRequest)
      // No await: the pending promise resolves only on decide() — the snapshot
      // is broadcast synchronously inside the call.
      void canUseTool('Bash', { command: 'rm -rf build' }, {
        toolUseID: 'tu-hints',
        requestId: 'req-tu-hints',
        signal: new AbortController().signal,
        title: 'Dangerous command',
        displayName: 'Bash',
        description: '',
        suggestions: [],
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
        mcpServer: { name: 'linear', source: 'sdk' },
      })
      const pending = Array.from(session.pending.values())[0]
      expect(pending.kind).toBe('permission')
      if (pending.kind !== 'permission') throw new Error('expected a permission request')
      expect(pending.defaultToNo).toBe(true)
      expect(pending.suppressAlwaysAllowRule).toBe(true)
      // The wire snapshot (what the client dialog reads) must carry them too.
      expect(onRequest.mock.calls[0][1]).toMatchObject({
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
        mcpServer: { name: 'linear', source: 'sdk' },
      })
    })

    // 鈹€鈹€鈹€ dontAsk mode 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€
    const ctx = (toolUseID = 'tu-1') => ({
      toolUseID,
      requestId: `req-${toolUseID}`,
      signal: new AbortController().signal,
      title: '', displayName: '', description: '', suggestions: [],
    })

    it('dontAsk auto-allows read-only built-in tools', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      for (const [name, input] of [
        ['Read', { file_path: 'a.txt' }],
        ['AttachmentRead', { id: 'upload-1' }],
      ] as const) {
        const result = await canUseTool(name, input, ctx())
        expect(result).toMatchObject({ behavior: 'allow' })
      }
      expect(session.pending.size).toBe(0)
    })

    it('auto auto-allows AttachmentRead without consulting the classifier', async () => {
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()
      const session = makeFakeSession({ permissionMode: 'auto' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('AttachmentRead', { id: 'upload-1' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('dontAsk auto-allows the Skill tool (a skill load is read-only)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Skill', { skill: 'demo' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk auto-allows the LS tool (a directory listing is read-only)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('LS', { path: '.' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk auto-allows the native StructuredOutput capture tool', async () => {
      // The terminal capture records the run's answer — no filesystem
      // mutation — so a structured run (nested or one-shot) can finish under
      // CI lockdown. Inert for claude: no such tool exists there.
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('StructuredOutput', { result: 'x' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
    })

    it('auto auto-allows the Skill tool without consulting the classifier', async () => {
      // A skill load is read-only, so it belongs in SAFE_AUTO_TOOLS like
      // Read/Grep — no classifier round-trip, no prompt.
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()
      const session = makeFakeSession({ permissionMode: 'auto' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Skill', { skill: 'demo' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('auto auto-allows the LS tool without consulting the classifier', async () => {
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()
      const session = makeFakeSession({ permissionMode: 'auto' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('LS', { path: '.' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('dontAsk auto-allows read-only Bash commands', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Bash', { command: 'git status' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk auto-allows read-only first-party tools (permission seam)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('mcp__git-tools__git_status', {}, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk still auto-DENIES first-party write tools (permission seam)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('mcp__git-tools__git_commit', { message: 'x' }, ctx())
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk auto-DENIES edits without prompting', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Write', { file_path: 'a', content: 'x' }, ctx())
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      // No prompt was raised — it's an immediate deny, not a pending request.
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk auto-DENIES write Bash commands without prompting', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Bash', { command: 'rm x' }, ctx())
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      expect(session.pending.size).toBe(0)
    })

    it('dontAsk still raises a plan review for ExitPlanMode while planning (ordering preserved)', () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk', planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('ExitPlanMode', { plan: '# p' }, ctx())
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].toolName).toBe('ExitPlanMode')
    })

    it('creates a pending permission for tool calls in default mode', () => {
      const session = makeFakeSession()
      const onReq = vi.fn()
      const canUseTool = broker.buildCanUseTool(session, onReq)

      const ac = new AbortController()
      canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: ac.signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })

      expect(session.pending.size).toBe(1)
      const pending = Array.from(session.pending.values())[0]
      expect(pending.kind).toBe('permission')
      expect(pending.toolName).toBe('Bash')
    })

    it('broadcasts permission request to subscribers', () => {
      const session = makeFakeSession()
      const received: unknown[] = []
      const subId = 'sub-1'
      session.permissionSubscribers.set(subId, {
        id: subId,
        push: (ev) => received.push(ev),
        end: vi.fn(),
      })

      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()
      canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: ac.signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })

      expect(received).toHaveLength(1)
      expect(received[0]).toEqual({ kind: 'request', payload: expect.objectContaining({ kind: 'permission', toolName: 'Bash' }) })
    })

    it('calls onPermissionRequest for global broadcast', () => {
      const session = makeFakeSession()
      const onReq = vi.fn()
      const canUseTool = broker.buildCanUseTool(session, onReq)
      const ac = new AbortController()
      canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: ac.signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })

      expect(onReq).toHaveBeenCalledOnce()
      expect(onReq).toHaveBeenCalledWith(session, expect.objectContaining({ kind: 'permission', toolName: 'Bash' }))
    })

    it('auto-denies AskUserQuestion with malformed input', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('AskUserQuestion', { garbage: true }, {
        toolUseID: 'tu-malformed',
        requestId: 'req-tu-malformed',
        signal: new AbortController().signal,
        title: 'Ask',
        displayName: 'AskUserQuestion',
        description: '',
        suggestions: [],
      })
      expect(result.behavior).toBe('deny')
      if (result.behavior === 'deny') {
        expect(result.interrupt).toBe(false)
      }
    })

    it('creates a question pending for AskUserQuestion with valid input', () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()
      canUseTool('AskUserQuestion', {
        questions: [{ question: 'Color?', options: [{ label: 'Red' }] }],
      }, {
        toolUseID: 'tu-q1',
        requestId: 'req-tu-q1',
        signal: ac.signal,
        title: 'Ask',
        displayName: 'AskUserQuestion',
        description: '',
        suggestions: [],
      })

      expect(session.pending.size).toBe(1)
      const pending = Array.from(session.pending.values())[0]
      expect(pending.kind).toBe('question')
    })

    it('keeps AskUserQuestion pending indefinitely', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()

      const promise = canUseTool('AskUserQuestion', {
        questions: [{ question: 'Color?', options: [{ label: 'Red' }] }],
      }, {
        toolUseID: 'tu-q1',
        requestId: 'req-tu-q1',
        signal: ac.signal,
        title: 'Ask',
        displayName: 'AskUserQuestion',
        description: '',
        suggestions: [],
      })

      expect(session.pending.size).toBe(1)
      const pending = Array.from(session.pending.values())[0]
      expect(pending.kind).toBe('question')

      vi.advanceTimersByTime(5001)

      expect(session.pending.size).toBe(1)
      broker.answerQuestion(session, pending.id, ['Red'])

      const result = await promise
      expect(result.behavior).toBe('deny')
      if (result.behavior === 'deny') {
        expect(result.message).toContain('Color?')
        expect(result.message).toContain('Red')
      }
      expect(session.pending.size).toBe(0)
    })

    // The two interceptors sit BEFORE the bypassPermissions auto-allow, so
    // even a full-bypass session parks a pending dialog. The native provider
    // mirrors this ordering via shared/interactive-tools.ts (pinned below).
    it.each(['AskUserQuestion', 'ExitPlanMode'] as const)(
      'still parks a dialog for %s under bypassPermissions',
      async (toolName) => {
        const session = makeFakeSession({
          permissionMode: 'bypassPermissions',
          planMode: toolName === 'ExitPlanMode' ? true : undefined,
        })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const ac = new AbortController()
        const promise = canUseTool(
          toolName,
          toolName === 'AskUserQuestion'
            ? { questions: [{ question: 'Color?', options: [{ label: 'Red' }] }] }
            : { plan: '# Plan' },
          {
            toolUseID: `tu-${toolName}`,
            requestId: `req-${toolName}`,
            signal: ac.signal,
            title: toolName,
            displayName: toolName,
            description: '',
            suggestions: [],
          },
        )
        expect(session.pending.size).toBe(1)
        const pending = Array.from(session.pending.values())[0]
        expect(pending.toolName).toBe(toolName)
        if (toolName === 'AskUserQuestion') expect(pending.kind).toBe('question')
        ac.abort()
        expect((await promise).behavior).toBe('deny')
      },
    )

    it('the shared bypass-immune set covers every broker-intercepted tool', async () => {
      // Drift guard: native checks shared/interactive-tools.ts before its own
      // bypass short-circuit. A tool the broker parks under bypass must be in
      // that set, or native would silently auto-allow it past the dialog.
      const { BYPASS_IMMUNE_INTERACTIVE_TOOLS } = await import('../shared/interactive-tools.js')
      for (const toolName of BYPASS_IMMUNE_INTERACTIVE_TOOLS) {
        const session = makeFakeSession({
          permissionMode: 'bypassPermissions',
          planMode: toolName === 'ExitPlanMode' ? true : undefined,
        })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        void canUseTool(
          toolName,
          toolName === 'AskUserQuestion'
            ? { questions: [{ question: 'q?', options: [{ label: 'a' }] }] }
            : { plan: '# p' },
          {
            toolUseID: `tu-${toolName}`,
            requestId: `req-${toolName}`,
            signal: new AbortController().signal,
            title: toolName,
            displayName: toolName,
            description: '',
            suggestions: [],
          },
        )
        expect(session.pending.size, `${toolName} must park a request under bypass`).toBe(1)
      }
    })

    // ─── AskUserQuestion answer marker ───────────────────────────────
    //
    // The native loop treats a denial as the ANSWER only when the broker
    // sets the internal question-result marker. Answered, clarified and
    // malformed results carry it; aborts and denyAll must not.

    const askOptions = (signal: AbortSignal) => ({
      toolUseID: 'tu-q1',
      requestId: 'req-tu-q1',
      signal,
      title: 'Ask',
      displayName: 'AskUserQuestion',
      description: '',
      suggestions: [],
    })

    it('marks an answered question as a question result', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const promise = canUseTool(
        'AskUserQuestion',
        { questions: [{ question: 'Color?', options: [{ label: 'Red' }] }] },
        askOptions(new AbortController().signal),
      )
      const pending = Array.from(session.pending.values())[0]
      broker.answerQuestion(session, pending.id, ['Red'])

      const result = await promise
      expect(result.behavior).toBe('deny')
      expect(isQuestionResult(result)).toBe(true)
    })

    it('marks a clarified question as a question result', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const promise = canUseTool(
        'AskUserQuestion',
        { questions: [{ question: 'Color?', options: [{ label: 'Red' }] }] },
        askOptions(new AbortController().signal),
      )
      const pending = Array.from(session.pending.values())[0]
      broker.clarifyQuestion(session, pending.id, 'tell me more')

      const result = await promise
      expect(result.behavior).toBe('deny')
      expect(isQuestionResult(result)).toBe(true)
    })

    it('marks a malformed immediate denial as a question result', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool(
        'AskUserQuestion',
        { garbage: true },
        askOptions(new AbortController().signal),
      )
      expect(result.behavior).toBe('deny')
      expect(isQuestionResult(result)).toBe(true)
    })

    it('does not mark an aborted question as a question result', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()
      const promise = canUseTool(
        'AskUserQuestion',
        { questions: [{ question: 'Color?', options: [{ label: 'Red' }] }] },
        askOptions(ac.signal),
      )
      ac.abort()

      const result = await promise
      expect(result.behavior).toBe('deny')
      expect(isQuestionResult(result)).toBe(false)
    })

    it('does not mark a denyAll session-close question as a question result', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const promise = canUseTool(
        'AskUserQuestion',
        { questions: [{ question: 'Color?', options: [{ label: 'Red' }] }] },
        askOptions(new AbortController().signal),
      )
      broker.denyAll(session)

      const result = await promise
      expect(result.behavior).toBe('deny')
      expect(isQuestionResult(result)).toBe(false)
    })

    it('auto-approves whitelisted PowerShell edit commands in acceptEdits mode', async () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work/app' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('PowerShell', { command: 'Remove-Item -Force src/tmp' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Run PowerShell',
        displayName: 'PowerShell',
        description: '',
        suggestions: [],
      })
      expect(result).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'Remove-Item -Force src/tmp' },
        toolUseID: 'tu-1',
      })
      expect(session.pending.size).toBe(0)
    })

    it('permission request stays pending indefinitely (no auto-deny timeout)', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()

      const promise = canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: ac.signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })

      // Pending is created
      expect(session.pending.size).toBe(1)

      // Advance well past any former default timeout — should still be pending
      vi.advanceTimersByTime(10 * 60 * 1000)

      expect(session.pending.size).toBe(1)

      // Resolve manually via decide
      const pendingId = Array.from(session.pending.keys())[0]
      broker.decide(session, pendingId, { behavior: 'allow' })
      const result = await promise
      expect(result.behavior).toBe('allow')
      expect(session.pending.size).toBe(0)
    })

    it('resolves with deny on abort', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()

      const promise = canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: ac.signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })

      ac.abort()
      const result = await promise
      expect(result.behavior).toBe('deny')
      if (result.behavior === 'deny') {
        expect(result.interrupt).toBe(false)
      }
      expect(session.pending.size).toBe(0)
    })
  })

  // ─── soft plan review ────────────────────────────────────────────
  //
  // Plan mode is a workflow flag, not a permission mode: it never restricts
  // tools. The only broker involvement is ExitPlanMode, which parks a
  // `plan-review` pending settled by resolvePlanReview (approve/revise/dismiss).

  describe('soft plan review', () => {
    const ctx = () => ({
      toolUseID: 'tu-plan',
      requestId: 'req-tu-plan',
      signal: new AbortController().signal,
      title: '',
      displayName: 'ExitPlanMode',
      description: '',
      suggestions: [],
    })

    it('denies ExitPlanMode when the session is not planning', async () => {
      const session = makeFakeSession({ permissionMode: 'default' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      await expect(canUseTool('ExitPlanMode', { plan: '# Plan' }, ctx())).resolves.toMatchObject({
        behavior: 'deny',
        interrupt: false,
      })
      expect(session.pending.size).toBe(0)
    })

    it('denies a plan without a markdown heading before creating a pending', async () => {
      const session = makeFakeSession({ planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      await expect(canUseTool('ExitPlanMode', { plan: 'do the thing' }, ctx())).resolves.toMatchObject({
        behavior: 'deny',
        interrupt: false,
      })
      expect(session.pending.size).toBe(0)
    })

    it('parks a plan-review (not a permission) for a valid plan while planning', async () => {
      const session = makeFakeSession({ planMode: true, permissionMode: 'bypassPermissions' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('ExitPlanMode', { plan: '# Plan\n\n1. Do it' }, ctx())
      expect(session.pending.size).toBe(1)
      const pending = Array.from(session.pending.values())[0]
      expect(pending.kind).toBe('plan-review')
      expect(pending.toolName).toBe('ExitPlanMode')
      expect('suggestions' in pending).toBe(false)
    })

    it('does not restrict Edit while planning (no hard gate)', async () => {
      const session = makeFakeSession({ planMode: true, permissionMode: 'default' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('Edit', { file_path: '/work/app/x.ts' }, ctx())
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].kind).toBe('permission')
    })

    it('does not restrict mutating Bash while planning', async () => {
      const session = makeFakeSession({ planMode: true, permissionMode: 'default' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('Bash', { command: 'rm -rf x' }, ctx())
      expect(session.pending.size).toBe(1)
      expect(Array.from(session.pending.values())[0].kind).toBe('permission')
    })

    it('approve resolves allow with the plan echoed back', async () => {
      const session = makeFakeSession({ planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('ExitPlanMode', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(session.pending.keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'approve' })
      await promise
      expect(result).toMatchObject({ behavior: 'allow', updatedInput: { plan: '# Plan' } })
      expect(session.pending.size).toBe(0)
    })

    it('revise with empty feedback sends a generic revision message without interrupting', async () => {
      const session = makeFakeSession({ planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('ExitPlanMode', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(session.pending.keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'revise', feedback: '   ' })
      await promise
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      expect((result as { message?: string } | null)?.message).toBe(
        'Plan revision requested: revise the plan and present it again.',
      )
    })

    it('revise forwards the feedback text', async () => {
      const session = makeFakeSession({ planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('ExitPlanMode', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(session.pending.keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'revise', feedback: 'add tests' })
      await promise
      expect((result as { message?: string } | null)?.message).toBe('Plan revision requested: add tests')
    })

    it('dismiss interrupts the turn and keeps plan mode for the next message', async () => {
      const session = makeFakeSession({ planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('ExitPlanMode', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(session.pending.keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'dismiss' })
      await promise
      expect(result).toMatchObject({ behavior: 'deny', interrupt: true })
      expect(session.planMode).toBe(true)
    })

    it('rejects using the permission decide path on a plan review', async () => {
      const session = makeFakeSession({ planMode: true })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('ExitPlanMode', { plan: '# Plan' }, ctx())
      const pid = Array.from(session.pending.keys())[0]
      expect(() => broker.decide(session, pid, { behavior: 'allow' })).toThrow()
    })
  })

  // 鈹€鈹€鈹€ decide 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('decide', () => {
    it('resolves a pending permission with allow', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'allow' })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'allow',
        updatedInput: pending.kind === 'permission' ? pending.input : undefined,
      }))
      expect(session.pending.has(pending.id)).toBe(false)
    })

    it('resolves a pending permission with deny', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'deny', message: 'nope' })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'deny',
        message: 'nope',
        interrupt: false,
      }))
      expect(session.pending.has(pending.id)).toBe(false)
    })

    it('resolves a pending permission with deny + interrupt:true when requested', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'deny', message: 'stop', interrupt: true })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'deny',
        message: 'stop',
        interrupt: true,
      }))
    })

    it('defaults interrupt to false when not provided on deny', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'deny', message: 'nope' })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'deny',
        interrupt: false,
      }))
    })

    it('promotes suggestions to session when persistForSession=true', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission({
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'test' }], behavior: 'allow' as const, destination: 'userSettings' as const }],
      })
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'allow', persistForSession: true })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        updatedPermissions: expect.arrayContaining([
          expect.objectContaining({ destination: 'session' }),
        ]),
      }))
    })

    it('throws 404 for unknown pending id', () => {
      const session = makeFakeSession()
      expect(() => broker.decide(session, 'nonexistent', { behavior: 'allow' })).toThrow('not found')
    })

    it('throws 400 when deciding on a question', () => {
      const session = makeFakeSession()
      const pending = makeQuestionPermission()
      session.pending.set(pending.id, pending)
      expect(() => broker.decide(session, pending.id, { behavior: 'allow' })).toThrow('interactive question')
    })

    it('resolves pending on decide', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'allow' })

      expect(pending.resolve).toHaveBeenCalled()
    })

    // ─── allowedPrompts verification ───
    // ExitPlanMode's tool_use input may carry `allowedPrompts` (legacy plan
    // approvals rendered it as "On approval, allow:"). Soft plan review no
    // longer creates a permission pending, but decide() must still echo any
    // legacy pending's input unchanged and must NOT derive updatedPermissions
    // from allowedPrompts.
    it('ExitPlanMode approval: echoes allowedPrompts in updatedInput but does NOT derive updatedPermissions', () => {
      const session = makeFakeSession()
      const allowedPrompts = [
        { tool: 'Bash', prompt: 'run tests' },
        { tool: 'Bash', prompt: 'install dependencies' },
      ]
      const pending = makeToolPermission({
        id: 'perm-plan',
        toolName: 'ExitPlanMode',
        input: { plan: 'do the thing', allowedPrompts },
        title: 'Plan ready',
        displayName: 'ExitPlanMode',
        description: '',
        suggestions: [],
        toolUseID: 'tu-plan',
      })
      session.pending.set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'allow' })

      expect(pending.resolve).toHaveBeenCalledTimes(1)
      const result = (pending.resolve as ReturnType<typeof vi.fn>).mock.calls[0][0]

      // 1. The allow result echoes the original input unchanged, so
      //    allowedPrompts rides along back to the SDK inside updatedInput.
      expect(result.behavior).toBe('allow')
      expect(result.updatedInput).toEqual({ plan: 'do the thing', allowedPrompts })

      // 2. THE KEY ASSERTION: the broker does NOT translate allowedPrompts
      //    into updatedPermissions. Whatever makes the list effective must
      //    therefore happen inside the SDK/CLI subprocess, not in our code.
      expect(result.updatedPermissions).toBeUndefined()
    })
  })

  // 鈹€鈹€鈹€ answerQuestion 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('answerQuestion', () => {
    it('resolves a question with formatted answers', () => {
      const session = makeFakeSession()
      const pending = makeQuestionPermission()
      session.pending.set(pending.id, pending)

      broker.answerQuestion(session, pending.id, ['Red'])

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'deny',
        interrupt: false,
      }))
      // The message should contain the formatted answer
      const msg = (pending.resolve as ReturnType<typeof vi.fn>).mock.calls[0][0].message
      expect(msg).toContain('Red')
    })

    it('encodes skipped questions as null', () => {
      const session = makeFakeSession()
      const pending = makeQuestionPermission({
        questions: [
          { question: 'Q1', options: [{ label: 'A' }] },
          { question: 'Q2', options: [{ label: 'B' }] },
        ],
      })
      session.pending.set(pending.id, pending)

      broker.answerQuestion(session, pending.id, ['A', null])

      const msg = (pending.resolve as ReturnType<typeof vi.fn>).mock.calls[0][0].message
      const parsed = JSON.parse(msg)
      expect(parsed.answers[0].answer).toBe('A')
      expect(parsed.answers[1].answer).toBeNull()
    })

    it('throws 400 for non-question pending', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)
      expect(() => broker.answerQuestion(session, pending.id, ['yes'])).toThrow('not an interactive question')
    })
  })

  describe('clarifyQuestion', () => {
    it('resolves with free-form context and broadcasts a clarified marker', async () => {
      const session = makeFakeSession()
      const pending = makeQuestionPermission()
      session.pending.set(pending.id, pending)
      const subscription = broker.subscribePermissions(session)
      const nextEvent = subscription.iterable[Symbol.asyncIterator]().next()

      broker.clarifyQuestion(session, pending.id, '  Why do you recommend red?  ')

      expect(session.pending.has(pending.id)).toBe(false)
      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'deny',
        interrupt: false,
        toolUseID: pending.toolUseID,
        message: expect.stringContaining('Why do you recommend red?'),
      }))
      await expect(nextEvent).resolves.toEqual(expect.objectContaining({
        value: expect.objectContaining({
          kind: 'resolved',
          decision: expect.objectContaining({ questionResolution: 'clarified' }),
        }),
      }))
      subscription.unsubscribe()
    })

    it.each(['', '   ', 'x'.repeat(4001)])('rejects invalid feedback', (feedback) => {
      const session = makeFakeSession()
      const pending = makeQuestionPermission()
      session.pending.set(pending.id, pending)
      expect(() => broker.clarifyQuestion(session, pending.id, feedback)).toThrow()
      expect(session.pending.has(pending.id)).toBe(true)
    })

    it('rejects non-question pending requests', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      session.pending.set(pending.id, pending)
      expect(() => broker.clarifyQuestion(session, pending.id, 'explain')).toThrow('not an interactive question')
    })
  })

  // 鈹€鈹€鈹€ denyAll 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('denyAll', () => {
    it('denies all pending permissions', () => {
      const session = makeFakeSession()
      const p1 = makeToolPermission({ id: 'p1' })
      const p2 = makeToolPermission({ id: 'p2' })
      session.pending.set('p1', p1)
      session.pending.set('p2', p2)

      broker.denyAll(session)

      expect(p1.resolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'deny', message: 'session closed' }))
      expect(p2.resolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'deny', message: 'session closed' }))
      expect(session.pending.size).toBe(0)
    })

    it('resolves all pending on denyAll', () => {
      const session = makeFakeSession()
      const p = makeToolPermission()
      session.pending.set('p1', p)

      broker.denyAll(session)
      expect(p.resolve).toHaveBeenCalled()
    })
  })

  // 鈹€鈹€鈹€ listPending 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('listPending', () => {
    it('returns snapshots of all pending permissions', () => {
      const session = makeFakeSession()
      const p1 = makeToolPermission({ id: 'p1' })
      const q1 = makeQuestionPermission({ id: 'q1' })
      session.pending.set('p1', p1)
      session.pending.set('q1', q1)

      const list = broker.listPending(session)
      expect(list).toHaveLength(2)
      expect(list.find((s) => s.id === 'p1')).toEqual(expect.objectContaining({ kind: 'permission', toolName: 'Bash' }))
      expect(list.find((s) => s.id === 'q1')).toEqual(expect.objectContaining({ kind: 'question' }))
    })
  })

  // 鈹€鈹€鈹€ subscribePermissions 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('subscribePermissions', () => {
    it('returns a snapshot of pending and an iterable', () => {
      const session = makeFakeSession()
      const p = makeToolPermission({ id: 'p1' })
      session.pending.set('p1', p)

      const { snapshot, iterable, unsubscribe } = broker.subscribePermissions(session)
      expect(snapshot).toHaveLength(1)
      expect(snapshot[0].id).toBe('p1')
      expect(iterable).toBeDefined()
      unsubscribe()
    })

    it('broadcasts events to the subscriber', async () => {
      const session = makeFakeSession()
      const { iterable, unsubscribe } = broker.subscribePermissions(session)

      // Trigger a permission request
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const ac = new AbortController()
      canUseTool('Bash', { command: 'ls' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: ac.signal,
        title: 'Run bash',
        displayName: 'Bash',
        description: '',
        suggestions: [],
      })

      const iter = iterable[Symbol.asyncIterator]()
      const { value, done } = await iter.next()
      expect(done).toBe(false)
      expect(value).toEqual({ kind: 'request', payload: expect.objectContaining({ toolName: 'Bash' }) })

      unsubscribe()
    })

    it('removes subscriber on unsubscribe', () => {
      const session = makeFakeSession()
      const { unsubscribe } = broker.subscribePermissions(session)
      expect(session.permissionSubscribers.size).toBe(1)
      unsubscribe()
      expect(session.permissionSubscribers.size).toBe(0)
    })
  })
})

describe('auto mode classifier model', () => {
  it('classifies with the injected aux target (model + the session profile)', async () => {
    // With autoClassifierModel empty (the shipped default), the classifier
    // must run on the model the manager resolves for THIS session — its
    // model group's haiku tier, else its own model — and against that
    // session's own profile endpoint/token, not on a stale global default.
    const { classifyToolAction } = await import('./auto-classifier.js')
    const mockClassify = vi.mocked(classifyToolAction)
    mockClassify.mockClear()
    __setConfigForTest({ autoClassifierModel: '' })

    const target = { model: 'vendor/aux-model', baseUrl: 'https://gw-session', authToken: 'sk-session' }
    const injected = vi.fn(() => target)
    const autoBroker = new PermissionBroker(injected, () => false)
    const session = makeFakeSession({ id: 'auto-1', permissionMode: 'auto', cwd: '/work/app' })
    const canUseTool = autoBroker.buildCanUseTool(session, vi.fn())

    // Not an in-cwd edit and not a whitelisted filesystem command, so it skips
    // auto mode's acceptEdits fast path and actually reaches the classifier.
    await canUseTool('Bash', { command: 'git push --force origin main' }, {
      toolUseID: 'tu-auto',
      requestId: 'req-auto',
      signal: new AbortController().signal,
      title: 'Run bash',
      displayName: 'Bash',
      description: '',
      suggestions: [],
    })

    expect(injected).toHaveBeenCalledWith('auto-1')
    expect(mockClassify).toHaveBeenCalledTimes(1)
    expect(mockClassify.mock.calls[0][0]).toMatchObject({
      toolName: 'Bash',
      target,
    })
  })
})

describe('firstPartyReadOnlyTools (dynamic lookup)', () => {
  it('sees a first-party server registered AFTER this module loaded', () => {
    // The bug this guards: the exemption set used to be captured at module
    // load, so a server registered at runtime (appdebug, via enableDevMode)
    // was never exempt. Register one now — long after import — and assert the
    // lookup picks it up.
    toolServerRegistry.register({
      serverId: 'regtest-late',
      pluginId: 'regtest-late.claude-react-web',
      source: 'installed',
      title: 'Late probe',
      defaultEnabled: false,
      requiresCwd: false,
      tools: [fixtureTool('probe', true)],
      createContext: () => ({}) as unknown as PluginToolContext,
    })
    expect(firstPartyReadOnlyTools().has('mcp__regtest-late__probe')).toBe(true)
  })
})

// ─── Memory-root exemption (native auto-memory) ─────────────────────────────
//
// The exemption is REALPATH-based, so these fixtures are real tmpdirs (the
// lexical broker fixtures above cannot exercise it). The broker is built with
// () => false (no CLI-side plan steering — the native shape), so the host plan
// gate applies and the plan-mode denial pin is meaningful.

describe('memory-root exemption', () => {
  const memDirs: string[] = []
  let broker: PermissionBroker

  beforeEach(() => {
    broker = new PermissionBroker(() => undefined, () => false)
  })

  afterEach(async () => {
    __setConfigForTest({ allowSensitivePathEdits: false })
    for (const dir of memDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  async function memoryLayout(): Promise<{ base: string; own: string; claude: string; outside: string }> {
    const base = await mkdtemp(join(tmpdir(), 'broker-memory-'))
    memDirs.push(base)
    const own = join(base, 'own')
    const claude = join(base, 'claude')
    const outside = join(base, 'outside')
    await mkdir(own)
    await mkdir(claude)
    await mkdir(outside)
    await writeFile(join(own, 'existing.md'), 'own')
    await writeFile(join(claude, 'existing.md'), 'claude')
    return { base, own, claude, outside }
  }

  function nativeSession(roots: { own: string; claude: string | null }, mode: string, cwd: string, memory?: Session['memory']): Session {
    const session = makeFakeSession({ provider: 'native', permissionMode: mode as Session['permissionMode'], cwd, memoryRoots: roots, memory })
    // The exemption requires the core's realpath-validated roots to have settled
    // (handle.getAutoMemoryRoots). The fake handle reports the same roots the
    // lexical fixture uses — a real native session's seed validates these.
    session.handle.getAutoMemoryRoots = () => ({ ownDir: roots.own, claudeDir: roots.claude })
    return session
  }

  function ctx(toolUseID: string) {
    return {
      toolUseID,
      requestId: `req-${toolUseID}`,
      signal: new AbortController().signal,
      title: '', displayName: '', description: '', suggestions: [],
    }
  }

  it('default mode: Write inside ownDir is allowed without a prompt', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const input = { file_path: join(own, 'existing.md'), content: 'x' }
    const result = await canUseTool('Write', input, ctx('tu-own'))
    expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-own' })
    expect(session.pending.size).toBe(0)
  })

  it('default mode: Write to a NEW file inside ownDir is allowed (first-time save)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'new.md'), content: 'x' }, ctx('tu-new'))
    expect(result.behavior).toBe('allow')
    expect(session.pending.size).toBe(0)
  })

  it('default mode: Write inside claudeDir still prompts (write isolation)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(claude, 'existing.md'), content: 'x' }, ctx('tu-claude'))
    // The realpath exemption checks are async, so the pending request lands
    // after they resolve — wait for it rather than reading synchronously.
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
    expect(Array.from(session.pending.values())[0].toolName).toBe('Write')
  })

  it('default mode: Write outside cwd and both roots still prompts', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(outside, 'elsewhere.md'), content: 'x' }, ctx('tu-out'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('default mode: Read inside claudeDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const input = { file_path: join(claude, 'existing.md') }
    const result = await canUseTool('Read', input, ctx('tu-read'))
    expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-read' })
    expect(session.pending.size).toBe(0)
  })

  it('default mode: Read inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Read', { file_path: join(own, 'existing.md') }, ctx('tu-read-own'))
    expect(result.behavior).toBe('allow')
    expect(session.pending.size).toBe(0)
  })

  it('soft plan mode: Write inside ownDir is still allowed (plan is not a permission gate)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    session.planMode = true
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-plan'))
    expect(result.behavior).toBe('allow')
    expect(session.pending.size).toBe(0)
  })

  it('dontAsk mode: Write inside ownDir is DENIED (restrictive posture unchanged)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'dontAsk', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-dontask'))
    expect(result.behavior).toBe('deny')
    expect(session.pending.size).toBe(0)
  })

  it('acceptEdits mode: Write inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'acceptEdits', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-accept'))
    expect(result.behavior).toBe('allow')
    expect(session.pending.size).toBe(0)
  })

  it('acceptEdits mode: Write inside claudeDir still prompts (write isolation)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'acceptEdits', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(claude, 'existing.md'), content: 'x' }, ctx('tu-accept-claude'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('bypassPermissions mode: Write inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'bypassPermissions', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-bypass'))
    expect(result.behavior).toBe('allow')
    expect(session.pending.size).toBe(0)
  })

  it('no memoryRoots (claude session): out-of-cwd Write behavior is unchanged (prompts)', async () => {
    const { own, outside } = await memoryLayout()
    const session = makeFakeSession({ provider: 'test', permissionMode: 'default', cwd: outside })
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-claude-session'))
    expect(session.pending.size).toBe(1)
  })

  // Decision-integrity pin: a relative file_path must be judged against the
  // SESSION cwd (the base the tool writes against), never process.cwd(). Both
  // tests chdir so process.cwd() (base) deliberately differs from session.cwd
  // (base/proj), then restore in finally.
  it('relative file_path is judged against session.cwd, not process.cwd() (prompts when the session anchor escapes own)', async () => {
    const { base, own, claude } = await memoryLayout()
    const proj = join(base, 'proj')
    await mkdir(proj)
    const session = nativeSession({ own, claude }, 'default', proj)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const prevCwd = process.cwd()
    process.chdir(base)
    try {
      // From process.cwd() (base) this forward relative path resolves INSIDE
      // own — the old bare-resolve code would exempt it. From the session cwd
      // (proj) it lands in proj/own, outside own, so it must prompt.
      canUseTool('Write', { file_path: 'own/existing.md', content: 'x' }, ctx('tu-rel-escape'))
      await vi.waitFor(() => expect(session.pending.size).toBe(1))
    } finally {
      process.chdir(prevCwd)
    }
  })

  it('relative file_path that reaches own from session.cwd is allowed', async () => {
    const { base, own, claude } = await memoryLayout()
    const proj = join(base, 'proj')
    await mkdir(proj)
    const session = nativeSession({ own, claude }, 'default', proj)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const prevCwd = process.cwd()
    process.chdir(base)
    try {
      // '../own/existing.md' from proj resolves into own; from process.cwd()
      // (base) it would resolve outside own — so allowing proves the exemption
      // anchored at session.cwd, not process.cwd().
      const rel = relative(proj, join(own, 'existing.md'))
      const input = { file_path: rel, content: 'x' }
      const result = await canUseTool('Write', input, ctx('tu-rel-own'))
      expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-rel-own' })
      expect(session.pending.size).toBe(0)
    } finally {
      process.chdir(prevCwd)
    }
  })

  // §5.4 posture: the exemption is justified by the user's explicit opt-in via
  // the auto-memory switch, and by the core's realpath-validated resolve. Either
  // missing → the normal permission chain runs (no silent allowance).
  it('disabled auto-memory: Write inside ownDir prompts (no exemption)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside, { autoMemoryEnabled: false })
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-disabled'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('disabled auto-memory: Read inside ownDir prompts too (whole exemption gated)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside, { autoMemoryEnabled: false })
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Read', { file_path: join(own, 'existing.md') }, ctx('tu-disabled-read'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('core roots not settled (getAutoMemoryRoots null): Write inside ownDir prompts', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    // A rejected override never settles the seed — the broker must not exempt
    // against the lexical roots the core refused.
    session.handle.getAutoMemoryRoots = () => null
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-unsettled'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('sensitive file under the own root (.git/config) still prompts by default', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, '.git', 'config'), content: 'x' }, ctx('tu-sensitive'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('sensitive basename under the own root (.bashrc) still prompts by default', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, '.bashrc'), content: 'x' }, ctx('tu-sensitive-basename'))
    await vi.waitFor(() => expect(session.pending.size).toBe(1))
  })

  it('allowSensitivePathEdits opt-in: a sensitive file under the own root is exempt', async () => {
    __setConfigForTest({ allowSensitivePathEdits: true })
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, claude }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, '.git', 'config'), content: 'x' }, ctx('tu-sensitive-optin'))
    expect(result.behavior).toBe('allow')
    expect(session.pending.size).toBe(0)
  })
})
