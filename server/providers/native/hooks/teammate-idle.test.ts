// server/providers/native/hooks/teammate-idle.test.ts
// TeammateIdle dispatch seam: an enabled teammate's main turn dispatches
// TeammateIdle AFTER Stop hooks allow the turn to end (CLI parity). Exit-2 /
// block feedback or additionalContext continues the turn on the shared
// forced-continuation cap. Leads, non-team / disabled-team sessions, nested
// Agent runs, aborted turns and maxTurns-capped rounds never dispatch it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeProvider } from '../native-provider.js'
import { makeNativePorts } from '../../native-host-adapters.js'
import type { CanonicalEvent } from '../canonical.js'
import type { SessionHooksConfig } from '../../../../shared/hooks.js'
import { defaultFrameContext, type Frame } from '../../native-frames.js'
import { runTurn, type LoopDeps, type NativeLoopFrame } from '../loop.js'
import { NativeTaskManager } from '../task-manager.js'
import type { RequestMessage } from '../vocabulary/message.js'
import type { TeamToolContext, TeamToolPort } from '../../team-port.js'

const tempDirs: string[] = []
let skillsConfigDir: string
let previousConfigDir: string | undefined

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  await mkdir(join(dir, '.claude', 'skills'), { recursive: true })
  return dir
}

/** Redirect user-scope skill discovery at a temp empty dir so the developer's
 *  real ~/.claude/skills can never leak in (same fixture as stop.test.ts). */
beforeEach(async () => {
  skillsConfigDir = await mkdtemp(join(tmpdir(), 'native-idle-config-'))
  await mkdir(join(skillsConfigDir, 'skills'), { recursive: true })
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = skillsConfigDir
})

afterEach(async () => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  await rm(skillsConfigDir, { recursive: true, force: true })
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

function toolUseTurn(id: string, name: string, input: Record<string, unknown>): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify(input) } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
  ]
}

const userText = (text: string): RequestMessage => ({ role: 'user', content: [{ type: 'text', text }] })

const IDLE_IDENTITY = { teammateName: 'worker', teamName: 'lead-id' }

function loopDeps(over: Partial<LoopDeps>): LoopDeps {
  return {
    stream: async function* () {},
    tools: [],
    cwd: process.cwd(),
    tasks: new NativeTaskManager(() => {}),
    requestPermission: async (_t, input) => ({ allowed: true, input }),
    emit: () => {},
    persistToolResult: () => {},
    system: 'SYS',
    ...over,
  }
}

const isInformational = (f: NativeLoopFrame): boolean => 'type' in f && f.type === 'informational'
const informationalText = (frames: readonly NativeLoopFrame[]): string =>
  frames.filter(isInformational).map((f) => (f as { text?: string }).text ?? '').join('\n')

// ── direct runTurn pins ──────────────────────────────────────────────────────

