import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PermissionBroker, isQuestionResult, type BrokerPermissionResult } from './permission-broker.js'
import { firstPartyReadOnlyTools } from './permission-policy.js'
import type { PermissionSandboxFacts } from '../shared/sandbox-escalation.js'
import { APPROVAL_ANSWER, type PermissionApproval } from '../shared/permission-request.js'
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
import { type Session, type SessionCapabilityState, type PendingPermission } from './session-types.js'
import { SESSION_META_KEYS, type SessionMeta, type SessionMetaLive } from './session-meta.js'
import { makeTestSession } from './__test-utils__/session.js'
import { __setConfigForTest } from './config.js'

// The auto-mode classifier is stubbed so a test can assert which model the
// broker asks it to run on (the injected aux-fallback resolver) without an
// API call. Nothing else in this file exercises the classifier.
vi.mock('./auto-classifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auto-classifier.js')>()),
  classifyToolAction: vi.fn(async () => ({ allow: true, reason: 'mocked' })),
}))

// 鈹€鈹€鈹€ Helpers 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

type FakeSessionOverrides = Partial<SessionMeta> & {
  meta?: Partial<SessionMeta>
  capabilities?: Partial<SessionCapabilityState>
}

function makeFakeSession(overrides: FakeSessionOverrides = {}): Session {
  const { meta: metaOverrides, capabilities: capabilityOverrides, ...rest } = overrides
  const meta: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rest)) {
    if ((SESSION_META_KEYS as readonly string[]).includes(key)) meta[key] = value
  }
  if (metaOverrides) Object.assign(meta, metaOverrides)
  return makeTestSession({
    meta: meta as Partial<SessionMetaLive>,
    capabilities: capabilityOverrides,
  })
}

type ToolPermissionPending = Extract<PendingPermission, { kind: 'permission' }>
type QuestionPermissionPending = Extract<PendingPermission, { kind: 'question'; origin?: undefined }>

function makeToolPermission(overrides: Partial<ToolPermissionPending> = {}): ToolPermissionPending {
  const ac = new AbortController()
  const base: ToolPermissionPending = {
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
    resolve: vi.fn() as ToolPermissionPending['resolve'],
    signal: ac.signal,
    abortHandler: vi.fn(),
  }
  return { ...base, ...overrides }
}

function makeQuestionPermission(overrides: Partial<QuestionPermissionPending> = {}): QuestionPermissionPending {
  const ac = new AbortController()
  const base: QuestionPermissionPending = {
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
    resolve: vi.fn() as QuestionPermissionPending['resolve'],
    signal: ac.signal,
    abortHandler: vi.fn(),
  }
  return { ...base, ...overrides }
}

