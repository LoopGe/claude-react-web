// server/providers/native/e2e-background.test.ts
//
// Acceptance coverage for native mid-flight background tasks. Lifecycle
// controls are invoked on the live provider handle to exercise the capability's
// acceptance scenarios directly; a separate case covers the existing REST
// routes. The manager remains in the fixture so its pump folds exactly the
// TasksPanel state and durable task-result sidecar that production serves.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskRecordUi } from '../../../shared/tasks.js'
import { isTaskNotificationUserMessage } from '../../../shared/user-frames.js'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { buildApiRouter } from '../../routes/index.js'
import { ProviderRegistry } from '../registry.js'
import type { ProviderSessionHandle } from '../types.js'
import type { CanonicalEvent } from './canonical.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'

type Frame = Record<string, any>

type StreamRequest = {
  tools: Array<{ name: string }>
  messages: Array<{ role: string; content: unknown }>
  signal: AbortSignal
}

type StreamHandler = (req: StreamRequest, round: number) => CanonicalEvent[] | Promise<CanonicalEvent[]>

type LiveSession = {
  services: { handle: ProviderSessionHandle }
  runtime: {
    tasks: { tasks: Map<string, TaskRecordUi> }
    transcript: { subagentHistory: Frame[] }
  }
}

type Fixture = {
  provider: NativeProvider
  sm: SessionManager
  requests: StreamRequest[]
  setStream(handler: StreamHandler): void
}

const managers: SessionManager[] = []
const sessionIds: Array<{ sm: SessionManager; id: string }> = []
const dirs: string[] = []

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

function allowingCanUseTool(): NonNullable<Parameters<SessionManager['create']>[0]['canUseTool']> {
  const handler = async (_name: string, input: Record<string, unknown>) => ({
    behavior: 'allow' as const,
    updatedInput: input,
  })
  return handler as unknown as NonNullable<Parameters<SessionManager['create']>[0]['canUseTool']>
}

async function makeFixture(stateDir: string): Promise<Fixture> {
  const store = new SessionStore({ stateDir })
  await store.load()
  const provider = new NativeProvider({ stateDir, ports: makeNativePorts({ stateDir }) })
  const requests: StreamRequest[] = []
  let handler: StreamHandler = () => textTurn('unscripted response')
  provider._testStream = (async function* (req: StreamRequest) {
    requests.push({
      tools: req.tools,
      messages: structuredClone(req.messages),
      signal: req.signal,
    })
    for (const event of await handler(req, requests.length)) yield event
  }) as unknown as NativeProvider['_testStream']
  const registry = new ProviderRegistry()
  registry.register(provider)
  const sm = new SessionManager({ store, providers: registry })
  managers.push(sm)
  return { provider, sm, requests, setStream: (next) => { handler = next } }
}

async function createSession(fx: Fixture, cwd: string, title: string): Promise<string> {
  const info = await fx.sm.create({
    cwd,
    model: 'test-model',
    provider: 'native',
    title,
    canUseTool: allowingCanUseTool(),
  })
  sessionIds.push({ sm: fx.sm, id: info.id })
  return info.id
}

function liveSession(sm: SessionManager, id: string): LiveSession {
  return (sm as unknown as { sessions: Map<string, LiveSession> }).sessions.get(id)!
}

function collectFrames(sm: SessionManager, id: string): { frames: Frame[]; unsubscribe(): void } {
  const sub = sm.subscribe(id)
  const frames: Frame[] = []
  void (async () => {
    for await (const frame of sub.iterable) frames.push(frame as Frame)
  })()
  return { frames, unsubscribe: () => sub.unsubscribe() }
}

function toolResultBlocks(frames: Frame[], toolUseId: string): Array<Record<string, any>> {
  return frames.flatMap((frame) => {
    if (frame.type !== 'user' || !Array.isArray(frame.message?.content)) return []
    return frame.message.content.filter((block: Record<string, unknown>) =>
      block.type === 'tool_result' && block.tool_use_id === toolUseId,
    )
  })
}

function toolResultText(block: Record<string, any>): string {
  if (typeof block.content === 'string') return block.content
  if (!Array.isArray(block.content)) return ''
  return block.content.map((part: { text?: string }) => part.text ?? '').join('\n')
}

function topLevelResults(frames: Frame[]): Frame[] {
  return frames.filter((frame) => frame.type === 'result' && frame.parent_tool_use_id == null)
}

function taskNotifications(frames: Frame[], taskId: string): Frame[] {
  return frames.filter((frame) => frame.subtype === 'task_notification' && frame.task_id === taskId)
}