describe('TeammateIdle seam — direct runTurn pins', () => {
  it('dispatches after Stop allows ending and feeds a block reason into the next round', async () => {
    const scripts = [textTurn('r1'), textTurn('r2')]
    let call = 0
    const events: string[] = []
    const idleInputs: Array<Record<string, unknown>> = []
    const requests: Array<{ messages: unknown[] }> = []
    const emitted: NativeLoopFrame[] = []
    let idleDispatch = 0
    const res = await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        stream: async function* (req) {
          requests.push({ messages: structuredClone(req.messages) })
          for (const ev of scripts[call++] ?? []) yield ev
        },
        dispatchHook: async (event, input) => {
          events.push(event)
          if (event === 'TeammateIdle') {
            idleInputs.push(input)
            idleDispatch += 1
            return idleDispatch === 1
              ? { action: 'block', block: { reason: 'finish-the-task-first', target: 'model' }, additionalContext: [] }
              : { action: 'continue', additionalContext: [] }
          }
          return { action: 'continue', additionalContext: [] }
        },
        emit: (f) => emitted.push(f),
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', new AbortController().signal,
    )
    // Ordering: Stop always runs first; TeammateIdle only after Stop passes.
    expect(events).toEqual(['Stop', 'TeammateIdle', 'Stop', 'TeammateIdle'])
    expect(idleInputs).toHaveLength(2)
    expect(idleInputs[0]).toMatchObject({
      session_id: 'member-1',
      hook_event_name: 'TeammateIdle',
      teammate_name: 'worker',
      team_name: 'lead-id',
    })
    expect(res.numTurns).toBe(2)
    expect(res.isError).toBe(false)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages)).toContain('finish-the-task-first')
    expect(emitted.some(isInformational)).toBe(false)
  })

  it('additionalContext also continues the turn', async () => {
    const scripts = [textTurn('r1'), textTurn('r2')]
    let call = 0
    const requests: Array<{ messages: unknown[] }> = []
    let idleDispatch = 0
    const res = await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        stream: async function* (req) {
          requests.push({ messages: structuredClone(req.messages) })
          for (const ev of scripts[call++] ?? []) yield ev
        },
        dispatchHook: async (event) => {
          if (event === 'TeammateIdle') {
            idleDispatch += 1
            return idleDispatch === 1
              ? { action: 'continue', additionalContext: ['idle-ctx-xyz'] }
              : { action: 'continue', additionalContext: [] }
          }
          return { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', new AbortController().signal,
    )
    expect(res.numTurns).toBe(2)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages)).toContain('idle-ctx-xyz')
  })

  it('continue:false ends the teammate turn without feedback continuation', async () => {
    const requests: Array<{ messages: unknown[] }> = []
    let idleCalls = 0
    const res = await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        stream: async function* (req) {
          requests.push({ messages: structuredClone(req.messages) })
          for (const ev of textTurn('r1')) yield ev
        },
        dispatchHook: async (event) => {
          if (event === 'TeammateIdle') {
            idleCalls += 1
            return {
              action: 'block',
              block: { reason: 'never-feedback', target: 'model' },
              continue: false,
              additionalContext: ['never-context'],
            }
          }
          return { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', new AbortController().signal,
    )
    expect(idleCalls).toBe(1)
    expect(res.numTurns).toBe(1)
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain('never-feedback')
    expect(JSON.stringify(requests[0].messages)).not.toContain('never-context')
  })

  it('does not dispatch when a Stop hook sets continue:false for the ending turn', async () => {
    const events: string[] = []
    const res = await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        stream: async function* () { for (const ev of textTurn('r1')) yield ev },
        dispatchHook: async (event) => {
          events.push(event)
          if (event === 'Stop') {
            return { action: 'block', block: { reason: 'stop-now', target: 'model' }, continue: false, additionalContext: [] }
          }
          return { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', new AbortController().signal,
    )
    expect(events).toEqual(['Stop'])
    expect(res.numTurns).toBe(1)
  })

  it('does not dispatch when the teammate identity is absent or null', async () => {
    for (const teammateIdle of [undefined, null] as const) {
      const events: string[] = []
      const res = await runTurn(
        loopDeps({
          teammateIdle,
          stream: async function* () { for (const ev of textTurn('r1')) yield ev },
          dispatchHook: async (event) => {
            events.push(event)
            return { action: 'continue', additionalContext: [] }
          },
        }),
        defaultFrameContext('lead-1'),
        [], userText('go'), 'm1', new AbortController().signal,
      )
      expect(events).toEqual(['Stop'])
      expect(res.numTurns).toBe(1)
    }
  })

  it('does not dispatch on a maxTurns-capped round', async () => {
    let idleCalls = 0
    const res = await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        maxTurns: 1,
        stream: async function* () { for (const ev of textTurn('r1')) yield ev },
        dispatchHook: async (event) => {
          if (event === 'TeammateIdle') idleCalls += 1
          return { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', new AbortController().signal,
    )
    expect(res.numTurns).toBe(1)
    expect(idleCalls).toBe(0)
  })

  it('does not dispatch in a nested (suppressStopHook) run even if an identity were passed', async () => {
    const events: string[] = []
    await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        suppressStopHook: true,
        stream: async function* () { for (const ev of textTurn('nested')) yield ev },
        dispatchHook: async (event) => {
          events.push(event)
          return { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('member-1'),
      [], userText('nested task'), 'm1', new AbortController().signal,
    )
    expect(events).toEqual([])
  })

  it('does not dispatch when Stop already forced a continuation (and never in a Stop-cap loop)', async () => {
    // Part 1: Stop blocks once then passes → TeammateIdle only after the
    // passing Stop (never in the round Stop continued).
    {
      const scripts = [textTurn('r1'), textTurn('r2')]
      let call = 0
      const events: string[] = []
      let stopCalls = 0
      const res = await runTurn(
        loopDeps({
          teammateIdle: IDLE_IDENTITY,
          stream: async function* () {
            for (const ev of scripts[call++] ?? []) yield ev
          },
          dispatchHook: async (event) => {
            events.push(event)
            if (event === 'Stop') {
              stopCalls += 1
              return stopCalls === 1
                ? { action: 'block', block: { reason: 'stop-again', target: 'model' }, additionalContext: [] }
                : { action: 'continue', additionalContext: [] }
            }
            return { action: 'continue', additionalContext: [] }
          },
        }),
        defaultFrameContext('member-1'),
        [], userText('go'), 'm1', new AbortController().signal,
      )
      expect(events).toEqual(['Stop', 'Stop', 'TeammateIdle'])
      expect(res.numTurns).toBe(2)
    }
    // Part 2: Stop always blocks — the Stop cap ends the turn; TeammateIdle never runs.
    {
      const scripts = Array.from({ length: 12 }, (_, i) => textTurn(`r${i + 1}`))
      let call = 0
      let idleCalls = 0
      const events: string[] = []
      const emitted: NativeLoopFrame[] = []
      const res = await runTurn(
        loopDeps({
          teammateIdle: IDLE_IDENTITY,
          stream: async function* () {
            for (const ev of scripts[call++] ?? []) yield ev
          },
          dispatchHook: async (event) => {
            events.push(event)
            if (event === 'TeammateIdle') idleCalls += 1
            return event === 'Stop'
              ? { action: 'block', block: { reason: 'always', target: 'model' }, additionalContext: [] }
              : { action: 'continue', additionalContext: [] }
          },
          emit: (f) => emitted.push(f),
        }),
        defaultFrameContext('member-1'),
        [], userText('go'), 'm1', new AbortController().signal,
      )
      expect(idleCalls).toBe(0)
      expect(events.every((e) => e === 'Stop')).toBe(true)
      expect(res.numTurns).toBe(9)
      expect(informationalText(emitted)).toContain('9 consecutive times')
    }
  })

  it('does not dispatch when the turn was aborted before the idle seam', async () => {
    const controller = new AbortController()
    const events: string[] = []
    await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        stream: async function* () {
          for (const ev of textTurn('r1')) yield ev
          controller.abort()
        },
        dispatchHook: async (event) => {
          events.push(event)
          return { action: 'continue', additionalContext: [] }
        },
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', controller.signal,
    )
    expect(events).toEqual([])
  })

  it('caps repeated TeammateIdle blocks with an informational message naming TeammateIdle', async () => {
    const scripts = Array.from({ length: 12 }, (_, i) => textTurn(`r${i + 1}`))
    let call = 0
    const requests: Array<{ messages: unknown[] }> = []
    const emitted: NativeLoopFrame[] = []
    const res = await runTurn(
      loopDeps({
        teammateIdle: IDLE_IDENTITY,
        stream: async function* (req) {
          requests.push({ messages: structuredClone(req.messages) })
          for (const ev of scripts[call++] ?? []) yield ev
        },
        dispatchHook: async (event) => {
          if (event === 'TeammateIdle') {
            return { action: 'block', block: { reason: 'stay-active', target: 'model' }, additionalContext: [] }
          }
          return { action: 'continue', additionalContext: [] }
        },
        emit: (f) => emitted.push(f),
      }),
      defaultFrameContext('member-1'),
      [], userText('go'), 'm1', new AbortController().signal,
    )
    // 1 initial round + 8 honored continuations; the 9th block hits the cap.
    expect(res.numTurns).toBe(9)
    expect(requests).toHaveLength(9)
    expect(res.isError).toBe(false)
    expect(informationalText(emitted)).toContain('TeammateIdle')
    expect(informationalText(emitted)).toContain('9 consecutive times')
  })
})

// ── NativeSession identity wiring (provider-level) ───────────────────────────

/** A teammate identity context for the fake port. */
function teamContext(over: Partial<TeamToolContext> = {}): TeamToolContext {
  return {
    rootId: 'lead-id',
    selfId: 'member-1',
    name: 'worker',
    role: 'member',
    enabled: true,
    writeScopesMode: 'advisory',
    autoClaim: false,
    staleReminders: false,
    ...over,
  }
}

/** Minimal TeamToolPort: only context() is exercised (tool hooks are covered
 *  by the tools' own tests); any other call fails loudly. */
/** Minimal TeamToolPort: context() plus any overrides a test supplies; every
 *  other call fails loudly. */
function fakeTeamPort(context: TeamToolContext | null, over: Partial<TeamToolPort> = {}): TeamToolPort {
  const unexpected = (name: string) => () => Promise.reject(new Error(`unexpected team port call: ${name}`))
  return {
    context: () => context,
    spawnMember: unexpected('spawnMember'),
    updateMember: unexpected('updateMember'),
    removeMember: unexpected('removeMember'),
    listAgents: unexpected('listAgents'),
    sendMessage: unexpected('sendMessage'),
    createTask: unexpected('createTask'),
    autoClaim: unexpected('autoClaim'),
    listTasks: unexpected('listTasks'),
    getTask: unexpected('getTask'),
    updateTask: unexpected('updateTask'),
    reportTask: unexpected('reportTask'),
    discardTask: unexpected('discardTask'),
    checkWriteScope: async () => null,
    worktreeStatus: unexpected('worktreeStatus'),
    mergeWorktree: unexpected('mergeWorktree'),
    discardWorktree: unexpected('discardWorktree'),
    respondShutdown: unexpected('respondShutdown'),
    disbandTeam: unexpected('disbandTeam'),
    waitForTeam: unexpected('waitForTeam'),
    ...over,
  }
}

let userMsgSeq = 0
function userMsg(text: string) {
  return {
    type: 'user' as const,
    message: { role: 'user' as const, content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: '',
    uuid: `u-${++userMsgSeq}`,
  }
}

/** Record the hook's stdin JSON (one line per dispatch) into a JSONL file. */
function recordCommand(file: string, extra = ''): string {
  return `${extra}input=$(cat)
printf '%s\\n' "$input" >> ${file}`
}

function idleHooks(command: string): SessionHooksConfig {
  return { TeammateIdle: [{ hooks: [{ type: 'command', command, shell: 'bash' }] }] }
}

interface IdleTurnOutcome {
  inputs: Array<Record<string, unknown>>
  frames: Frame[]
}

async function runIdleTurn(opts: {
  context: TeamToolContext | null
  withPort?: boolean
  script?: CanonicalEvent[][]
  hooks?: SessionHooksConfig
  recordFile?: string
  portOverrides?: Partial<TeamToolPort>
}): Promise<IdleTurnOutcome> {
  const dir = await tempDir('teammate-idle-')
  const provider = new NativeProvider({ stateDir: dir, ports: makeNativePorts({ stateDir: dir }) })
  const scripts = opts.script ?? [textTurn('done')]
  ;(provider as unknown as { _testStream: unknown })._testStream = async function* () {
    for (const ev of scripts.shift() ?? []) yield ev
  }
  const frames: Frame[] = []
  const hooks = opts.hooks ?? idleHooks(recordCommand('idle-inputs.jsonl'))
  const recordFile = opts.recordFile ?? 'idle-inputs.jsonl'
  const session = provider.createSession({
    id: 'member-1',
    cwd: dir,
    ...(opts.withPort === false ? {} : { teamPort: fakeTeamPort(opts.context, opts.portOverrides ?? {}) }),
    providerExtras: { sdkOptions: { settings: { hooks } } },
    canUseTool: async (_toolName: unknown, input: unknown) => ({ behavior: 'allow', updatedInput: input }),
  })
  void (async () => { for await (const f of session.messages) frames.push(f as Frame) })()
  try {
    session.enqueueUserMessage(userMsg('go') as never)
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 20_000 })
  } finally {
    await session.destroy()
  }
  let raw = ''
  try {
    raw = await readFile(join(dir, recordFile), 'utf8')
  } catch {
    raw = ''
  }
  const inputs = raw.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
  return { inputs, frames }
}

