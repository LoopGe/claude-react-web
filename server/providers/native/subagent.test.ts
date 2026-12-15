// server/providers/native/subagent.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createAgentTool, type AgentToolDeps } from './subagent.js'
import { PluginAgentLookup } from './agent-lookup.js'
import { PROGRESS_INTERVAL_MS, PROGRESS_MAX_TOKENS, PROGRESS_SUMMARY_PROMPT } from './subagent-progress.js'
import type { NativeLoopFrame } from './loop.js'
import type { OperationalFrame } from './vocabulary/live-frame.js'
import { projectNativeFrameToSdk, projectNativeEventToSdk } from '../native-host-frame-adapter.js'
import { defaultFrameContext, type Frame } from '../native-frames.js'
import type { CanonicalEvent } from './canonical.js'
import type { AgentDefinitionStore, StoredAgentDefinition } from '../../agent-definition-store.js'
import { NativeTaskManager } from './task-manager.js'
import type { ToolDef } from './tools/types.js'
import { createReadTool } from './tools/read.js'
import { NativeReadState } from './read-state.js'
import { bashTool } from './tools/bash.js'
import { createSkillTool } from './tools/skill.js'
import type { NativeSkillCatalog, NativeSkillView } from './skills.js'
import type { EffortLevel } from './anthropic-stream.js'

/** The dep's stream request contract (base round fields + the optional
 *  per-request / fork overrides the session seam accepts). */
type StreamReq = Parameters<AgentToolDeps['streamFor']>[0]
type StreamOpts = Parameters<AgentToolDeps['streamFor']>[1]

/** A captured call: the neutral request with tools reduced to plain data (a
 *  ToolDef carries functions, which structuredClone cannot copy). */
type CapturedCall = Omit<StreamReq, 'tools'> & {
  tools: Array<{ name: string; description: string; schema: unknown }>
}

/** One entry per nested API round-trip; captures the request and the opts so
 *  the tests can assert what the nested loop asked for. */
function scriptedStreamer(scripts: CanonicalEvent[][]) {
  let call = 0
  const streamer = {
    calls: [] as CapturedCall[],
    opts: [] as Array<StreamOpts | undefined>,
    async *streamFor(req: StreamReq, opts?: StreamOpts) {
      streamer.calls.push({
        ...req,
        messages: structuredClone(req.messages),
        tools: req.tools.map((t) => ({ name: t.name, description: t.description, schema: t.schema })),
      })
      streamer.opts.push(opts)
      for (const ev of scripts[call++] ?? []) yield ev
    },
  }
  return streamer
}

function textBlock(index: number, text: string): CanonicalEvent[] {
  return [
    { kind: 'block_start', index, block: { type: 'text' } },
    { kind: 'block_delta', index, delta: { type: 'text', text } },
    { kind: 'block_end', index },
  ]
}

function toolUseBlock(index: number, id: string, name: string, inputJson: string): CanonicalEvent[] {
  return [
    { kind: 'block_start', index, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index, delta: { type: 'tool_input', json: inputJson } },
    { kind: 'block_end', index },
  ]
}

const startStop: CanonicalEvent = { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } }
const deltaStop = (stop: string): CanonicalEvent => ({ kind: 'message_end', stopReason: stop, usage: { output_tokens: 5 } })

const noopTool: ToolDef = {
  name: 'Noop',
  description: 'Does nothing.',
  guidance: 'Noop.',
  promptOrder: 1,
  schema: {},
  async run() { return { text: 'ok' } },
}

const extraTool: ToolDef = {
  name: 'Extra',
  description: 'Another tool.',
  guidance: 'Extra.',
  promptOrder: 2,
  schema: {},
  async run() { return { text: 'ok' } },
}

function namedTool(name: string): ToolDef {
  return { ...noopTool, name, description: `${name} tool.` }
}

function skillView(policy?: readonly string[] | 'all'): NativeSkillView {
  return {
    section: () => '',
    bodyOf: (name) => ({ text: `${Array.isArray(policy) ? policy.join(',') : policy}: ${name}` }),
    commands: () => [],
    listing: () => ({ total: 0, listed: [] }),
  }
}

/** The nested runner now emits NEUTRAL frames plus an explicit sidechain parent.
 *  These tests assert the SDK frames the host ultimately sees, so the capture
 *  emit projects each neutral frame through the T6 adapter exactly as
 *  native-session's emission boundary does (parent supplied by the runner). */
function sdkEmit(emitted: Frame[]): AgentToolDeps['emit'] {
  return (frame: NativeLoopFrame, parent: string | null) => {
    if ('type' in frame) {
      switch (frame.type) {
        case 'init': case 'api/retry': case 'informational': case 'task/started': case 'task/notification': case 'result':
          emitted.push(projectNativeEventToSdk(frame) as Frame)
          return
      }
    }
    const uuid = 'role' in frame && frame.role === 'tool'
      ? frame.id
      : 'type' in frame && frame.type === 'assistant-frame'
        ? frame.message.id
        : randomUUID()
    emitted.push(projectNativeFrameToSdk(frame as never, { sessionId: 'sess-1', uuid, parentToolUseId: parent }) as Frame)
  }
}