/** The model-facing half of a backgrounded settle: exactly one
 *  content-classified <task-notification> user injection, whose XML rides the
 *  continuation turn's request (the last scripted round in these tests). */
function expectNotificationInjection(fx: Fixture, frames: Frame[]): void {
  const injections = frames.filter((frame) => isTaskNotificationUserMessage(frame))
  expect(injections).toHaveLength(1)
  const continuation = JSON.stringify(fx.requests[fx.requests.length - 1].messages)
  expect(continuation).toContain('<task-notification>')
}

function isNestedRequest(req: StreamRequest): boolean {
  return !req.tools.some((tool) => tool.name === 'Agent')
}

async function controlledBash(cwd: string, name: string) {
  const script = join(cwd, `${name}.cjs`)
  const started = join(cwd, `${name}.started`)
  const releasePath = join(cwd, `${name}.release`)
  const output = `${name.toUpperCase()}-FINAL-OUTPUT`
  await writeFile(script, [
    "const fs = require('node:fs')",
    'const [started, release, output] = process.argv.slice(2)',
    "fs.writeFileSync(started, 'started')",
    'const timer = setInterval(() => {',
    '  if (!fs.existsSync(release)) return',
    '  clearInterval(timer)',
    '  console.log(output)',
    '}, 10)',
  ].join('\n'), 'utf8')
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`
  return {
    command: `node ${quote(script)} ${quote(started)} ${quote(releasePath)} ${quote(output)}`,
    started,
    output,
    async release() { await writeFile(releasePath, 'release', 'utf8') },
  }
}

async function waitForFile(path: string): Promise<void> {
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 5000 })
}

afterEach(async () => {
  for (const { sm, id } of sessionIds) {
    try { await sm.delete(id) } catch { /* already removed by shutdown */ }
  }
  sessionIds.length = 0
  for (const sm of managers) await sm.shutdown()
  managers.length = 0
  await new Promise((resolve) => setTimeout(resolve, 80))
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  dirs.length = 0
})

describe('native background task acceptance through direct provider handles', () => {
  it('detaches Bash, continues the parent, and agrees on final output in TasksPanel and TaskOutput', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-background-bash-'))
    dirs.push(dir)
    const bash = await controlledBash(dir, 'bash-detach')
    const fx = await makeFixture(dir)
    fx.setStream((_req, round) => {
      if (round === 1) return toolUseTurn('bash-detach', 'Bash', { command: bash.command })
      if (round === 2) return textTurn('PARENT-AFTER-BASH')
      // The settle's <task-notification> continuation reads the finished run.
      if (round === 3) return toolUseTurn('read-bash-output', 'TaskOutput', { task_id: 'bash-detach' })
      return textTurn('AFTER-NOTIFICATION')
    })
    const id = await createSession(fx, dir, 'bash-detach')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)
    const handle = liveSession(fx.sm, id).services.handle

    try {
      await fx.sm.send(id, 'run and retrieve a command')
      await waitForFile(bash.started)
      await expect(handle.backgroundTasks!('bash-detach')).resolves.toBe(true)
      await vi.waitFor(() => expect(fx.requests).toHaveLength(2), { timeout: 5000 })
      const acknowledgements = toolResultBlocks(frames, 'bash-detach')
      expect(acknowledgements).toHaveLength(1)
      expect(acknowledgements[0].is_error).toBe(false)
      expect(toolResultText(acknowledgements[0])).toContain('TaskOutput')
      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      await bash.release()
      // TaskOutput cannot wait, so the parent turn ends; the settle injects a
      // <task-notification> continuation turn that reads the finished output.
      await vi.waitFor(() => {
        expect(taskNotifications(frames, 'bash-detach')).toHaveLength(1)
        expect(topLevelResults(frames)).toHaveLength(2)
      }, { timeout: 5000 })

      const panel = liveSession(fx.sm, id).runtime.tasks.tasks.get('bash-detach')
      expect(panel).toMatchObject({ status: 'completed', isBackgrounded: true })
      expect(panel?.result).toContain(bash.output)
      const outputResults = toolResultBlocks(frames, 'read-bash-output')
      expect(outputResults).toHaveLength(1)
      expect(outputResults[0].is_error).toBe(false)
      expect(toolResultText(outputResults[0])).toContain(panel!.result!)
      expect(toolResultBlocks(frames, 'bash-detach')).toHaveLength(1)
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(2)
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-BASH')
      expect(topLevelResults(frames)[1].result).toBe('AFTER-NOTIFICATION')
    } finally {
      await bash.release()
      unsubscribe()
    }
  }, 30000)

  it('detaches Agent, preserves sidechain parentage, and publishes its real report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-background-agent-'))
    dirs.push(dir)
    const fx = await makeFixture(dir)
    let nestedRounds = 0
    let markNestedStarted!: () => void
    const nestedStarted = new Promise<void>((resolve) => { markNestedStarted = resolve })
    let releaseNested!: () => void
    const nestedGate = new Promise<void>((resolve) => { releaseNested = resolve })
    fx.setStream(async (req) => {
      if (isNestedRequest(req)) {
        nestedRounds++
        markNestedStarted()
        await nestedGate
        return textTurn('REAL-AGENT-REPORT')
      }
      return nestedRounds === 0
        ? toolUseTurn('agent-detach', 'Agent', { description: 'background research', prompt: 'inspect' })
        : textTurn('PARENT-AFTER-AGENT')
    })
    const id = await createSession(fx, dir, 'agent-detach')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)
    const handle = liveSession(fx.sm, id).services.handle

    try {
      await fx.sm.send(id, 'delegate research')
      await nestedStarted
      await expect(handle.backgroundTasks!('agent-detach')).resolves.toBe(true)
      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      const acknowledgements = toolResultBlocks(frames, 'agent-detach')
      expect(acknowledgements).toHaveLength(1)
      expect(acknowledgements[0].is_error).toBe(false)
      expect(toolResultText(acknowledgements[0])).toContain('TaskOutput')
      releaseNested()
      // The backgrounded settle injects a <task-notification> continuation
      // turn (CLI parity): the parent result plus the continuation result.
      await vi.waitFor(() => {
        expect(taskNotifications(frames, 'agent-detach')).toHaveLength(1)
        expect(topLevelResults(frames)).toHaveLength(2)
      }, { timeout: 5000 })

      const notifications = taskNotifications(frames, 'agent-detach')
      expect(notifications[0].result).toBe('REAL-AGENT-REPORT')
      expect(notifications[0].result).not.toContain('running in the background')
      const sidechain = frames.filter((frame) => frame.parent_tool_use_id != null)
      expect(sidechain.length).toBeGreaterThan(0)
      expect(sidechain.every((frame) => frame.parent_tool_use_id === 'agent-detach')).toBe(true)
      expect(liveSession(fx.sm, id).runtime.transcript.subagentHistory.every(
        (frame) => frame.parent_tool_use_id === 'agent-detach',
      )).toBe(true)
      expect(toolResultBlocks(frames, 'agent-detach')).toHaveLength(1)
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(2)
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-AGENT')
    } finally {
      releaseNested()
      unsubscribe()
    }
  }, 30000)

  it('detaches nested Bash without detaching the foreground outer Agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-background-nested-'))
    dirs.push(dir)
    const bash = await controlledBash(dir, 'nested-bash')
    const fx = await makeFixture(dir)
    let parentRounds = 0
    let nestedRounds = 0
    fx.setStream((req) => {
      if (isNestedRequest(req)) {
        nestedRounds++
        return nestedRounds === 1
          ? toolUseTurn('nested-bash', 'Bash', { command: bash.command })
          : textTurn('OUTER-AGENT-REPORT')
      }
      parentRounds++
      return parentRounds === 1
        ? toolUseTurn('outer-agent', 'Agent', { description: 'nested command', prompt: 'run one command' })
        : textTurn('PARENT-AFTER-NESTED')
    })
    const id = await createSession(fx, dir, 'nested-detach')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)
    const handle = liveSession(fx.sm, id).services.handle

    try {
      await fx.sm.send(id, 'run a nested command')
      await waitForFile(bash.started)
      await expect(handle.backgroundTasks!('nested-bash')).resolves.toBe(true)
      await vi.waitFor(() => expect(nestedRounds).toBe(2), { timeout: 5000 })
      await expect(handle.stopTask!('outer-agent')).rejects.toThrow('not backgrounded')
      // The outer Agent stays foreground: it has a live task record (foreground
      // subagents appear in the panel — claude parity) but is NOT backgrounded,
      // so detaching the nested Bash did not detach it.
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('outer-agent')).toMatchObject({ isBackgrounded: false })
      // The foreground Agent may already have emitted its REAL report (its
      // nested round completed while the detached Bash keeps running), but it
      // must never have received a detach acknowledgement.
      expect(
        toolResultBlocks(frames, 'outer-agent').every((block) => toolResultText(block) === 'OUTER-AGENT-REPORT'),
      ).toBe(true)
      const acknowledgements = toolResultBlocks(frames, 'nested-bash')
      expect(acknowledgements).toHaveLength(1)
      expect(toolResultText(acknowledgements[0])).toContain('TaskOutput')
      await bash.release()
      // The nested settle injects a <task-notification> continuation turn on
      // the MAIN thread once the parent settles (CLI parity).
      await vi.waitFor(() => {
        expect(topLevelResults(frames)).toHaveLength(2)
        expect(taskNotifications(frames, 'nested-bash')).toHaveLength(1)
      }, { timeout: 5000 })

      const outerResults = toolResultBlocks(frames, 'outer-agent')
      expect(outerResults).toHaveLength(1)
      expect(toolResultText(outerResults[0])).toBe('OUTER-AGENT-REPORT')
      expect(toolResultBlocks(frames, 'nested-bash')).toHaveLength(1)
      const nestedResults = frames.filter((frame) =>
        frame.type === 'user' && frame.message?.content?.[0]?.tool_use_id === 'nested-bash',
      )
      expect(nestedResults).toHaveLength(1)
      expect(nestedResults[0].parent_tool_use_id).toBe('outer-agent')
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(2)
    } finally {
      await bash.release()
      unsubscribe()
    }
  }, 30000)

  it('keeps detached work alive across parent interrupt and terminates it with task Stop', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-background-stop-'))
    dirs.push(dir)
    const bash = await controlledBash(dir, 'interrupt-stop')
    const fx = await makeFixture(dir)
    fx.setStream(async (req, round) => {
      if (round === 1) return toolUseTurn('interrupt-stop', 'Bash', { command: bash.command })
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) resolve()
        else req.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      throw new Error('parent stream interrupted')
    })
    const id = await createSession(fx, dir, 'interrupt-stop')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)
    const handle = liveSession(fx.sm, id).services.handle

    try {
      await fx.sm.send(id, 'detach then interrupt')
      await waitForFile(bash.started)
      await expect(handle.backgroundTasks!('interrupt-stop')).resolves.toBe(true)
      await vi.waitFor(() => expect(fx.requests).toHaveLength(2), { timeout: 5000 })
      await handle.interrupt!()
      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      expect(topLevelResults(frames)[0].result).toBe('interrupted by user')
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('interrupt-stop')?.status).toBe('running')
      expect(taskNotifications(frames, 'interrupt-stop')).toHaveLength(0)

      await handle.stopTask!('interrupt-stop')
      await vi.waitFor(() => {
        expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('interrupt-stop')?.status).toBe('stopped')
      }, { timeout: 5000 })
      const notifications = taskNotifications(frames, 'interrupt-stop')
      expect(notifications).toHaveLength(1)
      expect(notifications[0].status).toBe('stopped')
      expect(toolResultBlocks(frames, 'interrupt-stop')).toHaveLength(1)
      expect(toolResultText(toolResultBlocks(frames, 'interrupt-stop')[0])).toContain('TaskOutput')
      expect(topLevelResults(frames)).toHaveLength(1)
    } finally {
      await bash.release()
      unsubscribe()
    }
  }, 30000)

  it('settles detached work on destroy, hides never-detached calls, and forgets old TaskOutput ids on resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-background-restart-'))
    dirs.push(dir)
    const detached = await controlledBash(dir, 'restart-detached')
    const foreground = await controlledBash(dir, 'restart-foreground')
    const first = await makeFixture(dir)
    first.setStream((_req, round) => round === 1
      ? toolUseTurn('restart-detached', 'Bash', { command: detached.command })
      : textTurn('unused detached follow-up'))
    const detachedId = await createSession(first, dir, 'restart-detached')
    const detachedFrames = collectFrames(first.sm, detachedId)
    await first.sm.send(detachedId, 'detach before restart')
    await waitForFile(detached.started)
    const detachedHandle = liveSession(first.sm, detachedId).services.handle
    await expect(detachedHandle.backgroundTasks!('restart-detached')).resolves.toBe(true)
    // The launch-ack tool_result is emitted by the loop continuation after the
    // detach resolves; the wrapped handle's async projection delivers it a
    // microtask later, so wait for it rather than racing the detach resolution.
    await vi.waitFor(() => expect(toolResultBlocks(detachedFrames.frames, 'restart-detached')).toHaveLength(1))
    await vi.waitFor(() => {
      expect(liveSession(first.sm, detachedId).runtime.tasks.tasks.get('restart-detached')).toMatchObject({
        status: 'running',
        isBackgrounded: true,
      })
      expect(topLevelResults(detachedFrames.frames)).toHaveLength(1)
    }, { timeout: 5000 })

    first.requests.length = 0
    first.setStream((_req, round) => round === 1
      ? toolUseTurn('restart-foreground', 'Bash', { command: foreground.command })
      : textTurn('unused foreground follow-up'))
    const foregroundId = await createSession(first, dir, 'restart-foreground')
    const foregroundFrames = collectFrames(first.sm, foregroundId)
    await first.sm.send(foregroundId, 'destroy a foreground call')
    await waitForFile(foreground.started)
    expect(liveSession(first.sm, foregroundId).runtime.tasks.tasks.size).toBe(0)

    await first.sm.shutdown()
    detachedFrames.unsubscribe()
    foregroundFrames.unsubscribe()
    expect(toolResultBlocks(foregroundFrames.frames, 'restart-foreground')).toHaveLength(0)
    expect(topLevelResults(detachedFrames.frames)).toHaveLength(1)
    expect(topLevelResults(foregroundFrames.frames).length).toBeLessThanOrEqual(1)

    const resumed = await makeFixture(dir)
    let resumedRounds = 0
    resumed.setStream(() => {
      resumedRounds++
      return resumedRounds === 1
        ? toolUseTurn('old-task-output', 'TaskOutput', { task_id: 'restart-detached' })
        : textTurn('RESTART-LOOKUP-DONE')
    })
    const resumedInfo = await resumed.sm.resume(detachedId, { permissionMode: 'bypassPermissions' })
    sessionIds.push({ sm: resumed.sm, id: resumedInfo.id })
    const resumedForeground = await resumed.sm.resume(foregroundId)
    sessionIds.push({ sm: resumed.sm, id: resumedForeground.id })
    expect(liveSession(resumed.sm, foregroundId).runtime.tasks.tasks.size).toBe(0)
    await vi.waitFor(() => {
      expect(liveSession(resumed.sm, detachedId).runtime.tasks.tasks.get('restart-detached')).toBeDefined()
    }, { timeout: 5000 })
    const historical = liveSession(resumed.sm, detachedId).runtime.tasks.tasks.get('restart-detached')
    expect(historical?.status).toBe('stopped')
    expect([...liveSession(resumed.sm, detachedId).runtime.tasks.tasks.values()].every(
      (task) => ['completed', 'failed', 'killed', 'stopped'].includes(task.status),
    )).toBe(true)

    const afterRestart = collectFrames(resumed.sm, detachedId)
    await resumed.sm.send(detachedId, 'read the old task')
    await vi.waitFor(() => expect(topLevelResults(afterRestart.frames)).toHaveLength(1), { timeout: 5000 })
    const oldOutput = toolResultBlocks(afterRestart.frames, 'old-task-output')
    expect(oldOutput).toHaveLength(1)
    expect(oldOutput[0].is_error).toBe(true)
    expect(toolResultText(oldOutput[0])).toContain('Unknown or expired task restart-detached')
    expect(liveSession(resumed.sm, detachedId).runtime.tasks.tasks.get('restart-detached')).toEqual(historical)
    expect(toolResultBlocks(
      [...detachedFrames.frames, ...afterRestart.frames],
      'restart-detached',
    )).toHaveLength(1)
    expect(topLevelResults(afterRestart.frames)).toHaveLength(1)
    expect(liveSession(resumed.sm, foregroundId).runtime.tasks.tasks.size).toBe(0)
    afterRestart.unsubscribe()
  }, 30000)

  it('backgrounds Bash via run_in_background with no host detach call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-model-bg-bash-'))
    dirs.push(dir)
    const bash = await controlledBash(dir, 'model-bg-bash')
    const fx = await makeFixture(dir)
    fx.setStream((_req, round) => {
      if (round === 1) {
        return toolUseTurn('model-bg-bash', 'Bash', { command: bash.command, run_in_background: true })
      }
      if (round === 2) return textTurn('PARENT-AFTER-MODEL-BG')
      // The settle's <task-notification> continuation reads the finished run.
      if (round === 3) return toolUseTurn('read-model-bg', 'TaskOutput', { task_id: 'model-bg-bash' })
      return textTurn('AFTER-NOTIFICATION')
    })
    const id = await createSession(fx, dir, 'model-bg-bash')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    try {
      await fx.sm.send(id, 'run a command in the background')
      // No handle.backgroundTasks / REST call anywhere in this test: the
      // model's run_in_background:true is the ONLY detach trigger.
      await waitForFile(bash.started)
      await vi.waitFor(() => expect(fx.requests).toHaveLength(2), { timeout: 5000 })
      const acknowledgements = toolResultBlocks(frames, 'model-bg-bash')
      expect(acknowledgements).toHaveLength(1)
      expect(acknowledgements[0].is_error).toBe(false)
      expect(toolResultText(acknowledgements[0])).toContain('TaskOutput')
      // A foreground shell emits NO task frame (claude parity), so a panel
      // record at all proves the detach's task/started(isBackgrounded:true)
      // was emitted and folded.
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('model-bg-bash')).toMatchObject({
        status: 'running',
        isBackgrounded: true,
      })
      expect(taskNotifications(frames, 'model-bg-bash')).toHaveLength(0)

      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      await bash.release()
      // TaskOutput cannot wait, so the parent turn ends; the settle injects a
      // <task-notification> continuation turn that reads the finished output.
      await vi.waitFor(() => {
        expect(taskNotifications(frames, 'model-bg-bash')).toHaveLength(1)
        expect(topLevelResults(frames)).toHaveLength(2)
      }, { timeout: 5000 })
      const panel = liveSession(fx.sm, id).runtime.tasks.tasks.get('model-bg-bash')
      expect(panel).toMatchObject({ status: 'completed', isBackgrounded: true })
      expect(panel?.result).toContain(bash.output)
      const outputResults = toolResultBlocks(frames, 'read-model-bg')
      expect(outputResults).toHaveLength(1)
      expect(outputResults[0].is_error).toBe(false)
      expect(toolResultText(outputResults[0])).toContain(panel!.result!)
      expect(toolResultBlocks(frames, 'model-bg-bash')).toHaveLength(1)
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(2)
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-MODEL-BG')
      expect(topLevelResults(frames)[1].result).toBe('AFTER-NOTIFICATION')
    } finally {
      await bash.release()
      unsubscribe()
    }
  }, 30000)

  it('stops a detached Bash through a model TaskStop call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-model-task-stop-'))
    dirs.push(dir)
    const bash = await controlledBash(dir, 'model-task-stop')
    const fx = await makeFixture(dir)
    fx.setStream(async (_req, round) => {
      if (round === 1) {
        return toolUseTurn('model-task-stop', 'Bash', { command: bash.command, run_in_background: true })
      }
      if (round === 2) {
        // The stop must land on a LIVE process: wait for the spawned shell's
        // own start marker before the model asks to stop it.
        await waitForFile(bash.started)
        return toolUseTurn('stop-model-task', 'TaskStop', { task_id: 'model-task-stop' })
      }
      return textTurn('PARENT-AFTER-STOP')
    })
    const id = await createSession(fx, dir, 'model-task-stop')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    try {
      await fx.sm.send(id, 'run then stop a background command')
      // No handle.stopTask / REST call anywhere in this test: the model's
      // TaskStop tool call is the ONLY stop trigger.
      await vi.waitFor(() => expect(fx.requests).toHaveLength(2), { timeout: 5000 })
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('model-task-stop')).toMatchObject({
        status: 'running',
        isBackgrounded: true,
      })
      // The TaskStop call settles the task MID-TURN (round 2), so the stopped
      // notification injects at round 3's boundary (Task 10): one turn whose
      // last request carries the XML, not a separate idle continuation.
      await vi.waitFor(() => {
        expect(topLevelResults(frames)).toHaveLength(1)
        expect(taskNotifications(frames, 'model-task-stop')).toHaveLength(1)
      }, { timeout: 5000 })
      expect(taskNotifications(frames, 'model-task-stop')[0].status).toBe('stopped')
      const stopResults = toolResultBlocks(frames, 'stop-model-task')
      expect(stopResults).toHaveLength(1)
      expect(stopResults[0].is_error).toBe(false)
      expect(toolResultText(stopResults[0])).toContain('stopped')
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('model-task-stop')).toMatchObject({
        status: 'stopped',
        isBackgrounded: true,
      })
      // The Bash call keeps its single launch-ack tool_result; the stop never
      // produces a second result for it.
      expect(toolResultBlocks(frames, 'model-task-stop')).toHaveLength(1)
      expect(toolResultText(toolResultBlocks(frames, 'model-task-stop')[0])).toContain('TaskOutput')
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(1)
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-STOP')
    } finally {
      await bash.release()
      unsubscribe()
    }
  }, 30000)

  it('backgrounds Agent via run_in_background and publishes its real report on settle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-model-bg-agent-'))
    dirs.push(dir)
    const fx = await makeFixture(dir)
    let parentRounds = 0
    let markNestedStarted!: () => void
    const nestedStarted = new Promise<void>((resolve) => { markNestedStarted = resolve })
    let releaseNested!: () => void
    const nestedGate = new Promise<void>((resolve) => { releaseNested = resolve })
    fx.setStream(async (req) => {
      if (isNestedRequest(req)) {
        markNestedStarted()
        await nestedGate
        return textTurn('MODEL-BG-AGENT-REPORT')
      }
      // The detach resolves the parent BEFORE the nested request starts, so
      // the parent script keys on its own round count, not the nested one.
      parentRounds++
      return parentRounds === 1
        ? toolUseTurn('model-bg-agent', 'Agent', {
            description: 'background research', prompt: 'inspect', run_in_background: true,
          })
        : textTurn('PARENT-AFTER-MODEL-BG-AGENT')
    })
    const id = await createSession(fx, dir, 'model-bg-agent')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    try {
      await fx.sm.send(id, 'delegate research in the background')
      // No host detach call: run_in_background:true alone detaches the Agent.
      await nestedStarted
      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      const acknowledgements = toolResultBlocks(frames, 'model-bg-agent')
      expect(acknowledgements).toHaveLength(1)
      expect(acknowledgements[0].is_error).toBe(false)
      expect(toolResultText(acknowledgements[0])).toContain('TaskOutput')
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('model-bg-agent')).toMatchObject({
        status: 'running',
        isBackgrounded: true,
      })
      expect(taskNotifications(frames, 'model-bg-agent')).toHaveLength(0)

      releaseNested()
      // The backgrounded settle injects a <task-notification> continuation
      // turn (CLI parity): the parent result plus the continuation result.
      await vi.waitFor(() => {
        expect(taskNotifications(frames, 'model-bg-agent')).toHaveLength(1)
        expect(topLevelResults(frames)).toHaveLength(2)
      }, { timeout: 5000 })
      const notifications = taskNotifications(frames, 'model-bg-agent')
      expect(notifications[0].result).toBe('MODEL-BG-AGENT-REPORT')
      expect(notifications[0].result).not.toContain('running in the background')
      const sidechain = frames.filter((frame) => frame.parent_tool_use_id != null)
      expect(sidechain.length).toBeGreaterThan(0)
      expect(sidechain.every((frame) => frame.parent_tool_use_id === 'model-bg-agent')).toBe(true)
      expect(toolResultBlocks(frames, 'model-bg-agent')).toHaveLength(1)
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(2)
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-MODEL-BG-AGENT')
    } finally {
      releaseNested()
      unsubscribe()
    }
  }, 30000)

  it('keeps Agent foreground when run_in_background is absent or false and returns the report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-model-fg-agent-'))
    dirs.push(dir)
    const fx = await makeFixture(dir)
    let parentRounds = 0
    let nestedRounds = 0
    fx.setStream((req) => {
      if (isNestedRequest(req)) {
        nestedRounds++
        return textTurn(nestedRounds === 1 ? 'FG-REPORT-ABSENT' : 'FG-REPORT-FALSE')
      }
      parentRounds++
      if (parentRounds === 1) {
        return toolUseTurn('fg-agent-absent', 'Agent', { description: 'foreground absent', prompt: 'inspect' })
      }
      if (parentRounds === 2) {
        return toolUseTurn('fg-agent-false', 'Agent', {
          description: 'foreground false', prompt: 'inspect', run_in_background: false,
        })
      }
      return textTurn('PARENT-AFTER-FOREGROUND')
    })
    const id = await createSession(fx, dir, 'model-fg-agent')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    try {
      await fx.sm.send(id, 'delegate two foreground subtasks')
      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      // The established foreground contract: the tool_result IS the subagent
      // report, never a detach acknowledgement.
      for (const [callId, report] of [
        ['fg-agent-absent', 'FG-REPORT-ABSENT'],
        ['fg-agent-false', 'FG-REPORT-FALSE'],
      ] as const) {
        const results = toolResultBlocks(frames, callId)
        expect(results).toHaveLength(1)
        expect(results[0].is_error).toBe(false)
        expect(toolResultText(results[0])).toBe(report)
        expect(liveSession(fx.sm, id).runtime.tasks.tasks.get(callId)).toMatchObject({
          status: 'completed',
          isBackgrounded: false,
        })
      }
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-FOREGROUND')
    } finally {
      unsubscribe()
    }
  }, 30000)

  it('enables the existing background and stop routes without changing their response shapes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-background-routes-'))
    dirs.push(dir)
    const bash = await controlledBash(dir, 'route-stop')
    const fx = await makeFixture(dir)
    fx.setStream((_req, round) => round === 1
      ? toolUseTurn('route-stop', 'Bash', { command: bash.command })
      : textTurn('ROUTE-PARENT-DONE'))
    const id = await createSession(fx, dir, 'route-stop')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)
    const app = buildApiRouter(fx.sm)

    try {
      await fx.sm.send(id, 'detach and stop through REST')
      await waitForFile(bash.started)
      const backgroundResponse = await app.request(`/sessions/${id}/tasks/background`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolUseId: 'route-stop' }),
      })
      expect(backgroundResponse.status).toBe(200)
      expect(await backgroundResponse.json()).toEqual({ ok: true, backgrounded: true })
      // Let the parent turn settle BEFORE stopping, so the stopped notification
      // delivers as a deterministic idle continuation turn — otherwise the stop
      // settle races the parent's last round boundary (mid-turn vs idle).
      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      const stopResponse = await app.request(`/sessions/${id}/tasks/route-stop/stop`, { method: 'POST' })
      expect(stopResponse.status).toBe(200)
      expect(await stopResponse.json()).toEqual({ ok: true })

      // The stopped settle injects a <task-notification> continuation turn
      // (CLI parity), so the parent result plus the continuation result land.
      await vi.waitFor(() => {
        expect(topLevelResults(frames)).toHaveLength(2)
        expect(taskNotifications(frames, 'route-stop')).toHaveLength(1)
      }, { timeout: 5000 })
      expect(taskNotifications(frames, 'route-stop')[0].status).toBe('stopped')
      expect(toolResultBlocks(frames, 'route-stop')).toHaveLength(1)
      expect(toolResultText(toolResultBlocks(frames, 'route-stop')[0])).toContain('TaskOutput')
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)).toHaveLength(2)
      expect(topLevelResults(frames)[0].result).toBe('ROUTE-PARENT-DONE')
    } finally {
      await bash.release()
      unsubscribe()
    }
  }, 30000)
})

describe.runIf(process.platform === 'win32')('native background task acceptance: PowerShell', () => {
  it('backgrounds PowerShell via run_in_background and reports its output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-model-bg-ps-'))
    dirs.push(dir)
    const started = join(dir, 'ps-bg.started')
    const releasePath = join(dir, 'ps-bg.release')
    const output = 'PS-BG-FINAL-OUTPUT'
    const quote = (path: string) => `'${path.replaceAll("'", "''")}'`
    const command = `New-Item -ItemType File -Path ${quote(started)} -Force | Out-Null; `
      + `while (-not (Test-Path ${quote(releasePath)})) { Start-Sleep -Milliseconds 50 }; `
      + `Write-Output '${output}'`
    const fx = await makeFixture(dir)
    fx.setStream((_req, round) => {
      if (round === 1) {
        return toolUseTurn('model-bg-ps', 'PowerShell', { command, run_in_background: true })
      }
      if (round === 2) return textTurn('PARENT-AFTER-PS-BG')
      // The settle's <task-notification> continuation reads the finished run.
      if (round === 3) return toolUseTurn('read-model-bg-ps', 'TaskOutput', { task_id: 'model-bg-ps' })
      return textTurn('AFTER-PS-NOTIFICATION')
    })
    const id = await createSession(fx, dir, 'model-bg-ps')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    try {
      await fx.sm.send(id, 'run a PowerShell command in the background')
      await waitForFile(started)
      await vi.waitFor(() => expect(fx.requests).toHaveLength(2), { timeout: 5000 })
      const acknowledgements = toolResultBlocks(frames, 'model-bg-ps')
      expect(acknowledgements).toHaveLength(1)
      expect(acknowledgements[0].is_error).toBe(false)
      expect(toolResultText(acknowledgements[0])).toContain('TaskOutput')
      expect(liveSession(fx.sm, id).runtime.tasks.tasks.get('model-bg-ps')).toMatchObject({
        status: 'running',
        isBackgrounded: true,
      })
      expect(taskNotifications(frames, 'model-bg-ps')).toHaveLength(0)

      await vi.waitFor(() => expect(topLevelResults(frames)).toHaveLength(1), { timeout: 5000 })
      await writeFile(releasePath, 'release', 'utf8')
      await vi.waitFor(() => {
        expect(taskNotifications(frames, 'model-bg-ps')).toHaveLength(1)
        expect(topLevelResults(frames)).toHaveLength(2)
      }, { timeout: 10000 })
      const panel = liveSession(fx.sm, id).runtime.tasks.tasks.get('model-bg-ps')
      expect(panel).toMatchObject({ status: 'completed', isBackgrounded: true })
      expect(panel?.result).toContain(output)
      const outputResults = toolResultBlocks(frames, 'read-model-bg-ps')
      expect(outputResults).toHaveLength(1)
      expect(outputResults[0].is_error).toBe(false)
      expect(toolResultText(outputResults[0])).toContain(panel!.result!)
      expectNotificationInjection(fx, frames)
      expect(topLevelResults(frames)[0].result).toBe('PARENT-AFTER-PS-BG')
      expect(topLevelResults(frames)[1].result).toBe('AFTER-PS-NOTIFICATION')
    } finally {
      await writeFile(releasePath, 'release', 'utf8').catch(() => {})
      unsubscribe()
    }
  }, 30_000)
})