// 鈹€鈹€鈹€ Tests 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('PermissionBroker', () => {
  let broker: PermissionBroker

  beforeEach(() => {
    vi.useFakeTimers()
    // The constructor's legacy CLI-steering probe is ignored in soft plan
    // mode, but keep passing it to prove the parameter stays inert.
    broker = new PermissionBroker(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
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

      session.meta.permissionMode = 'dontAsk'
      const bypassed = await canUseTool('Write', input, { ...options, permissionMode: 'bypassPermissions' })
      expect(bypassed.behavior).toBe('allow')

      session.meta.permissionMode = 'default'
      const accepted = await canUseTool('Write', input, { ...options, permissionMode: 'acceptEdits' })
      expect(accepted.behavior).toBe('allow')
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].toolName).toBe('Write')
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
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(1)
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
      expect(broker.pendingOf(session).size).toBe(1)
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
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].toolName).toBe('Write')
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
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].toolName).toBe('Bash')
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
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(2)
    })

    it('still raises a plan review for SubmitPlan in acceptEdits mode', () => {
      const session = makeFakeSession({ permissionMode: 'acceptEdits' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('SubmitPlan', { plan: '# do the thing' }, {
        toolUseID: 'tu-1',
        requestId: 'req-tu-1',
        signal: new AbortController().signal,
        title: 'Plan',
        displayName: 'SubmitPlan',
        description: '',
        suggestions: [],
      })
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].toolName).toBe('SubmitPlan')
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
      const pending = Array.from(broker.pendingOf(session).values())[0]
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
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('auto auto-allows AttachmentRead without consulting the classifier', async () => {
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()
      const session = makeFakeSession({ permissionMode: 'auto' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('AttachmentRead', { id: 'upload-1' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('dontAsk auto-allows the Skill tool (a skill load is read-only)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Skill', { skill: 'demo' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk auto-allows the LS tool (a directory listing is read-only)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('LS', { path: '.' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk auto-allows the native StructuredOutput capture tool', async () => {
      // The terminal capture records the run's answer — no filesystem
      // mutation — so a structured run (nested or one-shot) can finish under
      // CI lockdown. Inert for claude: no such tool exists there.
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('StructuredOutput', { result: 'x' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('auto auto-allows team_* control tools without consulting the classifier', async () => {
      // Agent Team tools only coordinate the host-side team store/sessions;
      // like Task* they are safe in auto mode and never open a dialog.
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()
      const session = makeFakeSession({ permissionMode: 'auto' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      for (const toolName of [
        'team_spawn', 'team_member_update', 'team_list_agents', 'team_send_message',
        'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'team_report',
        'team_shutdown_response', 'team_wait', 'team_permission_request',
      ]) {
        const result = await canUseTool(toolName, {}, ctx())
        expect(result).toMatchObject({ behavior: 'allow' })
      }
      expect(broker.pendingOf(session).size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('does not auto-allow team_remove_member in auto or default mode', async () => {
      // Destructive member removal must pass through the normal permission
      // gate: the classifier in auto mode, a user dialog in default mode.
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()

      const autoSession = makeFakeSession({ permissionMode: 'auto' })
      const autoCanUseTool = broker.buildCanUseTool(autoSession, vi.fn())
      const autoResult = await autoCanUseTool('team_remove_member', { member: 'worker' }, ctx())
      expect(mockClassify).toHaveBeenCalledWith(expect.objectContaining({
        toolName: 'team_remove_member',
      }))
      expect(autoResult).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(autoSession).size).toBe(0)

      const defaultSession = makeFakeSession({ permissionMode: 'default' })
      const defaultCanUseTool = broker.buildCanUseTool(defaultSession, vi.fn())
      void defaultCanUseTool('team_remove_member', { member: 'worker' }, ctx('tu-remove'))
      expect(broker.pendingOf(defaultSession).size).toBe(1)
      expect(Array.from(broker.pendingOf(defaultSession).values())[0].toolName).toBe('team_remove_member')
    })

    it('does not auto-allow team_disband in auto or default mode', async () => {
      // Disbanding deletes every teammate and the team's data: it must pass
      // through the normal gate (classifier in auto mode, dialog in default).
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()

      const autoSession = makeFakeSession({ permissionMode: 'auto' })
      const autoCanUseTool = broker.buildCanUseTool(autoSession, vi.fn())
      const autoResult = await autoCanUseTool('team_disband', { confirm: true }, ctx())
      expect(mockClassify).toHaveBeenCalledWith(expect.objectContaining({
        toolName: 'team_disband',
      }))
      expect(autoResult).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(autoSession).size).toBe(0)

      const defaultSession = makeFakeSession({ permissionMode: 'default' })
      const defaultCanUseTool = broker.buildCanUseTool(defaultSession, vi.fn())
      void defaultCanUseTool('team_disband', { confirm: true }, ctx('tu-disband'))
      expect(broker.pendingOf(defaultSession).size).toBe(1)
      expect(Array.from(broker.pendingOf(defaultSession).values())[0].toolName).toBe('team_disband')
    })

    it('auto auto-allows the LS tool without consulting the classifier', async () => {
      const { classifyToolAction } = await import('./auto-classifier.js')
      const mockClassify = vi.mocked(classifyToolAction)
      mockClassify.mockClear()
      const session = makeFakeSession({ permissionMode: 'auto' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('LS', { path: '.' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
      expect(mockClassify).not.toHaveBeenCalled()
    })

    it('dontAsk auto-allows read-only Bash commands', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Bash', { command: 'git status' }, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk auto-allows read-only first-party tools (permission seam)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('mcp__git-tools__git_status', {}, ctx())
      expect(result).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk still auto-DENIES first-party write tools (permission seam)', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('mcp__git-tools__git_commit', { message: 'x' }, ctx())
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk auto-DENIES edits without prompting', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Write', { file_path: 'a', content: 'x' }, ctx())
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      // No prompt was raised — it's an immediate deny, not a pending request.
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk auto-DENIES write Bash commands without prompting', async () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool('Bash', { command: 'rm x' }, ctx())
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('dontAsk still raises a plan review for SubmitPlan (ordering preserved)', () => {
      const session = makeFakeSession({ permissionMode: 'dontAsk' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      canUseTool('SubmitPlan', { plan: '# p' }, ctx())
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].toolName).toBe('SubmitPlan')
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

      expect(broker.pendingOf(session).size).toBe(1)
      const pending = Array.from(broker.pendingOf(session).values())[0]
      expect(pending.kind).toBe('permission')
      expect(pending.toolName).toBe('Bash')
    })

    it('default mode auto-allows read-only built-in and registry tools without prompting', async () => {
      const session = makeFakeSession({ permissionMode: 'default' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      for (const [name, input] of [
        ['Read', { file_path: 'a.txt' }],
        ['AttachmentRead', { id: 'upload-1' }],
        ['Grep', { pattern: 'x' }],
        ['Glob', { pattern: '*' }],
        ['LS', { path: '.' }],
        ['NotebookRead', { notebook_path: 'a.ipynb' }],
        ['Skill', { skill: 'demo' }],
        ['StructuredOutput', { result: 'ok' }],
        ['mcp__git-tools__git_status', {}],
      ] as const) {
        const result = await canUseTool(name, input, ctx('tu-default-readonly'))
        expect(result, name).toMatchObject({ behavior: 'allow' })
      }
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('default mode still prompts for writes, commands, network, unknown and MCP tools', () => {
      for (const [name, input] of [
        ['Write', { file_path: 'a.txt', content: 'x' }],
        ['Edit', { file_path: 'a.txt', old_string: 'x', new_string: 'y' }],
        ['Bash', { command: 'echo hi' }],
        ['WebFetch', { url: 'https://example.com' }],
        ['WebSearch', { query: 'x' }],
        ['unknown-tool', { x: 1 }],
        ['mcp__external__read', { query: 'x' }],
      ] as const) {
        const session = makeFakeSession({ permissionMode: 'default' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        void canUseTool(name, input, { ...ctx('tu-default-prompt'), readOnlyHint: true })
        expect(broker.pendingOf(session).size, name).toBe(1)
      }
    })

    it('broadcasts permission request to subscribers', () => {
      const session = makeFakeSession()
      const received: unknown[] = []
      const subId = 'sub-1'
      session.runtime.channels.permissionSubscribers.set(subId, {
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

      expect(broker.pendingOf(session).size).toBe(1)
      const pending = Array.from(broker.pendingOf(session).values())[0]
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

      expect(broker.pendingOf(session).size).toBe(1)
      const pending = Array.from(broker.pendingOf(session).values())[0]
      expect(pending.kind).toBe('question')

      vi.advanceTimersByTime(5001)

      expect(broker.pendingOf(session).size).toBe(1)
      broker.answerQuestion(session, pending.id, ['Red'])

      const result = await promise
      expect(result.behavior).toBe('deny')
      if (result.behavior === 'deny') {
        expect(result.message).toContain('Color?')
        expect(result.message).toContain('Red')
      }
      expect(broker.pendingOf(session).size).toBe(0)
    })

    // The two interceptors sit BEFORE the bypassPermissions auto-allow, so
    // even a full-bypass session parks a pending dialog. The native provider
    // mirrors this ordering via shared/interactive-tools.ts (pinned below).
    it.each(['AskUserQuestion', 'SubmitPlan'] as const)(
      'still parks a dialog for %s under bypassPermissions',
      async (toolName) => {
        const session = makeFakeSession({
          permissionMode: 'bypassPermissions',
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
        expect(broker.pendingOf(session).size).toBe(1)
        const pending = Array.from(broker.pendingOf(session).values())[0]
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
        expect(broker.pendingOf(session).size, `${toolName} must park a request under bypass`).toBe(1)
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
      const pending = Array.from(broker.pendingOf(session).values())[0]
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
      const pending = Array.from(broker.pendingOf(session).values())[0]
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
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(1)

      // Advance well past any former default timeout — should still be pending
      vi.advanceTimersByTime(10 * 60 * 1000)

      expect(broker.pendingOf(session).size).toBe(1)

      // Resolve manually via decide
      const pendingId = Array.from(broker.pendingOf(session).keys())[0]
      broker.decide(session, pendingId, { behavior: 'allow' })
      const result = await promise
      expect(result.behavior).toBe('allow')
      expect(broker.pendingOf(session).size).toBe(0)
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
      expect(broker.pendingOf(session).size).toBe(0)
    })
  })

  // ─── plan review ─────────────────────────────────────────────────
  //
  // A plan review is not a permission: SubmitPlan always parks a
  // `plan-review` pending settled by resolvePlanReview (approve/revise/dismiss).
  // It must reach the user even under bypassPermissions.

  describe('soft plan review', () => {
    const ctx = () => ({
      toolUseID: 'tu-plan',
      requestId: 'req-tu-plan',
      signal: new AbortController().signal,
      title: '',
      displayName: 'SubmitPlan',
      description: '',
      suggestions: [],
    })

    it('denies a plan without a markdown heading before creating a pending', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      await expect(canUseTool('SubmitPlan', { plan: 'do the thing' }, ctx())).resolves.toMatchObject({
        behavior: 'deny',
        interrupt: false,
      })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('parks a plan-review (not a permission) for a valid plan', async () => {
      const session = makeFakeSession({ permissionMode: 'bypassPermissions' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('SubmitPlan', { plan: '# Plan\n\n1. Do it' }, ctx())
      expect(broker.pendingOf(session).size).toBe(1)
      const pending = Array.from(broker.pendingOf(session).values())[0]
      expect(pending.kind).toBe('plan-review')
      expect(pending.toolName).toBe('SubmitPlan')
      expect('suggestions' in pending).toBe(false)
    })

    it('does not restrict Edit (plan review is not a permission gate)', async () => {
      const session = makeFakeSession({ permissionMode: 'default' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('Edit', { file_path: '/work/app/x.ts' }, ctx())
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].kind).toBe('permission')
    })

    it('does not restrict mutating Bash', async () => {
      const session = makeFakeSession({ permissionMode: 'default' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('Bash', { command: 'rm -rf x' }, ctx())
      expect(broker.pendingOf(session).size).toBe(1)
      expect(Array.from(broker.pendingOf(session).values())[0].kind).toBe('permission')
    })

    it('approve resolves allow with the plan echoed back', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('SubmitPlan', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(broker.pendingOf(session).keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'approve' })
      await promise
      expect(result).toMatchObject({ behavior: 'allow', updatedInput: { plan: '# Plan' } })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('approve attaches reviewer annotations to the resolved tool input', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('SubmitPlan', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(broker.pendingOf(session).keys())[0]
      broker.resolvePlanReview(session, pid, {
        action: 'approve',
        annotations: [{ blockIndex: 1, quote: 'tighten approval', comment: 'add tests first' }],
      })
      await promise
      expect(result).toMatchObject({
        behavior: 'allow',
        updatedInput: {
          plan: '# Plan',
          reviewAnnotations: [{ quote: 'tighten approval', comment: 'add tests first' }],
        },
      })
    })

    it('revise with empty feedback sends a generic revision message without interrupting', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('SubmitPlan', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(broker.pendingOf(session).keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'revise', feedback: '   ' })
      await promise
      expect(result).toMatchObject({ behavior: 'deny', interrupt: false })
      expect((result as { message?: string } | null)?.message).toBe(
        'Plan revision requested: revise the plan and present it again.',
      )
    })

    it('revise forwards the feedback text', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('SubmitPlan', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(broker.pendingOf(session).keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'revise', feedback: 'add tests' })
      await promise
      expect((result as { message?: string } | null)?.message).toBe('Plan revision requested: add tests')
    })

    it('dismiss interrupts the turn so the user can reply directly', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      let result: BrokerPermissionResult | null = null
      const promise = canUseTool('SubmitPlan', { plan: '# Plan' }, ctx())
      void promise.then((r) => { result = r })
      await Promise.resolve()
      const pid = Array.from(broker.pendingOf(session).keys())[0]
      broker.resolvePlanReview(session, pid, { action: 'dismiss' })
      await promise
      expect(result).toMatchObject({ behavior: 'deny', interrupt: true })
    })

    it('rejects using the permission decide path on a plan review', async () => {
      const session = makeFakeSession()
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      void canUseTool('SubmitPlan', { plan: '# Plan' }, ctx())
      const pid = Array.from(broker.pendingOf(session).keys())[0]
      expect(() => broker.decide(session, pid, { behavior: 'allow' })).toThrow()
    })
  })

  // 鈹€鈹€鈹€ decide 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('decide', () => {
    it('resolves a pending permission with allow', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      broker.pendingOf(session).set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'allow' })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'allow',
        updatedInput: pending.kind === 'permission' ? pending.input : undefined,
      }))
      expect(broker.pendingOf(session).has(pending.id)).toBe(false)
    })

    it('resolves a pending permission with deny', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      broker.pendingOf(session).set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'deny', message: 'nope' })

      expect(pending.resolve).toHaveBeenCalledWith(expect.objectContaining({
        behavior: 'deny',
        message: 'nope',
        interrupt: false,
      }))
      expect(broker.pendingOf(session).has(pending.id)).toBe(false)
    })

    it('resolves a pending permission with deny + interrupt:true when requested', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      broker.pendingOf(session).set(pending.id, pending)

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
      broker.pendingOf(session).set(pending.id, pending)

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
      broker.pendingOf(session).set(pending.id, pending)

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
      broker.pendingOf(session).set(pending.id, pending)
      expect(() => broker.decide(session, pending.id, { behavior: 'allow' })).toThrow('interactive question')
    })

    it('resolves pending on decide', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      broker.pendingOf(session).set(pending.id, pending)

      broker.decide(session, pending.id, { behavior: 'allow' })

      expect(pending.resolve).toHaveBeenCalled()
    })

    // ─── allowedPrompts verification ───
    // SubmitPlan's tool_use input may carry `allowedPrompts` (legacy plan
    // approvals rendered it as "On approval, allow:"). Soft plan review no
    // longer creates a permission pending, but decide() must still echo any
    // legacy pending's input unchanged and must NOT derive updatedPermissions
    // from allowedPrompts.
    it('SubmitPlan approval: echoes allowedPrompts in updatedInput but does NOT derive updatedPermissions', () => {
      const session = makeFakeSession()
      const allowedPrompts = [
        { tool: 'Bash', prompt: 'run tests' },
        { tool: 'Bash', prompt: 'install dependencies' },
      ]
      const pending = makeToolPermission({
        id: 'perm-plan',
        toolName: 'SubmitPlan',
        input: { plan: 'do the thing', allowedPrompts },
        title: 'Plan ready',
        displayName: 'SubmitPlan',
        description: '',
        suggestions: [],
        toolUseID: 'tu-plan',
      })
      broker.pendingOf(session).set(pending.id, pending)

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
      broker.pendingOf(session).set(pending.id, pending)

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
      broker.pendingOf(session).set(pending.id, pending)

      broker.answerQuestion(session, pending.id, ['A', null])

      const msg = (pending.resolve as ReturnType<typeof vi.fn>).mock.calls[0][0].message
      const parsed = JSON.parse(msg)
      expect(parsed.answers[0].answer).toBe('A')
      expect(parsed.answers[1].answer).toBeNull()
    })

    it('throws 400 for non-question pending', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      broker.pendingOf(session).set(pending.id, pending)
      expect(() => broker.answerQuestion(session, pending.id, ['yes'])).toThrow('not an interactive question')
    })
  })

  describe('clarifyQuestion', () => {
    it('resolves with free-form context and broadcasts a clarified marker', async () => {
      const session = makeFakeSession()
      const pending = makeQuestionPermission()
      broker.pendingOf(session).set(pending.id, pending)
      const subscription = broker.subscribePermissions(session)
      const nextEvent = subscription.iterable[Symbol.asyncIterator]().next()

      broker.clarifyQuestion(session, pending.id, '  Why do you recommend red?  ')

      expect(broker.pendingOf(session).has(pending.id)).toBe(false)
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
      broker.pendingOf(session).set(pending.id, pending)
      expect(() => broker.clarifyQuestion(session, pending.id, feedback)).toThrow()
      expect(broker.pendingOf(session).has(pending.id)).toBe(true)
    })

    it('rejects non-question pending requests', () => {
      const session = makeFakeSession()
      const pending = makeToolPermission()
      broker.pendingOf(session).set(pending.id, pending)
      expect(() => broker.clarifyQuestion(session, pending.id, 'explain')).toThrow('not an interactive question')
    })
  })

  // 鈹€鈹€鈹€ denyAll 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  describe('denyAll', () => {
    it('denies all pending permissions', () => {
      const session = makeFakeSession()
      const p1 = makeToolPermission({ id: 'p1' })
      const p2 = makeToolPermission({ id: 'p2' })
      broker.pendingOf(session).set('p1', p1)
      broker.pendingOf(session).set('p2', p2)

      broker.denyAll(session)

      expect(p1.resolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'deny', message: 'session closed' }))
      expect(p2.resolve).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'deny', message: 'session closed' }))
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('resolves all pending on denyAll', () => {
      const session = makeFakeSession()
      const p = makeToolPermission()
      broker.pendingOf(session).set('p1', p)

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
      broker.pendingOf(session).set('p1', p1)
      broker.pendingOf(session).set('q1', q1)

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
      broker.pendingOf(session).set('p1', p)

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
      expect(session.runtime.channels.permissionSubscribers.size).toBe(1)
      unsubscribe()
      expect(session.runtime.channels.permissionSubscribers.size).toBe(0)
    })
  })

  // ─── plugin approval (plugin API 2.5) ─────────────────────────────

  describe('requestApproval', () => {
    const approval = (overrides: Partial<PermissionApproval> = {}): PermissionApproval => ({
      title: { en: 'Allow control of Notepad?', zh: '允许控制记事本？' },
      detail: 'Read, capture, and control this application.',
      warning: 'The assistant can operate this app in the background.',
      subject: { name: 'Notepad', detail: 'C:\\Windows\\notepad.exe' },
      remember: true,
      ...overrides,
    })

    function start(session: Session, request = approval(), signal = new AbortController().signal) {
      const globalRequests: unknown[] = []
      const pendingChanged = vi.fn()
      const promise = broker.requestApproval(
        session,
        request,
        { signal, toolName: 'plugin:dev.example.computer-use', toolUseID: 'call-1' },
        (_s, snapshot) => globalRequests.push(snapshot),
        pendingChanged,
      )
      return { promise, globalRequests, pendingChanged }
    }

    it('parks a question pending carrying the approval metadata and broadcasts it', () => {
      const session = makeFakeSession()
      const { promise, globalRequests, pendingChanged } = start(session)
      const subscription = broker.subscribePermissions(session)

      expect(broker.pendingOf(session).size).toBe(1)
      const snapshot = broker.listPending(session)[0]
      expect(snapshot).toEqual({
        kind: 'question',
        id: snapshot.id,
        toolName: 'plugin:dev.example.computer-use',
        questions: [],
        approval: approval(),
        origin: 'plugin',
        toolUseID: 'call-1',
        createdAt: expect.any(Number),
      })
      expect(globalRequests).toEqual([snapshot])
      expect(pendingChanged).toHaveBeenCalledTimes(1)
      expect(subscription.snapshot).toEqual([snapshot])
      expect(promise).toBeInstanceOf(Promise)
      subscription.unsubscribe()
    })

    it.each([
      [APPROVAL_ANSWER.allowSession, { outcome: 'approved', remember: false }],
      [APPROVAL_ANSWER.allowAlways, { outcome: 'approved', remember: true }],
      [APPROVAL_ANSWER.deny, { outcome: 'denied', remember: false }],
      [APPROVAL_ANSWER.denyAlways, { outcome: 'denied', remember: true }],
    ] as const)('maps the %s answer to %j', async (answer, expected) => {
      const session = makeFakeSession()
      const { promise } = start(session)
      const pending = Array.from(broker.pendingOf(session).values())[0]

      broker.answerQuestion(session, pending.id, [answer])

      await expect(promise).resolves.toEqual(expected)
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it.each([
      ['free text', ['Allow always']],
      ['two selections', [APPROVAL_ANSWER.allowSession, APPROVAL_ANSWER.deny]],
      ['a skipped answer', [null]],
      ['an array selection', [[APPROVAL_ANSWER.allowSession]]],
      ['an unknown token', ['yes']],
      ['no answers', []],
    ] as const)('fails closed as cancelled for %s', async (_label, answers) => {
      const session = makeFakeSession()
      const { promise } = start(session)
      const pending = Array.from(broker.pendingOf(session).values())[0]

      broker.answerQuestion(session, pending.id, answers as never)

      await expect(promise).resolves.toEqual({ outcome: 'cancelled' })
    })

    it('rejects always tokens when remember was not offered', async () => {
      const session = makeFakeSession()
      const { promise } = start(session, approval({ remember: false }))
      const pending = Array.from(broker.pendingOf(session).values())[0]

      broker.answerQuestion(session, pending.id, [APPROVAL_ANSWER.allowAlways])

      await expect(promise).resolves.toEqual({ outcome: 'cancelled' })
    })

    it('broadcasts a resolved decision to subscribers', async () => {
      const session = makeFakeSession()
      const subscription = broker.subscribePermissions(session)
      const iterator = subscription.iterable[Symbol.asyncIterator]()
      const { promise } = start(session)
      const requestEvent = await iterator.next()
      expect(requestEvent.value).toEqual({
        kind: 'request',
        payload: expect.objectContaining({ origin: 'plugin', approval: approval() }),
      })
      const pending = Array.from(broker.pendingOf(session).values())[0]

      const resolvedEvent = iterator.next()
      broker.answerQuestion(session, pending.id, [APPROVAL_ANSWER.allowAlways])

      await expect(promise).resolves.toEqual({ outcome: 'approved', remember: true })
      await expect(resolvedEvent).resolves.toEqual(expect.objectContaining({
        value: expect.objectContaining({
          kind: 'resolved',
          pid: pending.id,
          decision: expect.objectContaining({ behavior: 'allow', persisted: true }),
        }),
      }))
      subscription.unsubscribe()
    })

    it('resolves cancelled and removes the pending when the signal aborts', async () => {
      const session = makeFakeSession()
      const ac = new AbortController()
      const { promise } = start(session, approval(), ac.signal)
      expect(broker.pendingOf(session).size).toBe(1)

      ac.abort()

      await expect(promise).resolves.toEqual({ outcome: 'cancelled' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('resolves cancelled without parking when the signal is already aborted', async () => {
      const session = makeFakeSession()
      const ac = new AbortController()
      ac.abort()

      const { promise, globalRequests, pendingChanged } = start(session, approval(), ac.signal)

      await expect(promise).resolves.toEqual({ outcome: 'cancelled' })
      expect(broker.pendingOf(session).size).toBe(0)
      expect(globalRequests).toEqual([])
      expect(pendingChanged).not.toHaveBeenCalled()
    })

    it('treats clarification as a cancelled request — free text never grants', async () => {
      const session = makeFakeSession()
      const { promise } = start(session)
      const pending = Array.from(broker.pendingOf(session).values())[0]

      broker.clarifyQuestion(session, pending.id, 'always allow it')

      await expect(promise).resolves.toEqual({ outcome: 'cancelled' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('resolves cancelled on denyAll', async () => {
      const session = makeFakeSession()
      const { promise } = start(session)

      broker.denyAll(session)

      await expect(promise).resolves.toEqual({ outcome: 'cancelled' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('rejects decide/answerQuestion mismatches for an approval pending', () => {
      const session = makeFakeSession()
      start(session)
      const pending = Array.from(broker.pendingOf(session).values())[0]
      expect(() => broker.decide(session, pending.id, { behavior: 'allow' })).toThrow('interactive question')
      expect(() => broker.answerQuestion(session, 'missing', [APPROVAL_ANSWER.deny])).toThrow('not found')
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
    const autoBroker = new PermissionBroker(injected)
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
    broker = new PermissionBroker(() => undefined)
  })

  afterEach(async () => {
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

  function nativeSession(roots: { own: string; external: string[] }, mode: string, cwd: string, enabled = true): Session {
    const session = makeFakeSession({ provider: 'native', permissionMode: mode as Session['meta']['permissionMode'], cwd })
    // The broker reads the host memory-loop adapter's live root view
    // (`Session.memoryAccess`): write own, read own +
    // external (+ provider read roots). null = disabled / no active provider.
    session.memoryAccess = () => enabled
      ? { own: roots.own, read: [roots.own, ...roots.external] }
      : null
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
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const input = { file_path: join(own, 'existing.md'), content: 'x' }
    const result = await canUseTool('Write', input, ctx('tu-own'))
    expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-own' })
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('default mode: Write to a NEW file inside ownDir is allowed (first-time save)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'new.md'), content: 'x' }, ctx('tu-new'))
    expect(result.behavior).toBe('allow')
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('default mode: Write inside claudeDir still prompts (write isolation)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(claude, 'existing.md'), content: 'x' }, ctx('tu-claude'))
    // The realpath exemption checks are async, so the pending request lands
    // after they resolve — wait for it rather than reading synchronously.
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
    expect(Array.from(broker.pendingOf(session).values())[0].toolName).toBe('Write')
  })

  it('default mode: Write outside cwd and both roots still prompts', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(outside, 'elsewhere.md'), content: 'x' }, ctx('tu-out'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })

  it('default mode: Read inside claudeDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const input = { file_path: join(claude, 'existing.md') }
    const result = await canUseTool('Read', input, ctx('tu-read'))
    expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-read' })
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('default mode: Read inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Read', { file_path: join(own, 'existing.md') }, ctx('tu-read-own'))
    expect(result.behavior).toBe('allow')
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('default mode: Write inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-plan'))
    expect(result.behavior).toBe('allow')
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('dontAsk mode: Write inside ownDir is DENIED (restrictive posture unchanged)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'dontAsk', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-dontask'))
    expect(result.behavior).toBe('deny')
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('acceptEdits mode: Write inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'acceptEdits', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-accept'))
    expect(result.behavior).toBe('allow')
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('acceptEdits mode: Write inside claudeDir still prompts (write isolation)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'acceptEdits', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(claude, 'existing.md'), content: 'x' }, ctx('tu-accept-claude'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })

  it('bypassPermissions mode: Write inside ownDir is allowed', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'bypassPermissions', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-bypass'))
    expect(result.behavior).toBe('allow')
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('no memoryAccess (provider disabled): out-of-cwd Write behavior is unchanged (prompts)', async () => {
    const { own, outside } = await memoryLayout()
    const session = makeFakeSession({ provider: 'test', permissionMode: 'default', cwd: outside })
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-claude-session'))
    expect(broker.pendingOf(session).size).toBe(1)
  })

  // Decision-integrity pin: a relative file_path must be judged against the
  // SESSION cwd (the base the tool writes against), never process.cwd(). Both
  // tests chdir so process.cwd() (base) deliberately differs from session.cwd
  // (base/proj), then restore in finally.
  it('relative file_path is judged against session.cwd, not process.cwd() (prompts when the session anchor escapes own)', async () => {
    const { base, own, claude } = await memoryLayout()
    const proj = join(base, 'proj')
    await mkdir(proj)
    const session = nativeSession({ own, external: [claude] }, 'default', proj)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const prevCwd = process.cwd()
    process.chdir(base)
    try {
      // From process.cwd() (base) this forward relative path resolves INSIDE
      // own — the old bare-resolve code would exempt it. From the session cwd
      // (proj) it lands in proj/own, outside own, so it must prompt.
      canUseTool('Write', { file_path: 'own/existing.md', content: 'x' }, ctx('tu-rel-escape'))
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
    } finally {
      process.chdir(prevCwd)
    }
  })

  it('relative file_path that reaches own from session.cwd is allowed', async () => {
    const { base, own, claude } = await memoryLayout()
    const proj = join(base, 'proj')
    await mkdir(proj)
    const session = nativeSession({ own, external: [claude] }, 'default', proj)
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
      expect(broker.pendingOf(session).size).toBe(0)
    } finally {
      process.chdir(prevCwd)
    }
  })

  // §5.4 posture: the exemption is justified by the user's explicit opt-in via
  // the auto-memory switch, and by the core's realpath-validated resolve. Either
  // missing → the normal permission chain runs (no silent allowance).
  it('disabled auto-memory: Write inside ownDir prompts (no exemption)', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside, false)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-disabled'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })

  it('disabled auto-memory: Read inside ownDir is still allowed by the read-only fast path', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside, false)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Read', { file_path: join(own, 'existing.md') }, ctx('tu-disabled-read'))
    expect(result).toMatchObject({ behavior: 'allow' })
    expect(broker.pendingOf(session).size).toBe(0)
  })

  it('no live memory roots (provider disabled / revoked): Write inside ownDir prompts', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside, false)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, 'existing.md'), content: 'x' }, ctx('tu-unsettled'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })

  it('provider readRoots (e.g. session logs): Read exempt, Write still prompts', async () => {
    const { base, own, outside } = await memoryLayout()
    const logs = join(base, 'native-sessions', 's1')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'session.v1.jsonl'), '{}\n')
    const session = makeFakeSession({ provider: 'native', permissionMode: 'default', cwd: outside })
    session.memoryAccess = () => ({ own, read: [own, logs] })
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const read = await canUseTool('Read', { file_path: join(logs, 'session.v1.jsonl') }, ctx('tu-log-read'))
    expect(read).toMatchObject({ behavior: 'allow' })
    canUseTool('Write', { file_path: join(logs, 'session.v1.jsonl'), content: 'x' }, ctx('tu-log-write'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })

  it('sensitive file under the own root (.git/config) still prompts by default', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, '.git', 'config'), content: 'x' }, ctx('tu-sensitive'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })

  it('sensitive basename under the own root (.bashrc) still prompts by default', async () => {
    const { own, claude, outside } = await memoryLayout()
    const session = nativeSession({ own, external: [claude] }, 'default', outside)
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    canUseTool('Write', { file_path: join(own, '.bashrc'), content: 'x' }, ctx('tu-sensitive-basename'))
    await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
  })
})

// ─── Ask-aware sandbox + one-shot escalation ───────────────────────────────

describe('Ask-aware sandbox', () => {
  const dirs: string[] = []
  let broker: PermissionBroker

  beforeEach(() => {
    broker = new PermissionBroker(() => undefined)
  })

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  async function sandboxLayout(): Promise<{ base: string; cwd: string; outside: string }> {
    const base = await mkdtemp(join(tmpdir(), 'broker-sandbox-'))
    dirs.push(base)
    const cwd = join(base, 'workspace')
    const outside = join(base, 'outside')
    await mkdir(cwd)
    await mkdir(outside)
    return { base, cwd, outside }
  }

  function facts(overrides: Partial<PermissionSandboxFacts> = {}): PermissionSandboxFacts {
    return {
      mode: 'workspace-write',
      backendAvailable: true,
      boundary: 'process',
      cwd: '/work',
      ...overrides,
    }
  }

  function ctx(toolUseID: string, sandboxFacts?: PermissionSandboxFacts, extra: Record<string, unknown> = {}) {
    return {
      toolUseID,
      requestId: `req-${toolUseID}`,
      signal: new AbortController().signal,
      title: 'Run tool',
      displayName: 'Tool',
      description: '',
      suggestions: [],
      ...extra,
      ...(sandboxFacts ? { sandboxFacts } : {}),
    }
  }

  const escalationInput = {
    sandbox_permissions: 'danger-full-access',
    justification: '  write a config file outside the workspace  ',
  }

  describe('process boundary', () => {
    it('auto-allows a confined shell call without a prompt when the backend is usable', async () => {
      const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const input = { command: 'ls', description: 'list files' }
      const result = await canUseTool('Bash', input, ctx('tu-proc-allow', facts()))
      expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-proc-allow' })
      expect(broker.pendingOf(session).size).toBe(0)

      // A blank justification alone counts as no escalation request; the
      // control field is stripped before the tool sees the input.
      const blank = { command: 'ls', justification: '   ' }
      const stripped = await canUseTool('Bash', blank, ctx('tu-proc-blank', facts()))
      expect(stripped).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'ls' },
        toolUseID: 'tu-proc-blank',
      })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('fails closed with SANDBOX_UNAVAILABLE when the backend is unavailable (no prompt, no escalation)', async () => {
      const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const unavailable = facts({
        backendAvailable: false,
        unavailableReason: 'no sandbox backend is available on this host',
      })
      const plain = await canUseTool('Bash', { command: 'ls' }, ctx('tu-proc-fail', unavailable))
      expect(plain.behavior).toBe('deny')
      expect(plain).toMatchObject({ interrupt: false })
      expect((plain as { message?: string }).message).toContain('SANDBOX_UNAVAILABLE')
      expect((plain as { message?: string }).message).toContain('no sandbox backend is available on this host')
      expect(broker.pendingOf(session).size).toBe(0)

      const escalated = await canUseTool(
        'Bash',
        { command: 'ls', ...escalationInput },
        ctx('tu-proc-fail-esc', unavailable),
      )
      expect(escalated.behavior).toBe('deny')
      expect((escalated as { message?: string }).message).toContain('SANDBOX_UNAVAILABLE')
      expect(broker.pendingOf(session).size).toBe(0)

      // Missing reason falls back to the default explanation.
      const defaulted = await canUseTool(
        'Bash',
        { command: 'ls' },
        ctx('tu-proc-fail-default', facts({ backendAvailable: false })),
      )
      expect((defaulted as { message?: string }).message).toBe(
        'SANDBOX_UNAVAILABLE: no sandbox backend is available on this host',
      )
    })

    it('valid escalation creates a one-shot pending (suppressAlwaysAllowRule) and approve grants without persisting', async () => {
      const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const input = { command: 'touch /outside/x', ...escalationInput }
      const suggestions = [{
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'touch /outside/x' }],
        behavior: 'allow' as const,
        destination: 'session' as const,
      }]
      const pendingPromise = canUseTool('Bash', input, ctx('tu-proc-esc', facts(), { suggestions }))
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))

      const snapshot = broker.listPending(session)[0]
      expect(snapshot).toMatchObject({
        kind: 'permission',
        toolName: 'Bash',
        input,
        sandboxEscalation: {
          requestedMode: 'danger-full-access',
          justification: 'write a config file outside the workspace',
        },
        suppressAlwaysAllowRule: true,
      })

      const pending = Array.from(broker.pendingOf(session).values())[0]
      broker.decide(session, pending.id, { behavior: 'allow', persistForSession: true })
      const result = await pendingPromise
      expect(result).toMatchObject({
        behavior: 'allow',
        toolUseID: 'tu-proc-esc',
        sandboxEscalation: { mode: 'danger-full-access' },
      })
      const allow = result as { updatedInput?: Record<string, unknown>; updatedPermissions?: unknown }
      expect(allow.updatedInput).toEqual({ command: 'touch /outside/x' })
      expect(allow.updatedInput).not.toHaveProperty('sandbox_permissions')
      expect(allow.updatedInput).not.toHaveProperty('justification')
      expect(allow.updatedPermissions).toBeUndefined()

      // A denied escalation resolves as a normal deny.
      const deniedPromise = canUseTool('Bash', input, ctx('tu-proc-esc-deny', facts()))
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
      const deniedPending = Array.from(broker.pendingOf(session).values())[0]
      broker.decide(session, deniedPending.id, { behavior: 'deny' })
      const denied = await deniedPromise
      expect(denied).toMatchObject({
        behavior: 'deny',
        message: 'User denied the tool request.',
        toolUseID: 'tu-proc-esc-deny',
      })
    })

    it('rejects malformed escalation fields without a pending', async () => {
      const cases: Array<{ input: Record<string, unknown>; message: string }> = [
        {
          input: { command: 'ls', sandbox_permissions: 'danger-full-access' },
          message: 'invalid escalation: sandbox_permissions requires a justification',
        },
        {
          input: { command: 'ls', sandbox_permissions: 'danger-full-access', justification: '   ' },
          message: 'invalid justification: expected a non-empty sentence',
        },
        {
          input: { command: 'ls', sandbox_permissions: 'danger-full-access', justification: 7 },
          message: 'invalid justification: expected a non-empty sentence',
        },
        {
          input: { command: 'ls', sandbox_permissions: 'workspace-write', justification: 'retry' },
          message: 'invalid sandbox_permissions: expected "danger-full-access"',
        },
        {
          input: { command: 'ls', sandbox_permissions: 'bypass', justification: 'retry' },
          message: 'invalid sandbox_permissions: expected "danger-full-access"',
        },
        {
          input: { command: 'ls', justification: 'no permissions field' },
          message: 'invalid escalation: justification is only valid together with sandbox_permissions',
        },
        {
          input: { command: 'ls', justification: 7 },
          message: 'invalid justification: expected a non-empty sentence',
        },
      ]
      for (const { input, message } of cases) {
        const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const result = await canUseTool('Bash', input, ctx('tu-invalid', facts()))
        expect(result.behavior, JSON.stringify(input)).toBe('deny')
        expect((result as { message?: string }).message, JSON.stringify(input)).toContain(message)
        expect(broker.pendingOf(session).size, JSON.stringify(input)).toBe(0)
      }
      // workspace-write is also called out as already in effect.
      const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const result = await canUseTool(
        'Bash',
        { command: 'ls', sandbox_permissions: 'workspace-write', justification: 'retry' },
        ctx('tu-workspace-write-enum', facts()),
      )
      expect((result as { message?: string }).message).toContain('workspace-write')
    })

    it('still auto-allows read-only tools with an unavailable backend or no sandbox facts', async () => {
      const unavailable = facts({ backendAvailable: false, boundary: 'none', unavailableReason: 'missing' })
      for (const sandboxFacts of [unavailable, undefined]) {
        const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const input = { file_path: 'a.txt', ...escalationInput }
        const result = await canUseTool('Read', input, ctx('tu-ro', sandboxFacts))
        expect(result).toMatchObject({ behavior: 'allow' })
        // Read is not escalation-capable, so same-named inputs are ordinary
        // input and pass through untouched (no escalation grant either).
        expect((result as { updatedInput?: Record<string, unknown> }).updatedInput).toEqual(input)
        expect(broker.pendingOf(session).size).toBe(0)
      }
    })
  })

  describe('write-fence boundary', () => {
    it('allows in-workspace non-sensitive writes and strips escalation fields', async () => {
      const { cwd } = await sandboxLayout()
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      const input = { file_path: join(cwd, 'x.txt'), content: 'hi' }
      const result = await canUseTool('Write', input, ctx('tu-fence-in', fenceFacts))
      expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-fence-in' })
      expect(broker.pendingOf(session).size).toBe(0)

      const withFields = { ...input, ...escalationInput }
      const strippedResult = await canUseTool('Write', withFields, ctx('tu-fence-in-fields', fenceFacts))
      expect(strippedResult).toEqual({
        behavior: 'allow',
        updatedInput: input,
        toolUseID: 'tu-fence-in-fields',
      })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('still allows in-workspace writes when the process backend is unavailable', async () => {
      const { cwd } = await sandboxLayout()
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd, backendAvailable: false, unavailableReason: 'missing' })
      const input = { file_path: join(cwd, 'x.txt'), content: 'hi' }
      const result = await canUseTool('Write', input, ctx('tu-fence-unavailable', fenceFacts))
      expect(result).toEqual({ behavior: 'allow', updatedInput: input, toolUseID: 'tu-fence-unavailable' })
      expect(broker.pendingOf(session).size).toBe(0)
    })

    it('prompts normally for sensitive paths inside the fence (no escalation pending)', async () => {
      const { cwd } = await sandboxLayout()
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      const input = {
        file_path: join(cwd, '.git', 'config'),
        content: 'x',
        ...escalationInput,
      }
      const pendingPromise = canUseTool('Write', input, ctx('tu-fence-sensitive', fenceFacts))
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
      const snapshot = broker.listPending(session)[0]
      expect(snapshot).toMatchObject({ kind: 'permission', toolName: 'Write' })
      expect(snapshot).not.toHaveProperty('sandboxEscalation')
      expect((snapshot as { suppressAlwaysAllowRule?: boolean }).suppressAlwaysAllowRule).toBeUndefined()

      const pending = Array.from(broker.pendingOf(session).values())[0]
      broker.decide(session, pending.id, { behavior: 'allow' })
      const result = await pendingPromise
      expect(result).toMatchObject({ behavior: 'allow', toolUseID: 'tu-fence-sensitive' })
      const allow = result as { sandboxEscalation?: unknown; updatedInput?: Record<string, unknown> }
      expect(allow.sandboxEscalation).toBeUndefined()
      expect(allow.updatedInput).not.toHaveProperty('sandbox_permissions')
      expect(allow.updatedInput).not.toHaveProperty('justification')
    })

    it('prompts for a non-sensitive lexical alias to a sensitive real path', async (testCtx) => {
      const { cwd } = await sandboxLayout()
      await mkdir(join(cwd, '.git'))
      await writeFile(join(cwd, '.git', 'config'), '[core]\n')
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      try {
        await symlink(join(cwd, '.git'), join(cwd, 'notes'), linkType)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
          testCtx.skip()
          return
        }
        throw err
      }
      const cases = [
        ['Write', { content: 'x' }],
        ['Edit', { old_string: 'a', new_string: 'b' }],
      ] as const
      for (const [toolName, extra] of cases) {
        const session = makeFakeSession({ permissionMode: 'default', cwd })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const fenceFacts = facts({ boundary: 'write-fence', cwd })
        const target = join(cwd, 'notes', 'config')
        const input = { file_path: target, ...extra, ...escalationInput }
        const pendingPromise = canUseTool(toolName, input, ctx(`tu-fence-alias-${toolName}`, fenceFacts))
        await vi.waitFor(() => expect(broker.pendingOf(session).size, toolName).toBe(1))
        const snapshot = broker.listPending(session)[0]
        expect(snapshot, toolName).toMatchObject({ kind: 'permission', toolName, input })
        expect(snapshot, toolName).not.toHaveProperty('sandboxEscalation')

        const pending = Array.from(broker.pendingOf(session).values())[0]
        broker.decide(session, pending.id, { behavior: 'allow' })
        const result = await pendingPromise
        expect(result, toolName).toMatchObject({ behavior: 'allow', toolUseID: `tu-fence-alias-${toolName}` })
        const allow = result as { sandboxEscalation?: unknown; updatedInput?: Record<string, unknown> }
        expect(allow.sandboxEscalation, toolName).toBeUndefined()
        expect(allow.updatedInput, toolName).toEqual({ file_path: target, ...extra })
      }
    })

    it('denies out-of-workspace writes with the sandbox marker and escalation hint', async () => {
      const { cwd, outside } = await sandboxLayout()
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      for (const [toolName, input] of [
        ['Write', { file_path: join(outside, 'x.txt'), content: 'x' }],
        ['Edit', { file_path: join(outside, 'x.txt'), old_string: 'a', new_string: 'b' }],
        ['NotebookEdit', { notebook_path: join(outside, 'nb.ipynb'), new_source: 'x' }],
      ] as const) {
        const result = await canUseTool(toolName, input, ctx(`tu-fence-out-${toolName}`, fenceFacts))
        expect(result.behavior, toolName).toBe('deny')
        const message = (result as { message?: string }).message ?? ''
        expect(message, toolName).toContain('[sandbox: file access denied under workspace-write mode]')
        expect(message, toolName).toContain(
          '[sandbox: escalation available — retry this exact operation once with sandbox_permissions: "danger-full-access" + justification; the approval prompt asks the user]',
        )
        expect(broker.pendingOf(session).size, toolName).toBe(0)
      }
    })

    it('valid escalation for an outside write creates a pending and grants one-shot on approve', async () => {
      const { cwd, outside } = await sandboxLayout()
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      const input = { file_path: join(outside, 'x.txt'), content: 'x', ...escalationInput }
      const pendingPromise = canUseTool('Write', input, ctx('tu-fence-out-esc', fenceFacts))
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
      expect(broker.listPending(session)[0]).toMatchObject({
        kind: 'permission',
        toolName: 'Write',
        sandboxEscalation: {
          requestedMode: 'danger-full-access',
          justification: 'write a config file outside the workspace',
        },
        suppressAlwaysAllowRule: true,
      })
      const pending = Array.from(broker.pendingOf(session).values())[0]
      broker.decide(session, pending.id, { behavior: 'allow', persistForSession: true })
      const result = await pendingPromise
      expect(result).toMatchObject({
        behavior: 'allow',
        sandboxEscalation: { mode: 'danger-full-access' },
      })
      const allow = result as { updatedInput?: Record<string, unknown>; updatedPermissions?: unknown }
      expect(allow.updatedInput).toEqual({ file_path: join(outside, 'x.txt'), content: 'x' })
      expect(allow.updatedPermissions).toBeUndefined()
    })

    it('treats a real-path escape on a lexical-inside path as a fence denial', async () => {
      const { cwd, outside } = await sandboxLayout()
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      await symlink(outside, join(cwd, '.git'), linkType)
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      const target = join(cwd, '.git', 'config')

      const denied = await canUseTool('Write', { file_path: target, content: 'x' }, ctx('tu-fence-escape', fenceFacts))
      expect(denied.behavior).toBe('deny')
      expect((denied as { message?: string }).message).toContain('[sandbox: file access denied under workspace-write mode]')
      expect(broker.pendingOf(session).size).toBe(0)

      const withEscalation = canUseTool(
        'Write',
        { file_path: target, content: 'x', ...escalationInput },
        ctx('tu-fence-escape-esc', fenceFacts),
      )
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
      expect(broker.listPending(session)[0]).toMatchObject({
        sandboxEscalation: { requestedMode: 'danger-full-access' },
        suppressAlwaysAllowRule: true,
      })
      const pending = Array.from(broker.pendingOf(session).values())[0]
      broker.decide(session, pending.id, { behavior: 'allow' })
      expect(await withEscalation).toMatchObject({
        behavior: 'allow',
        sandboxEscalation: { mode: 'danger-full-access' },
      })
    })

    it('denies a non-sensitive symlink/junction escape instead of auto-allowing it', async (testCtx) => {
      const { cwd, outside } = await sandboxLayout()
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      try {
        await symlink(outside, join(cwd, 'escape'), linkType)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
          testCtx.skip()
          return
        }
        throw err
      }
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      const target = join(cwd, 'escape', 'x.txt')

      const denied = await canUseTool(
        'Write',
        { file_path: target, content: 'x' },
        ctx('tu-fence-nonsensitive-escape', fenceFacts),
      )
      expect(denied.behavior).toBe('deny')
      const message = (denied as { message?: string }).message ?? ''
      expect(message).toContain('[sandbox: file access denied under workspace-write mode]')
      expect(message).toContain(
        '[sandbox: escalation available — retry this exact operation once with sandbox_permissions: "danger-full-access" + justification; the approval prompt asks the user]',
      )
      expect(broker.pendingOf(session).size).toBe(0)

      const withEscalation = canUseTool(
        'Write',
        { file_path: target, content: 'x', ...escalationInput },
        ctx('tu-fence-nonsensitive-escape-esc', fenceFacts),
      )
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
      expect(broker.listPending(session)[0]).toMatchObject({
        sandboxEscalation: {
          requestedMode: 'danger-full-access',
          justification: 'write a config file outside the workspace',
        },
        suppressAlwaysAllowRule: true,
      })
      const pending = Array.from(broker.pendingOf(session).values())[0]
      broker.decide(session, pending.id, { behavior: 'allow' })
      expect(await withEscalation).toMatchObject({
        behavior: 'allow',
        sandboxEscalation: { mode: 'danger-full-access' },
      })
    })

    it('rejects escalation fields when the target path is missing or not a string', async () => {
      const { cwd } = await sandboxLayout()
      const session = makeFakeSession({ permissionMode: 'default', cwd })
      const canUseTool = broker.buildCanUseTool(session, vi.fn())
      const fenceFacts = facts({ boundary: 'write-fence', cwd })
      const missing = await canUseTool(
        'Write',
        { content: 'x', ...escalationInput },
        ctx('tu-fence-missing', fenceFacts),
      )
      expect(missing.behavior).toBe('deny')
      expect(broker.pendingOf(session).size).toBe(0)

      const nonString = await canUseTool(
        'NotebookEdit',
        { notebook_path: 42, new_source: 'x', ...escalationInput },
        ctx('tu-fence-nonstring', fenceFacts),
      )
      expect(nonString.behavior).toBe('deny')
      expect(broker.pendingOf(session).size).toBe(0)

      // Without escalation fields a malformed target falls through to a normal prompt.
      void canUseTool('Write', { content: 'x' }, ctx('tu-fence-missing-plain', fenceFacts))
      await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
    })
  })

  describe('boundary none and non-workspace-write behavior', () => {
    it('passes same-named inputs through untouched on a boundary-none tool across modes', async () => {
      const noneFacts = facts({ boundary: 'none' })
      const ordinaryInputs = [
        { url: 'https://example.com', justification: 'summarize this page' },
        { url: 'https://example.com', ...escalationInput },
      ]
      // default / acceptEdits: normal pending; approving preserves the input.
      for (const mode of ['default', 'acceptEdits'] as const) {
        for (const input of ordinaryInputs) {
          const session = makeFakeSession({ permissionMode: mode, cwd: '/work' })
          const canUseTool = broker.buildCanUseTool(session, vi.fn())
          const pendingPromise = canUseTool('WebFetch', input, ctx(`tu-none-${mode}`, noneFacts))
          await vi.waitFor(() => expect(broker.pendingOf(session).size, mode).toBe(1))
          const snapshot = broker.listPending(session)[0]
          expect(snapshot, mode).toMatchObject({ kind: 'permission', toolName: 'WebFetch', input })
          const pending = Array.from(broker.pendingOf(session).values())[0]
          broker.decide(session, pending.id, { behavior: 'allow' })
          expect(await pendingPromise, mode).toMatchObject({
            behavior: 'allow',
            updatedInput: input,
            toolUseID: `tu-none-${mode}`,
          })
          expect(broker.pendingOf(session).size, mode).toBe(0)
        }
      }
      // auto / bypassPermissions auto-allow without stripping or denying.
      for (const mode of ['auto', 'bypassPermissions'] as const) {
        const session = makeFakeSession({ permissionMode: mode, cwd: '/work' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const input = { url: 'https://example.com', ...escalationInput }
        const result = await canUseTool('WebFetch', input, ctx(`tu-none-${mode}`, noneFacts))
        expect(result, mode).toMatchObject({ behavior: 'allow', updatedInput: input })
        expect(broker.pendingOf(session).size, mode).toBe(0)
      }
      // dontAsk still denies non-read-only tools (unchanged).
      const dontAsk = makeFakeSession({ permissionMode: 'dontAsk', cwd: '/work' })
      const dontAskCanUseTool = broker.buildCanUseTool(dontAsk, vi.fn())
      const denied = await dontAskCanUseTool(
        'WebFetch',
        { url: 'https://example.com', ...escalationInput },
        ctx('tu-none-dontask', noneFacts),
      )
      expect(denied.behavior).toBe('deny')
    })

    it('denies escalation fields on a capable tool when the sandbox mode is off or facts are absent, keeping old prompting', async () => {
      for (const sandboxFacts of [undefined, facts({ mode: 'off' })]) {
        const session = makeFakeSession({ permissionMode: 'default', cwd: '/work' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        // The host passes sandboxBoundary for capable tools even when facts
        // are omitted (mode off).
        const extra = sandboxFacts ? {} : { sandboxBoundary: 'process' }
        const escalated = await canUseTool(
          'Bash',
          { command: 'ls', ...escalationInput },
          ctx('tu-off-esc', sandboxFacts, extra),
        )
        expect(escalated.behavior).toBe('deny')
        expect((escalated as { message?: string }).message).toBe(
          'sandbox_permissions is only available while the process sandbox mode is workspace-write.',
        )
        expect(broker.pendingOf(session).size).toBe(0)

        void canUseTool('Bash', { command: 'ls' }, ctx('tu-off-plain', sandboxFacts, extra))
        await vi.waitFor(() => expect(broker.pendingOf(session).size).toBe(1))
        const pending = Array.from(broker.pendingOf(session).values())[0]
        broker.decide(session, pending.id, { behavior: 'deny' })
      }
    })

    it('denies escalation fields in non-default modes before their auto-allow branches', async () => {
      const escalationCases = [
        ['acceptEdits', 'Write', { file_path: '/work/x.txt', content: 'x' }],
        ['bypassPermissions', 'Bash', { command: 'ls' }],
        ['dontAsk', 'Bash', { command: 'ls' }],
        ['auto', 'Read', {}],
      ] as const
      for (const [mode, toolName, baseInput] of escalationCases) {
        const session = makeFakeSession({ permissionMode: mode, cwd: '/work' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const denied = await canUseTool(
          toolName,
          { ...baseInput, ...escalationInput },
          ctx(`tu-mode-${mode}`, facts({ cwd: '/work' })),
        )
        expect(denied.behavior, mode).toBe('deny')
        expect((denied as { message?: string }).message, mode).toBe(
          'sandbox_permissions is only available in Always ask mode while the workspace sandbox is active. Remove it for this call.',
        )
        expect(broker.pendingOf(session).size, mode).toBe(0)
      }

      // Old behavior is untouched without escalation fields.
      const bypass = makeFakeSession({ permissionMode: 'bypassPermissions', cwd: '/work' })
      const bypassCanUseTool = broker.buildCanUseTool(bypass, vi.fn())
      expect(await bypassCanUseTool('Bash', { command: 'ls' }, ctx('tu-bypass', facts({ cwd: '/work' })))).toMatchObject({
        behavior: 'allow',
      })
      const accept = makeFakeSession({ permissionMode: 'acceptEdits', cwd: '/work' })
      const acceptCanUseTool = broker.buildCanUseTool(accept, vi.fn())
      expect(await acceptCanUseTool(
        'Write',
        { file_path: '/work/x.txt', content: 'x' },
        ctx('tu-accept', facts({ cwd: '/work' })),
      )).toMatchObject({ behavior: 'allow' })
      expect(broker.pendingOf(bypass).size).toBe(0)
      expect(broker.pendingOf(accept).size).toBe(0)
    })

    it('strips control fields on early-allow paths (acceptEdits/bypass/dontAsk/auto)', async () => {
      // A blank justification alone is not an escalation request, so these
      // modes still hit their auto-allow branches; the stray control field
      // must still be stripped before the tool runs.
      const cases = [
        ['acceptEdits', 'Write', { file_path: '/work/x.txt', content: 'x' }],
        ['bypassPermissions', 'Bash', { command: 'ls' }],
        ['dontAsk', 'Read', { file_path: 'a.txt' }],
        ['auto', 'Read', { file_path: 'a.txt' }],
      ] as const
      for (const [mode, toolName, baseInput] of cases) {
        const session = makeFakeSession({ permissionMode: mode, cwd: '/work' })
        const canUseTool = broker.buildCanUseTool(session, vi.fn())
        const result = await canUseTool(
          toolName,
          { ...baseInput, justification: '   ' },
          ctx(`tu-strip-${mode}`, facts({ cwd: '/work' })),
        )
        expect(result.behavior, mode).toBe('allow')
        expect((result as { updatedInput?: Record<string, unknown> }).updatedInput, mode).toEqual(baseInput)
        expect(broker.pendingOf(session).size, mode).toBe(0)
      }
    })
  })
})