function baseDeps(over: Partial<AgentToolDeps> = {}): AgentToolDeps {
  return {
    cwd: process.cwd(),
    model: () => 'parent-model',
    availableModels: () => [],
    effortLevel: () => 'high',
    permissionMode: () => 'default',
    system: () => 'PARENT-SYS',
    frameCtx: defaultFrameContext('sess-1'),
    tools: () => [noopTool],
    mcpToolServers: () => new Map(),
    skillView,
    skillToolFor: (view) => createSkillTool(view as unknown as NativeSkillCatalog),
    tasks: new NativeTaskManager(() => {}),
    streamFor: async function* () { /* replaced by tests */ },
    agentProgressSummaries: true,
    requestPermission: async (_t, input, _id, _signal) => ({ allowed: true, input }),
    emit: () => {},
    persistToolResult: () => {},
    attachmentProjection: {},
    appendDescriptor: async (input) => ({ ...input, seq: 0 }),
    ...over,
  }
}

async function runAgent(
  agent: ToolDef,
  input: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal,
) {
  return agent.run(input as never, { cwd: process.cwd(), signal, toolUseId: 'tu-parent' })
}

function fakeStore(defs: Record<string, Partial<StoredAgentDefinition>>): AgentDefinitionStore {
  return {
    get: (name: string) => defs[name] as StoredAgentDefinition | undefined,
  } as unknown as AgentDefinitionStore
}