describe('NativeSession TeammateIdle identity wiring', () => {
  it('dispatches TeammateIdle with teammate_name/team_name for an enabled member main turn', async () => {
    const { inputs, frames } = await runIdleTurn({ context: teamContext() })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'TeammateIdle',
      session_id: 'member-1',
      teammate_name: 'worker',
      team_name: 'lead-id',
    })
    // The hook activity frame is surfaced on the session channel too.
    const started = frames.filter((f) => (f as { type?: string }).type === 'system' && (f as { subtype?: string }).subtype === 'hook_started')
    expect(started.some((f) => (f as { hook_event?: string }).hook_event === 'TeammateIdle')).toBe(true)
  }, 30_000)

  it('does not dispatch TeammateIdle for a lead session', async () => {
    const { inputs, frames } = await runIdleTurn({
      context: teamContext({ rootId: 'lead-id', selfId: 'lead-id', name: 'lead', role: 'lead' }),
    })
    expect(inputs).toEqual([])
    const started = frames.filter((f) => (f as { type?: string }).type === 'system' && (f as { subtype?: string }).subtype === 'hook_started')
    expect(started.some((f) => (f as { hook_event?: string }).hook_event === 'TeammateIdle')).toBe(false)
  }, 30_000)

  it('does not dispatch TeammateIdle when the team is disabled', async () => {
    const { inputs } = await runIdleTurn({ context: teamContext({ enabled: false }) })
    expect(inputs).toEqual([])
  }, 30_000)

  it('does not dispatch TeammateIdle for a non-team session (no team port)', async () => {
    const { inputs } = await runIdleTurn({ context: null, withPort: false })
    expect(inputs).toEqual([])
  }, 30_000)

  it('nested Agent runs do not dispatch TeammateIdle; only the member main turn does', async () => {
    const { inputs } = await runIdleTurn({
      context: teamContext(),
      script: [
        toolUseTurn('call-agent', 'Agent', { description: 'nested idle check', prompt: 'say hi' }),
        textTurn('nested done'),
        textTurn('member done'),
      ],
    })
    // One dispatch for the main member turn end, none for the nested run.
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'TeammateIdle',
      teammate_name: 'worker',
      team_name: 'lead-id',
    })
  }, 30_000)
})