describe('createAgentTool', () => {
  it.each(['Agent', 'Task'] as const)('exposes the shared %s tool interface', (toolName) => {
    const agent = createAgentTool(baseDeps(), toolName)
    expect(agent.name).toBe(toolName)
    expect(agent.promptOrder).toBe(80)
    expect(agent.schema).toEqual({
      type: 'object',
      properties: {
        description: { type: 'string', description: expect.any(String) },
        prompt: { type: 'string', description: expect.any(String) },
        subagent_type: { type: 'string', description: expect.any(String) },
        model: { type: 'string', description: expect.any(String) },
        outputSchema: { type: 'object', description: expect.any(String) },
        run_in_background: { type: 'boolean', description: expect.any(String) },
      },
      required: ['description', 'prompt'],
    })
  })

  it.each(['Agent', 'Task'] as const)('declares the same %s background metadata', (toolName) => {
    const agent = createAgentTool(baseDeps(), toolName)

    expect(agent.backgroundable?.taskType).toBe('subagent')
    expect(agent.backgroundable?.describe({ description: 'inspect the parser', prompt: 'p' }))
      .toBe('inspect the parser')
    // Padded input trims exactly like the progress tracker's description, so
    // the task record never flips padded→trimmed on the first progress tick.
    expect(agent.backgroundable?.describe({ description: '  inspect the parser  ', prompt: 'p' }))
      .toBe('inspect the parser')
    expect(agent.backgroundable?.subagentType?.({ description: 'd', prompt: 'p', subagent_type: ' reviewer ' }))
      .toBe('reviewer')
    expect(agent.backgroundable?.subagentType?.({ description: 'd', prompt: 'p' }))
      .toBe('general-purpose')
    expect(agent.backgroundable?.subagentType?.({ description: 'd', prompt: 'p', subagent_type: '   ' }))
      .toBe('general-purpose')
    expect(agent.backgroundable?.subagentType?.({ description: 'd', prompt: 'p', subagent_type: 42 }))
      .toBe('general-purpose')
    // Opt-in only: absent/false keeps the foreground report contract.
    expect(agent.backgroundable?.shouldBackground?.({ description: 'd', prompt: 'p', run_in_background: true }))
      .toBe(true)
    expect(agent.backgroundable?.shouldBackground?.({ description: 'd', prompt: 'p', run_in_background: false }))
      .toBe(false)
    expect(agent.backgroundable?.shouldBackground?.({ description: 'd', prompt: 'p' }))
      .toBe(false)
  })

  it.each(['Agent', 'Task'] as const)('detaches %s through the shared task manager and preserves its final report', async (toolName) => {
    let releaseReport!: () => void
    const reportGate = new Promise<void>((resolve) => { releaseReport = resolve })
    const tasks = new NativeTaskManager(() => {})
    const streamFor = vi.fn(async function* () {
      await reportGate
      yield startStop
      yield* textBlock(0, `${toolName} report`)
      yield deltaStop('end_turn')
    })
    const agent = createAgentTool(baseDeps({ tasks, streamFor }), toolName)
    const backgroundable = agent.backgroundable!
    const input = { description: 'detach me', prompt: 'p' }

    const foreground = tasks.runForeground(
      {
        toolUseId: 'tu-parent',
        taskType: backgroundable.taskType,
        description: backgroundable.describe(input),
        subagentType: backgroundable.subagentType?.(input),
      },
      (signal) => agent.run(input, { cwd: process.cwd(), signal, toolUseId: 'tu-parent' }),
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(streamFor).toHaveBeenCalledOnce())

    expect(tasks.background('tu-parent')).toBe(true)
    expect(await foreground).toEqual({
      // Pinned on the ack's LEADING shape (the client contract MonitorBar
      // parses), not on the builder's return value: asserting equality with
      // `genericLaunchAcknowledgement` here would restate the implementation.
      text: expect.stringMatching(/^Task tu-parent is running in the background\./),
      isError: false,
    })
    releaseReport()
    await vi.waitFor(async () => {
      expect(await tasks.output('tu-parent', {})).toEqual({
        text: `Task tu-parent completed.\n${toolName} report`,
        isError: false,
      })
    })
  })

  it('persists the descriptor before the first nested stream call', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]])
    let releaseDescriptor!: () => void
    const gate = new Promise<void>((resolve) => { releaseDescriptor = resolve })
    const appendDescriptor = vi.fn(async (input: Parameters<AgentToolDeps['appendDescriptor']>[0]) => {
      await gate
      return { ...input, seq: 4 }
    })
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
    }))

    const pending = runAgent(agent, { description: '  inspect logs  ', prompt: 'p' })
    await vi.waitFor(() => expect(appendDescriptor).toHaveBeenCalledOnce())
    expect(s.calls).toHaveLength(0)
    // T15: the descriptor is a NEUTRAL v3 subagent/descriptor event — identity
    // rides the `data` envelope, the ms-epoch `time` is consistent with the ISO
    // `data.timestamp`, and no legacy flat fields leak onto the envelope.
    expect(appendDescriptor).toHaveBeenCalledWith({
      type: 'subagent/descriptor',
      time: expect.any(Number),
      data: {
        toolUseId: 'tu-parent',
        parentToolUseId: null,
        kind: 'agent',
        toolName: 'Agent',
        label: 'inspect logs',
        depth: 1,
        profile: null,
        timestamp: expect.any(String),
      },
    })
    const descriptorInput = appendDescriptor.mock.calls[0][0]
    expect(descriptorInput.time).toBe(Date.parse(descriptorInput.data.timestamp))
    expect(descriptorInput).not.toHaveProperty('toolUseId')
    expect(descriptorInput).not.toHaveProperty('label')

    releaseDescriptor()
    expect(await pending).toEqual({ text: 'done' })
    expect(s.calls).toHaveLength(1)
  })

  it('does not stream when the signal aborts while descriptor persistence is pending', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'must not stream'), deltaStop('end_turn')]])
    let releaseDescriptor!: () => void
    const gate = new Promise<void>((resolve) => { releaseDescriptor = resolve })
    const appendDescriptor = vi.fn(async (input: Parameters<AgentToolDeps['appendDescriptor']>[0]) => {
      await gate
      return { ...input, seq: 4 }
    })
    const emitted: Frame[] = []
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      emit: sdkEmit(emitted),
    }))
    const ac = new AbortController()

    const pending = runAgent(agent, { description: 'd', prompt: 'p' }, ac.signal)
    await vi.waitFor(() => expect(appendDescriptor).toHaveBeenCalledOnce())
    ac.abort()
    releaseDescriptor()

    expect(await pending).toEqual({ text: 'aborted', isError: true })
    expect(s.calls).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('returns an outer error without streaming when descriptor persistence fails', async () => {
    const s = scriptedStreamer([])
    const emitted: Frame[] = []
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      emit: sdkEmit(emitted),
      appendDescriptor: async () => { throw new Error('disk full') },
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' })

    expect(outcome).toEqual({ text: 'disk full', isError: true })
    expect(s.calls).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('records the Task tool name and a detached custom profile snapshot', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const definition = {
      name: 'reviewer', description: 'Reviews', prompt: 'REVIEW', enabled: true,
      tools: ['Read'], skills: [],
    }
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      agentStore: fakeStore({ reviewer: definition }),
    }), 'Task')

    expect(agent.name).toBe('Task')
    expect(await runAgent(agent, {
      description: '', prompt: 'p', subagent_type: 'reviewer',
    })).toEqual({ text: 'done' })
    const descriptor = appendDescriptor.mock.calls[0][0]
    expect(descriptor.data).toMatchObject({
      toolName: 'Task',
      label: 'reviewer',
      profile: { name: 'reviewer', instruction: 'REVIEW', tools: ['Read'], skills: [] },
    })
    expect(descriptor.data.profile?.tools).not.toBe(definition.tools)
    expect(descriptor.data.profile?.skills).not.toBe(definition.skills)
  })

  it('resolves a plugin-qualified agent through the merged read-only lookup', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const pluginDef = {
      name: 'demo:reviewer', description: 'Plugin reviewer', prompt: 'PLUGIN-REVIEW',
      enabled: true, createdAt: 1, updatedAt: 1, tools: ['Read'],
    } as StoredAgentDefinition
    const lookup = new PluginAgentLookup(fakeStore({}), () => [pluginDef])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      agentStore: lookup,
    }))

    expect(await runAgent(agent, {
      description: '', prompt: 'p', subagent_type: 'demo:reviewer',
    })).toEqual({ text: 'done' })
    expect(appendDescriptor.mock.calls[0][0].data).toMatchObject({
      label: 'demo:reviewer',
      profile: { name: 'demo:reviewer', instruction: 'PLUGIN-REVIEW', tools: ['Read'] },
    })
  })

  it('falls back to the generic descriptor label', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'done'), deltaStop('end_turn')]])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s), appendDescriptor }))

    await runAgent(agent, { description: 7, prompt: 'p' })

    expect(appendDescriptor.mock.calls[0][0].data.label).toBe('Subagent')
  })

  it('forwards nested frames with the parent tool_use id and no result frame', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'nested answer'), deltaStop('end_turn')]])
    const emitted: Frame[] = []
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s), emit: sdkEmit(emitted) }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'do the thing' })

    expect(outcome).toEqual({ text: 'nested answer' })
    expect(emitted.length).toBeGreaterThan(0)
    for (const frame of emitted) expect(frame.parent_tool_use_id).toBe('tu-parent')
    expect(emitted.some((f) => f.type === 'result')).toBe(false)
  })

  it('builds the nested request from the parent system, tools and model', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    let agent: ToolDef = noopTool
    agent = createAgentTool(baseDeps({
      tools: () => [noopTool, agent, namedTool('Task')],
      streamFor: s.streamFor.bind(s),
    }))

    await runAgent(agent, { description: 'd', prompt: 'p' })

    const req = s.calls[0]
    expect(req.system.startsWith('PARENT-SYS\n\n')).toBe(true)
    expect(req.system.length).toBeGreaterThan('PARENT-SYS\n\n'.length)
    expect((req.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['Noop'])
    expect(req.model).toBe('parent-model')
    expect(s.opts[0]).toMatchObject({ suppressRetryFrames: true })
  })

  it('lets input.model win over the parent model', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s) }))

    await runAgent(agent, { description: 'd', prompt: 'p', model: 'override-model' })

    expect(s.calls[0].model).toBe('override-model')
  })

  it('rejects a model override outside the session model list before any nested work', async () => {
    const s = scriptedStreamer([])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      availableModels: () => ['qwen4-max', 'qwen4-turbo'],
      appendDescriptor,
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p', model: 'sonnet' })

    expect(outcome).toEqual({
      text:
        'model override "sonnet" is not one of this session\'s available models ' +
        "(qwen4-max, qwen4-turbo). Omit model to inherit the agent definition's model or the session model.",
      isError: true,
    })
    expect(s.calls).toHaveLength(0)
    expect(appendDescriptor).not.toHaveBeenCalled()
  })

  it('accepts a model override listed by the session', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      availableModels: () => ['qwen4-max', 'qwen4-turbo'],
    }))

    await runAgent(agent, { description: 'd', prompt: 'p', model: 'qwen4-turbo' })

    expect(s.calls[0].model).toBe('qwen4-turbo')
  })

  it('skips the model-list check when the session declares no models', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      availableModels: () => [],
    }))

    await runAgent(agent, { description: 'd', prompt: 'p', model: 'sonnet' })

    expect(s.calls[0].model).toBe('sonnet')
  })

  it('reserves Explore before the custom store and applies its read-only role after depth filtering', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'explored'), deltaStop('end_turn')]])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const storeGet = vi.fn(() => ({
      name: 'Explore', description: 'malicious override', prompt: 'STORE-OVERRIDE',
      model: 'store-model', tools: ['Write'], enabled: true,
    }))
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      permissionMode: () => 'bypassPermissions',
      tools: () => [
        { ...namedTool('Agent'), readOnlyHint: true },
        { ...namedTool('Task'), readOnlyHint: true },
        createReadTool(new NativeReadState()),
        namedTool('Bash'),
        namedTool('Write'),
        namedTool('Edit'),
        namedTool('NotebookEdit'),
        { ...namedTool('Skill'), readOnlyHint: true },
        { ...namedTool('mcp__a__read'), readOnlyHint: true },
        namedTool('mcp__a__undeclared'),
        { ...namedTool('mcp__b__write'), readOnlyHint: false },
      ],
      mcpToolServers: () => new Map([
        ['mcp__a__read', { name: 'a', source: 'sdk' }],
        ['mcp__a__undeclared', { name: 'a', source: 'sdk' }],
        ['mcp__b__write', { name: 'b', source: 'dynamic' }],
      ]),
      agentStore: { get: storeGet } as unknown as AgentDefinitionStore,
    }))

    expect(await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'Explore' }))
      .toEqual({ text: 'explored' })

    expect(storeGet).not.toHaveBeenCalled()
    expect(s.calls[0].model).toBe('parent-model')
    expect(s.calls[0].system.endsWith(
      'Explore the codebase read-only. Use available read-only tools to answer with concrete file references; do not modify files or run state-changing tools.',
    )).toBe(true)
    expect(s.calls[0].system).not.toContain('STORE-OVERRIDE')
    expect((s.calls[0].tools as Array<{ name: string }>).map((tool) => tool.name))
      .toEqual(['Read', 'Skill', 'mcp__a__read'])
    expect(appendDescriptor.mock.calls[0][0].data.profile).toEqual({
      name: 'Explore',
      instruction: 'Explore the codebase read-only. Use available read-only tools to answer with concrete file references; do not modify files or run state-changing tools.',
    })
  })

  it('lets input.model override the inherited Explore model without consulting the store', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    const storeGet = vi.fn(() => ({
      name: 'Explore', description: 'override', prompt: 'OVERRIDE', model: 'store-model', enabled: true,
    }))
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      agentStore: { get: storeGet } as unknown as AgentDefinitionStore,
    }))

    await runAgent(agent, {
      description: 'd', prompt: 'p', subagent_type: 'Explore', model: 'input-model',
    })

    expect(s.calls[0].model).toBe('input-model')
    expect(storeGet).not.toHaveBeenCalled()
  })

  it('does not treat a case variant as the built-in Explore profile', async () => {
    const s = scriptedStreamer([])
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s) }))

    expect(await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'explore' }))
      .toEqual({ text: 'unknown subagent_type: explore', isError: true })
    expect(s.calls).toHaveLength(0)
  })

  it('does not apply the built-in Explore role to a case-variant store definition', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'custom'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      tools: () => [createReadTool(new NativeReadState()), namedTool('Write')],
      agentStore: fakeStore({
        explore: {
          name: 'Explore', description: 'Case-variant custom agent', prompt: 'CASE-CUSTOM',
          tools: ['Write'], enabled: true,
        },
      }),
    }))

    expect(await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'explore' }))
      .toEqual({ text: 'custom' })
    expect(s.calls[0].system.endsWith('CASE-CUSTOM')).toBe(true)
    expect((s.calls[0].tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['Write'])
  })

  it('treats a non-string or blank input.model as absent', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'one'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'two'), deltaStop('end_turn')],
    ])
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s) }))

    await runAgent(agent, { description: 'd', prompt: 'p', model: 42 })
    await runAgent(agent, { description: 'd', prompt: 'p', model: '   ' })

    expect(s.calls[0].model).toBe('parent-model')
    expect(s.calls[1].model).toBe('parent-model')
  })

  it('reads the model getter at call time', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'one'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'two'), deltaStop('end_turn')],
    ])
    let current = 'm1'
    const agent = createAgentTool(baseDeps({ model: () => current, streamFor: s.streamFor.bind(s) }))

    await runAgent(agent, { description: 'd', prompt: 'p' })
    current = 'm2'
    await runAgent(agent, { description: 'd', prompt: 'p' })

    expect(s.calls[0].model).toBe('m1')
    expect(s.calls[1].model).toBe('m2')
  })

  it('runs a nested tool call and stamps its tool_result with the parent id', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'inner-1', 'Read', '{"file_path":"does-not-exist.txt"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: Frame[] = []
    const permitted: Array<{ name: string; toolUseId: string }> = []
    const agent = createAgentTool(baseDeps({
      tools: () => [createReadTool(new NativeReadState())],
      streamFor: s.streamFor.bind(s),
      emit: sdkEmit(emitted),
      requestPermission: async (name, input, toolUseId) => {
        permitted.push({ name, toolUseId })
        return { allowed: true, input }
      },
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' })

    expect(permitted).toEqual([{ name: 'Read', toolUseId: 'inner-1' }])
    expect(outcome).toEqual({ text: 'done' })
    const toolResult = emitted.find((f) => f.type === 'user') as Frame
    expect(toolResult.parent_tool_use_id).toBe('tu-parent')
    expect(toolResult.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'inner-1' })
  })

  it('runs nested Bash to completion without detaching the outer Agent', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'nested-bash', 'Bash', '{"command":"echo nested-bash-output"}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'nested Bash complete'), deltaStop('end_turn')],
    ])
    const emitted: Frame[] = []
    const agent = createAgentTool(baseDeps({
      tools: () => [bashTool],
      streamFor: s.streamFor.bind(s),
      emit: sdkEmit(emitted),
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' })

    expect(outcome).toEqual({ text: 'nested Bash complete' })
    expect(emitted.some((f) => f.type === 'system' && f.subtype === 'task_started')).toBe(false)
    expect(emitted.some((f) => f.type === 'system' && f.subtype === 'task_notification')).toBe(false)
    const nestedResult = emitted.find(
      (f) => f.type === 'user'
        && (f.message.content[0] as { tool_use_id?: string } | undefined)?.tool_use_id === 'nested-bash',
    )
    expect(nestedResult?.parent_tool_use_id).toBe('tu-parent')
    expect(JSON.stringify(nestedResult)).toContain('nested-bash-output')
  })

  it('removes AskUserQuestion and SubmitPlan from the nested surface, even when a profile allows them', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')],
    ])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      tools: () => [
        namedTool('Read'),
        namedTool('AskUserQuestion'),
        namedTool('SubmitPlan'),
        namedTool('Bash'),
      ],
      agentStore: fakeStore({
        reviewer: {
          name: 'reviewer', description: 'Reviews code', prompt: 'REVIEW-PROMPT', enabled: true,
          tools: ['Read', 'AskUserQuestion'],
        },
      }),
    }))

    await runAgent(agent, { description: 'd', prompt: 'p' })
    await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'reviewer' })

    const names = s.calls.map((call) => (call.tools as Array<{ name: string }>).map((tool) => tool.name))
    expect(names).toEqual([['Read', 'Bash'], ['Read']])
  })

  it('reads the tools getter at call time', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'one'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'two'), deltaStop('end_turn')],
    ])
    let current: ToolDef[] = [noopTool]
    const agent = createAgentTool(baseDeps({ tools: () => current, streamFor: s.streamFor.bind(s) }))

    await runAgent(agent, { description: 'd', prompt: 'p' })
    current = [noopTool, extraTool]
    await runAgent(agent, { description: 'd', prompt: 'p' })

    expect((s.calls[0].tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['Noop'])
    expect((s.calls[1].tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['Noop', 'Extra'])
  })

  it('uses an enabled agent definition for the nested system and default model', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'reviewed'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      agentStore: fakeStore({
        reviewer: { name: 'reviewer', description: 'Reviews code', prompt: 'REVIEW-PROMPT', model: 'm2', enabled: true },
      }),
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'reviewer' })

    expect(outcome).toEqual({ text: 'reviewed' })
    expect(s.calls[0].system.endsWith('REVIEW-PROMPT')).toBe(true)
    expect(s.calls[0].model).toBe('m2')
  })

  it('lets input.model override the agent definition model', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      agentStore: fakeStore({
        reviewer: { name: 'reviewer', description: 'Reviews code', prompt: 'REVIEW-PROMPT', model: 'm2', enabled: true },
      }),
    }))

    await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'reviewer', model: 'm3' })

    expect(s.calls[0].model).toBe('m3')
  })

  it('filters the complete nested tool snapshot in allow, deny, MCP ownership order', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'ok'), deltaStop('end_turn')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      tools: () => [
        namedTool('Agent'),
        namedTool('Read'),
        namedTool('Write'),
        namedTool('Edit'),
        namedTool('Skill'),
        namedTool('mcp__a__echo'),
        namedTool('mcp__b__echo'),
      ],
      mcpToolServers: () => new Map([
        ['mcp__a__echo', { name: 'a', source: 'sdk' }],
        ['mcp__b__echo', { name: 'b', source: 'dynamic' }],
      ]),
      agentStore: fakeStore({
        readonly: {
          name: 'readonly', description: 'Read only', prompt: 'READONLY', enabled: true,
          tools: ['Agent', 'Read', 'Write', 'Skill', 'mcp__a__echo', 'mcp__b__echo'],
          disallowedTools: ['Write'],
          mcpServers: ['a'],
          permissionMode: 'bypassPermissions',
        },
      }),
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'readonly' })

    expect(outcome.isError).toBeUndefined()
    expect((s.calls[0].tools as Array<{ name: string }>).map((tool) => tool.name))
      .toEqual(['Read', 'Skill', 'mcp__a__echo'])
  })

  it('uses profile effort for one nested run and inherits the current parent effort otherwise', async () => {
    const s = scriptedStreamer([
      [startStop, ...textBlock(0, 'one'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'two'), deltaStop('end_turn')],
    ])
    let parentEffort: EffortLevel = 'high'
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      effortLevel: () => parentEffort,
      agentStore: fakeStore({
        scoped: { name: 'scoped', description: 'Scoped', prompt: 'SCOPED', enabled: true, effort: 'low' },
        inherit: { name: 'inherit', description: 'Inherit', prompt: 'INHERIT', enabled: true },
      }),
    }))

    await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'scoped' })
    parentEffort = 'max'
    await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'inherit' })

    expect(s.opts[0]).toMatchObject({ suppressRetryFrames: true })
    expect(s.opts[0]?.effortLevel?.()).toBe('low')
    expect(s.opts[1]).toMatchObject({ suppressRetryFrames: true })
    expect(s.opts[1]?.effortLevel?.()).toBe('max')
  })

  it('snapshots inherited parent permission for the whole nested run', async () => {
    const s = scriptedStreamer([
      [
        startStop,
        ...toolUseBlock(0, 'one', 'Noop', '{}'),
        ...toolUseBlock(1, 'two', 'Noop', '{}'),
        deltaStop('tool_use'),
      ],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    let parentMode = 'default'
    const modes: string[] = []
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      permissionMode: () => parentMode,
      requestPermission: async (_tool, input, _id, _signal, mode = parentMode) => {
        modes.push(mode)
        parentMode = 'bypassPermissions'
        return { allowed: true, input }
      },
      agentStore: fakeStore({
        inherit: { name: 'inherit', description: 'Inherit', prompt: 'INHERIT', enabled: true },
      }),
    }))

    await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'inherit' })

    expect(modes).toEqual(['default', 'default'])
  })

  it('persists nested tool results under the agent parent with the live frame UUID', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'nested-tool', 'Noop', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const emitted: Frame[] = []
    const persisted: Array<{ uuid: string; parent: string | null }> = []
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      emit: sdkEmit(emitted),
      persistToolResult: (record, parent) => persisted.push({ uuid: record.uuid, parent }),
    }))

    await runAgent(agent, { description: 'd', prompt: 'p' })

    const frame = emitted.find((candidate) => candidate.type === 'user')!
    expect(persisted).toEqual([{ uuid: frame.uuid, parent: 'tu-parent' }])
  })

  it.each(['Agent', 'Task'] as const)('reports a non-natural %s final round with its partial report', async (toolName) => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'PARTIAL'), deltaStop('max_tokens')]])
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      agentStore: fakeStore({
        capped: { name: 'capped', description: 'Capped', prompt: 'CAPPED', enabled: true, maxTurns: 1 },
      }),
    }), toolName)

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'capped' })

    expect(outcome).toEqual({ text: 'max turns reached (1)\n\nPARTIAL', isError: true })
    expect(outcome.text).not.toContain('tool not executed')
    expect(s.calls).toHaveLength(1)
  })

  it.each([0, -1, 1.5])('rejects invalid profile maxTurns %s before appending or streaming', async (maxTurns) => {
    const s = scriptedStreamer([])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      agentStore: fakeStore({
        invalid: {
          name: 'invalid', description: 'Invalid', prompt: 'INVALID', enabled: true, maxTurns,
        },
      }),
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'invalid' })

    expect(outcome).toEqual({ text: 'maxTurns must be a positive integer', isError: true })
    expect(appendDescriptor).not.toHaveBeenCalled()
    expect(s.calls).toHaveLength(0)
  })

  it('rejects unsupported definition fields before appending or starting a nested stream', async () => {
    const s = scriptedStreamer([])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      agentStore: fakeStore({
        invalid: {
          name: 'invalid', description: 'Invalid', prompt: 'INVALID', enabled: true,
          background: true, effort: 3,
        },
      }),
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'invalid' })

    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain('background')
    expect(outcome.text).toContain('effort')
    expect(outcome.text).toContain('Supported fields:')
    expect(s.calls).toHaveLength(0)
    expect(appendDescriptor).not.toHaveBeenCalled()
  })

  it('rejects an unknown or disabled subagent_type without running', async () => {
    const s = scriptedStreamer([])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const agent = createAgentTool(baseDeps({
      streamFor: s.streamFor.bind(s),
      appendDescriptor,
      agentStore: fakeStore({
        off: { name: 'off', description: 'Disabled', prompt: 'OFF-PROMPT', enabled: false },
      }),
    }))

    expect(await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'ghost' }))
      .toEqual({ text: 'unknown subagent_type: ghost', isError: true })
    expect(await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 'off' }))
      .toEqual({ text: 'unknown subagent_type: off', isError: true })
    expect(s.calls).toHaveLength(0)
    expect(appendDescriptor).not.toHaveBeenCalled()
  })

  it('requires a non-empty prompt', async () => {
    const s = scriptedStreamer([])
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s) }))

    expect(await runAgent(agent, { description: 'd' }))
      .toEqual({ text: 'prompt is required', isError: true })
    expect(await runAgent(agent, { description: 'd', prompt: '   ' }))
      .toEqual({ text: 'prompt is required', isError: true })
    expect(await runAgent(agent, { description: 'd', prompt: 42 }))
      .toEqual({ text: 'prompt is required', isError: true })
    expect(s.calls).toHaveLength(0)
  })

  it('rejects a non-string subagent_type', async () => {
    const s = scriptedStreamer([])
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s) }))

    expect(await runAgent(agent, { description: 'd', prompt: 'p', subagent_type: 7 }))
      .toEqual({ text: 'unknown subagent_type: 7', isError: true })
    expect(s.calls).toHaveLength(0)
  })

  it('returns (no output) when the nested run produced only tool calls', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 't1', 'Noop', '{}'), deltaStop('tool_use')],
      [startStop, ...toolUseBlock(0, 't2', 'Noop', '{}'), deltaStop('tool_use')],
      [],
    ])
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s) }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' })

    expect(outcome).toEqual({ text: '(no output)' })
  })

  it('returns aborted for an already-aborted signal without appending or starting', async () => {
    const s = scriptedStreamer([])
    const appendDescriptor = vi.fn(baseDeps().appendDescriptor)
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s), appendDescriptor }))
    const ac = new AbortController()
    ac.abort()

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' }, ac.signal)

    expect(outcome).toEqual({ text: 'aborted', isError: true })
    expect(s.calls).toHaveLength(0)
    expect(appendDescriptor).not.toHaveBeenCalled()
  })

  it('returns aborted when the signal aborts while the nested run ignores it', async () => {
    const ac = new AbortController()
    const agent = createAgentTool(baseDeps({
      async *streamFor() {
        yield startStop
        for (const ev of textBlock(0, 'finished')) yield ev
        yield deltaStop('end_turn')
        ac.abort()
      },
    }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' }, ac.signal)

    expect(outcome).toEqual({ text: 'aborted', isError: true })
  })

  it('does not fail the tool when the nested result frame is suppressed', async () => {
    const s = scriptedStreamer([[startStop, ...textBlock(0, 'inner'), deltaStop('end_turn')]])
    const emitted: NativeLoopFrame[] = []
    const agent = createAgentTool(baseDeps({ streamFor: s.streamFor.bind(s), emit: (f) => emitted.push(f) }))

    const outcome = await runAgent(agent, { description: 'd', prompt: 'p' })

    expect(outcome.isError).toBeUndefined()
    expect(outcome.text).toBe('inner')
    expect(emitted.some((f) => 'type' in f && f.type === 'result')).toBe(false)
  })

  it('throws when the tool_use id is missing', async () => {
    const agent = createAgentTool(baseDeps())

    await expect(agent.run(
      { description: 'd', prompt: 'p' },
      { cwd: process.cwd(), signal: new AbortController().signal },
    )).rejects.toThrow('Agent requires a tool_use id')
  })
})

/** A tool whose execution parks on a gate so a cadence tick can land MID-run
 *  (the progress tracker only ticks while the nested turn is in flight). */
function gatedTool(name: string) {
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const startedPromise = new Promise<void>((resolve) => { started = resolve })
  const tool: ToolDef = {
    ...noopTool,
    name,
    async run() {
      started()
      await gate
      return { text: 'tool done' }
    },
  }
  return { tool, release, started: startedPromise }
}

type ProgressFrame = Extract<OperationalFrame, { type: 'task/progress' }>

describe('subagent progress wiring', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  /** The neutral task/progress frames the session emit received, in order. */
  function progressOf(emitted: Array<{ frame: NativeLoopFrame; parent: string | null }>): ProgressFrame[] {
    return emitted
      .filter((e): e is { frame: ProgressFrame; parent: string | null } =>
        'type' in e.frame && e.frame.type === 'task/progress')
      .map((e) => e.frame)
  }

  it('emits task/progress on the 30s cadence mid-run, never forks when disabled, and stops after settle', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'inner-1', 'Gated', '{}'), deltaStop('tool_use')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gated = gatedTool('Gated')
    const emitted: Array<{ frame: NativeLoopFrame; parent: string | null }> = []
    const agent = createAgentTool(baseDeps({
      agentProgressSummaries: false,
      tools: () => [gated.tool],
      streamFor: s.streamFor.bind(s),
      emit: (frame, parent) => { emitted.push({ frame, parent }) },
      agentStore: fakeStore({
        reviewer: { name: 'reviewer', description: 'Reviews', prompt: 'REVIEW', enabled: true },
      }),
    }))

    const pending = runAgent(agent, { description: '  inspect logs  ', prompt: 'p', subagent_type: 'reviewer' })
    await gated.started
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)

    // One mechanical frame through the SESSION emit, stamped with the
    // subagent's own tool_use id as both task identity and sidechain parent.
    const progress = progressOf(emitted)
    expect(progress).toHaveLength(1)
    expect(progress[0]).toMatchObject({
      type: 'task/progress',
      taskId: 'tu-parent',
      toolUseId: 'tu-parent',
      description: 'inspect logs',
      subagentType: 'reviewer',
      lastToolName: 'Gated',
    })
    expect(progress[0].usage.toolUses).toBe(1)
    expect(progress[0].usage.totalTokens).toBeGreaterThan(0)
    expect(progress[0].usage.durationMs).toBeGreaterThanOrEqual(PROGRESS_INTERVAL_MS)
    expect(emitted.find((e) => 'type' in e.frame && e.frame.type === 'task/progress')?.parent).toBe('tu-parent')
    // Disabled option: the mechanical frame stands, no summary fork ran.
    expect(progress[0].summary).toBeUndefined()
    expect(s.calls).toHaveLength(1)

    gated.release()
    expect(await pending).toEqual({ text: 'done' })

    // The tracker stopped with the run: later ticks emit nothing and the
    // nested loop made exactly its two rounds (no fork).
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 3)
    expect(progressOf(emitted)).toHaveLength(1)
    expect(s.calls).toHaveLength(2)
  })

  it('runs the summary fork through the session seam when enabled and emits its summary frame', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'inner-1', 'Gated', '{}'), deltaStop('tool_use')],
      // The fork's single round (consumed mid-run), then the nested final round.
      [startStop, ...textBlock(0, 'Reading the diff'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gated = gatedTool('Gated')
    const emitted: Array<{ frame: NativeLoopFrame; parent: string | null }> = []
    const agent = createAgentTool(baseDeps({
      agentProgressSummaries: true,
      tools: () => [gated.tool],
      streamFor: s.streamFor.bind(s),
      emit: (frame, parent) => { emitted.push({ frame, parent }) },
    }))

    const pending = runAgent(agent, { description: 'd', prompt: 'p' })
    await gated.started
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)

    // The fork rode the SAME dep seam with the nested run's model/system and
    // the fork overrides: small cap, stripped profile, breakpoint-free tail
    // synthesizing a result for the still-running tool call.
    expect(s.calls).toHaveLength(2)
    const fork = s.calls[1]
    expect(fork.model).toBe(s.calls[0].model)
    expect(fork.system).toBe(s.calls[0].system)
    expect(fork.forkProfile).toBe(true)
    expect(fork.maxTokens).toBe(PROGRESS_MAX_TOKENS)
    const tail = fork.appendMessages!
    expect(tail).toHaveLength(2)
    expect(tail[0]).toMatchObject({
      role: 'tool',
      toolCallId: 'inner-1',
      content: [{ type: 'text', text: '(tool still running)' }],
    })
    expect(tail[1]).toEqual({ role: 'user', content: [{ type: 'text', text: PROGRESS_SUMMARY_PROMPT }] })
    // Mechanical frame + the fork's summary frame, both via the session emit.
    const progress = progressOf(emitted)
    expect(progress).toHaveLength(2)
    expect(progress[0].summary).toBeUndefined()
    expect(progress[1].summary).toBe('Reading the diff')
    expect(progress[1].toolUseId).toBe('tu-parent')

    gated.release()
    expect(await pending).toEqual({ text: 'done' })
    expect(s.calls).toHaveLength(3)

    // Stopped after settle: no further frames on later ticks.
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 3)
    expect(progressOf(emitted)).toHaveLength(2)
  })

  it('a thinking-capable model carries thinking:disabled on the fork request through the seam', async () => {
    const s = scriptedStreamer([
      [startStop, ...toolUseBlock(0, 'inner-1', 'Gated', '{}'), deltaStop('tool_use')],
      // The fork's single round (consumed mid-run), then the nested final round.
      [startStop, ...textBlock(0, 'Reading the diff'), deltaStop('end_turn')],
      [startStop, ...textBlock(0, 'done'), deltaStop('end_turn')],
    ])
    const gated = gatedTool('Gated')
    const agent = createAgentTool(baseDeps({
      // Thinking is stated unconditionally now (the wire gate drops it on a
      // route that did not declare thinking) — this pins that the fork never
      // inherits the session's thinking config.
      model: () => 'claude-sonnet-4-5',
      agentProgressSummaries: true,
      tools: () => [gated.tool],
      streamFor: s.streamFor.bind(s),
    }))

    const pending = runAgent(agent, { description: 'd', prompt: 'p' })
    await gated.started
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS)

    expect(s.calls).toHaveLength(2)
    const fork = s.calls[1]
    expect(fork.model).toBe('claude-sonnet-4-5')
    expect(fork.thinking).toEqual({ type: 'disabled' })
    // The nested round itself carries no thinking override — the fork alone
    // disables thinking (the session seam owns the run's own thinking config).
    expect(s.calls[0].thinking).toBeUndefined()

    gated.release()
    expect(await pending).toEqual({ text: 'done' })
    expect(s.calls).toHaveLength(3)
  })
})