describe('NativeSession team tool hook wiring (session ToolHookPort → createTeamTools)', () => {
  const fakeTask = {
    id: 'task-1',
    subject: 'hooked task',
    description: '',
    status: 'pending' as const,
    createdBy: 'lead',
    blockedBy: [],
    writeScopes: [],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  }
  // The provider session id is 'member-1'; give it the lead identity so every
  // team tool mounts and the task tools run.
  const leadSelf = teamContext({ rootId: 'member-1', selfId: 'member-1', name: 'lead', role: 'lead' })

  it('team_task_create dispatches TaskCreated through the session hook engine (block refuses the create)', async () => {
    const blockCommand = `${recordCommand('task-inputs.jsonl')}
echo task-hook-block-stderr >&2
exit 2`
    const hooks: SessionHooksConfig = {
      TaskCreated: [{ hooks: [{ type: 'command', command: blockCommand, shell: 'bash' }] }],
    }
    let rolledBack: unknown
    const { inputs, frames } = await runIdleTurn({
      context: leadSelf,
      hooks,
      recordFile: 'task-inputs.jsonl',
      script: [
        toolUseTurn('c-create', 'team_task_create', { subject: 'hooked task' }),
        textTurn('after create'),
      ],
      portOverrides: {
        createTask: async (_sid, input) => ({ ...fakeTask, subject: input.subject, description: input.description ?? '' }),
        discardTask: async (_sid, taskId) => {
          rolledBack = { taskId }
        },
      },
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'TaskCreated',
      session_id: 'member-1',
      task_id: 'task-1',
      task_subject: 'hooked task',
    })
    // The block rolled the create back and reached the model as the tool error.
    expect(rolledBack).toEqual({ taskId: 'task-1' })
    expect(JSON.stringify(frames)).toContain('was not created: task-hook-block-stderr')
  }, 30_000)

  it('team_task_update complete dispatches TaskCompleted through the session hook engine', async () => {
    const hooks: SessionHooksConfig = {
      TaskCompleted: [{ hooks: [{ type: 'command', command: recordCommand('completed-inputs.jsonl'), shell: 'bash' }] }],
    }
    const { inputs } = await runIdleTurn({
      context: leadSelf,
      hooks,
      recordFile: 'completed-inputs.jsonl',
      script: [
        toolUseTurn('c-complete', 'team_task_update', { taskId: 'task-1', action: 'complete' }),
        textTurn('after complete'),
      ],
      portOverrides: {
        getTask: async () => ({ ...fakeTask, status: 'in_progress', subject: 'existing subject' }),
        updateTask: async () => ({ ...fakeTask, status: 'completed' }),
      },
    })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'TaskCompleted',
      session_id: 'member-1',
      task_id: 'task-1',
      task_subject: 'existing subject',
    })
  }, 30_000)
})
