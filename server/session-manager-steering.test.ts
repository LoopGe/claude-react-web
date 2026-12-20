import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from './persistence.js'
import { SessionManager } from './session-manager.js'
import { metrics } from './metrics.js'
import { isSteerableUserText, userTextOf } from './session-manager.js'
import type { SteeredEntry } from './steered-store.js'
import { ProviderRegistry } from './providers/registry.js'
import type { AgentProvider, CreateSessionOptions, ProviderCapabilities, ProviderInterruptReceipt, ProviderSessionHandle } from './providers/types.js'
import type { AgentMessage, AgentUserMessage } from './agent-message.js'
import { createPushable } from './pushable.js'
import { randomUUID } from 'node:crypto'

// ── fixture ─────────────────────────────────────────────────────────────
// makeSteeringSession：注入 fake provider 的 SessionManager + 可控 handle。
// Task 7/8/9 在此文件上扩展（plan Task 6 注明）。

class FakeHandle implements ProviderSessionHandle {
  readonly provider = 'fake'
  readonly messages: AsyncIterable<AgentMessage>
  readonly input: ReturnType<typeof createPushable<AgentUserMessage>>
  readonly abortController = new AbortController()
  isClosed = false
  /** Runtime steering state (old-CLI gate): undefined = undeclared → the
   *  provider capability decides; false = this spawn's version gate failed. */
  steeringActive?: boolean = undefined
  interrupt?: (opts?: { cancelQueued?: boolean }) => Promise<ProviderInterruptReceipt | void> = undefined
  enqueueUserMessage = vi.fn((m: AgentUserMessage) => this.input.push(m))
  enqueueSupplement = vi.fn((_entry: { uuid: string; text: string }): boolean => true)
  drainSupplements = vi.fn((): Array<{ uuid: string }> => [])
  noteTurnSettled = vi.fn()
  constructor(onConsumed?: (message: AgentUserMessage) => void) {
    // Model the real Pushable contract: the consume hook fires when the SDK
    // reads a prompt (direct hand-off or queue shift), notifying the manager.
    this.input = createPushable<AgentUserMessage>('fake-input', undefined, onConsumed)
    this.messages = this.input.iterable as AsyncIterable<AgentMessage>
  }
  sendControlMessage(m: AgentUserMessage): void {
    this.input.push(m)
  }
  clearQueuedInput(): number {
    return this.input.clearQueue()
  }
  get queueDepth(): number {
    return this.input.queueDepth
  }
  get closed(): boolean {
    return this.isClosed
  }
  get abortSignal(): AbortSignal {
    return this.abortController.signal
  }
  get processExited(): Promise<unknown> {
    return Promise.resolve({ code: 0 })
  }
  abort(): void {
    this.abortController.abort()
  }
  destroy(): void {
    this.isClosed = true
    this.input.end()
  }
  reloadSkills(): Promise<unknown> {
    return Promise.resolve(undefined)
  }
}

const FAKE_CAPS: ProviderCapabilities = {
  supportsFineGrainedPermissions: false,
  supportsMcp: false,
  supportsModelSwitch: false,
  supportsInterrupt: true,
  supportsResume: false,
  supportsFork: false,
  supportsPlugins: false,
  supportsPluginSkills: false,
  supportsFastMode: false,
  supportsEffortLevel: false,
  supportsThinkingControl: false,
  supportsCommands: false,
  supportsAgents: false,
  supportsContextUsage: false,
  supportsUsage: false,
  supportsSessionStats: false,
  supportsSessionTitle: false,
  supportsTaskControl: false,
  supportsStructuredOutput: false,
  supportsReadFile: false,
  supportsSubagentTranscripts: false,
  supportsTaskOutputStream: false,
  supportsSteering: true,
  // 'fake' provider is not 'native': claude-equivalent values preserve the
  // pre-capability behavior (every native special-case was false for it).
  supportsHooks: true,
  supportsMemory: true,
  tasksSurviveRestart: true,
  interleavedSubagentHistory: false,
  hostDrivenAutoCompact: false,
  persistentAttachmentRefs: false,
  hostAutoMemoryStore: false,
}

class FakeProvider implements AgentProvider {
  readonly name = 'fake'
  readonly capabilities = FAKE_CAPS
  lastOpts: CreateSessionOptions | undefined
  createSession(opts: CreateSessionOptions): ProviderSessionHandle {
    this.lastOpts = opts
    return new FakeHandle(opts.onUserMessageConsumed)
  }
}

/** Native-flavored fake: the queue is consumed SYNCHRONOUSLY inside
 *  `enqueueUserMessage` (the native pump shifts it on the same call), so the
 *  manager's consumption callback runs before the call returns. */
class SynchronousConsumeHandle extends FakeHandle {
  readonly echoesUserPrompts = false
  constructor(consume: (message: AgentUserMessage) => void) {
    super()
    this.enqueueUserMessage = vi.fn((m: AgentUserMessage) => {
      consume(m)
      this.input.push(m)
    })
  }
}

class SynchronousConsumeProvider implements AgentProvider {
  readonly name = 'fake-sync'
  readonly capabilities = FAKE_CAPS
  createSession(opts: CreateSessionOptions): ProviderSessionHandle {
    return new SynchronousConsumeHandle((m) => opts.onUserMessageConsumed?.(m))
  }
}

async function makeSteeringSession() {
  const dir = await mkdtemp(join(tmpdir(), 'sm-steer-'))
  const store = new SessionStore({ stateDir: dir })
  await store.load()
  const provider = new FakeProvider()
  const registry = new ProviderRegistry()
  registry.register(provider)
  const sm = new SessionManager({ store, providers: registry })
  const info = await sm.create({ cwd: undefined, model: 'test-model', provider: 'fake' })
  const s = (sm as unknown as { sessions: Map<string, { meta: { id: string }; runtime: { dispatch: { steeredInFlight: Map<string, AgentUserMessage>; promptUuids?: Array<{ u: string; v?: string; c?: number }> }; turn: { pendingTurns: number; turnActive?: boolean }; transcript: { history: AgentUserMessage[] } }; services: { handle: FakeHandle } }> }).sessions.get(info.id)!
  return { sm, s, handle: s.services.handle, info, dir, provider }
}

async function makeSyncConsumeSession() {
  const dir = await mkdtemp(join(tmpdir(), 'sm-steer-sync-'))
  const store = new SessionStore({ stateDir: dir })
  await store.load()
  const registry = new ProviderRegistry()
  registry.register(new SynchronousConsumeProvider())
  const sm = new SessionManager({ store, providers: registry })
  const info = await sm.create({ cwd: undefined, model: 'test-model', provider: 'fake-sync' })
  const s = (sm as unknown as { sessions: Map<string, { meta: { id: string }; runtime: { dispatch: { steeredInFlight: Map<string, AgentUserMessage>; promptUuids?: Array<{ u: string; v?: string }> }; turn: { pendingTurns: number; turnActive?: boolean }; transcript: { history: AgentUserMessage[] } }; services: { handle: SynchronousConsumeHandle } }> }).sessions.get(info.id)!
  return { sm, s, handle: s.services.handle, info, dir }
}

let dirs: string[] = []
afterEach(async () => {
  // steeredStore 的写链是异步的（PerSessionSidecar update chain）——先让在途
  // 写落盘再删临时目录，否则 Windows 上 rmdir 撞上打开的句柄报 ENOTEMPTY。
  await new Promise((r) => setTimeout(r, 80))
  for (const d of dirs) await rm(d, { recursive: true, force: true })
  dirs = []
})
beforeEach(() => {
  dirs = []
})

// ── consumption arms turn state (agent note 2026-11-19-user-frame-origin-identity) ──

describe('consumption-driven turn state', () => {
  it('consuming a prompt arms turnActive and stamps the ledger consumption fact', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, info } = ctx
    const first = await sm.send(info.id, 'first message')
    // The fake handle's input queue is drained by the pump (direct hand-off),
    // firing onInputConsumed — the turn-start signal for BOTH providers.
    await new Promise((r) => setTimeout(r, 50))
    expect(s.runtime.turn.turnActive).toBe(true)
    expect(s.runtime.dispatch.promptUuids?.find((e) => e.u === first.uuid)?.c).toEqual(expect.any(Number))
    await sm.shutdown()
  })

  it('a shouldQuery:false compact seed consumption does NOT arm a turn', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle } = ctx
    handle.sendControlMessage({
      type: 'user',
      uuid: randomUUID(),
      parent_tool_use_id: null,
      isSynthetic: true,
      shouldQuery: false,
      message: { role: 'user', content: 'compact hand-off summary' },
    } as AgentUserMessage)
    await new Promise((r) => setTimeout(r, 50))
    expect(s.runtime.turn.turnActive).toBeFalsy()
    await sm.shutdown()
  })
})

// ── 纯函数 ───────────────────────────────────────────────────────────────

describe('isSteerableUserText', () => {
  it('accepts string content and text-only block arrays; rejects images', () => {
    expect(isSteerableUserText({ type: 'user', message: { role: 'user', content: 'hi' } } as never)).toBe(true)
    expect(
      isSteerableUserText({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      } as never),
    ).toBe(true)
    expect(
      isSteerableUserText({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image', source: {} }] },
      } as never),
    ).toBe(false)
  })
  it('userTextOf joins text blocks with newlines', () => {
    expect(
      userTextOf({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } } as never),
    ).toBe('a\nb')
  })
  it('userTextOf strips an injected mention-context prefix (steer carries prose only)', () => {
    const content = '[mention-context v1 refs=1]\nUser: other session\n[/mention-context]\n\nmy steer'
    expect(userTextOf({ type: 'user', message: { role: 'user', content } } as never)).toBe('my steer')
  })
})

// ── 路由矩阵 ─────────────────────────────────────────────────────────────

describe('queue-first sends + explicit steer routing', () => {
  it('mid-turn plain text QUEUES by default: no supplement, no ring append, promptUuid recorded', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    // 第一条消息走正常路径并置 mid-turn（pushToSession 置 pendingTurns=1，
    // fake pump 永不出 result —— 稳定 mid-turn）
    const first = await sm.send(info.id, 'first message')
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1)
    // 第二条：mid-turn 纯文本 → queued-not-published（不自动 steer）
    const second = await sm.send(info.id, 'pivot to python')
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1) // still only 'first'
    expect((second as { steeredAt?: number }).steeredAt).toBeUndefined()
    expect((second as { receivedAt?: number }).receivedAt).toEqual(expect.any(Number))
    // ring 仍只有 first；第二条在 writer 的 queued-not-published 里等回合终结
    expect(s.runtime.transcript.history).toHaveLength(1)
    expect(s.runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first.uuid, second.uuid])
    const writer = (sm as unknown as {
      writerFor(id: string): { queuedOps: ReadonlyArray<{ operationId: string }> }
    }).writerFor(info.id)
    expect(writer.queuedOps.map((o) => o.operationId)).toEqual([second.uuid])
    await sm.shutdown()
  })

  it('explicit steer promotes a queued prompt: supplement, steeredAt, ring + sidecar, promptUuid pruned', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    const first = await sm.send(info.id, 'first message')
    const second = await sm.send(info.id, 'pivot to python')
    const steered = await sm.steerQueuedMessage(info.id, second.uuid!)
    expect(steered).toBe(true)
    expect(handle.enqueueSupplement).toHaveBeenCalledWith({ uuid: second.uuid, text: 'pivot to python' })
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1) // 仍只有 first
    expect((second as { steeredAt?: number }).steeredAt).toEqual(expect.any(Number))
    // The steered prompt is published into the transcript now.
    expect(s.runtime.transcript.history).toHaveLength(2)
    // A steered message starts no turn: only the real turn keeps a prompt uuid.
    expect(s.runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first.uuid])
    // sidecar 已落盘
    const steeredLoaded = await (sm as unknown as { steeredStore: { load(id: string): Promise<Array<{ u: string }>> } }).steeredStore.load(info.id)
    expect(steeredLoaded?.map((e) => e.u)).toEqual([second.uuid])
    // steeredInFlight 持有原文
    expect(s.runtime.dispatch.steeredInFlight.get(second.uuid!)).toBeTruthy()
    await sm.shutdown()
  })

  it('steer refuses a uuid that is not queued (idempotent: false, nothing changes)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info } = ctx
    await sm.send(info.id, 'first')
    expect(await sm.steerQueuedMessage(info.id, 'not-a-real-uuid')).toBe(false)
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    await sm.shutdown()
  })

  it('steer refuses when the turn already settled and restores the queued op', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    await sm.send(info.id, 'first')
    const second = await sm.send(info.id, 'pivot')
    const third = await sm.send(info.id, 'third')
    s.runtime.turn.pendingTurns = 0
    s.runtime.turn.turnActive = false
    expect(await sm.steerQueuedMessage(info.id, third.uuid!)).toBe(false)
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    expect((third as { steeredAt?: number }).steeredAt).toBeUndefined()
    const writer = (sm as unknown as {
      writerFor(id: string): { queuedOps: ReadonlyArray<{ operationId: string }> }
    }).writerFor(info.id)
    // Refused prompt restored at ITS position — the prompt ahead keeps order.
    expect(writer.queuedOps.map((o) => o.operationId)).toEqual([second.uuid, third.uuid])
    await sm.shutdown()
  })

  it('idle send does not steer (first message of a session queues normally)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info } = ctx
    await sm.send(info.id, 'hello')
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1)
    await sm.shutdown()
  })

  it('multimodal content mid-turn routes to the normal queue (Review Focus #5)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info } = ctx
    await sm.send(info.id, 'first') // 置 mid-turn
    metrics.reset()
    const img = await sm.sendContent(info.id, [
      { type: 'text', text: 'look at this' },
      { type: 'image', source: { type: 'base64', data: 'x', media_type: 'image/png' } },
    ])
    expect(metrics.snapshot().counters['user_message_images']).toBe(1)
    expect(metrics.snapshot().counters['user_message_image_base64_bytes']).toBe(1)
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    // T7b: multimodal cannot steer, so it takes the normal mid-turn path —
    // queued-not-published (only 'first' enqueued immediately; the image prompt
    // materializes at the turn terminal). It is recorded in the ledger, not lost.
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1)
    expect((img as { steeredAt?: number }).steeredAt).toBeUndefined()
    expect(s_of(sm, info.id).runtime.dispatch.promptUuids?.map((e) => e.u)).toContain((img as { uuid: string }).uuid)
    await sm.shutdown()
  })

  it('steer refusal (admission closed) leaves the prompt queued — no loss, no stamp', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info } = ctx
    await sm.send(info.id, 'first')
    const second = await sm.send(info.id, 'second')
    handle.enqueueSupplement.mockReturnValue(false)
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(false)
    // Refused → restored to the writer queue ('first' enqueued immediately;
    // 'second' materializes at the turn terminal). Both prompt uuids present.
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1)
    expect((second as { steeredAt?: number }).steeredAt).toBeUndefined()
    expect(s_of(sm, info.id).runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first_uuid(sm, info.id), second.uuid])
    const writer = (sm as unknown as {
      writerFor(id: string): { queuedOps: ReadonlyArray<{ operationId: string }> }
    }).writerFor(info.id)
    expect(writer.queuedOps.map((o) => o.operationId)).toEqual([second.uuid])
    await sm.shutdown()
  })

  it('steer refuses when the provider has no enqueueSupplement (non-steering provider)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, info } = ctx
    delete (s.services.handle as Partial<FakeHandle>).enqueueSupplement
    await sm.send(info.id, 'first')
    const second = await sm.send(info.id, 'second')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(false)
    expect((second as { steeredAt?: number }).steeredAt).toBeUndefined()
    // Still queued-not-published — only 'first' is in the ring now; 'second'
    // materializes at the turn terminal (recorded in the ledger, not lost).
    expect(s.runtime.transcript.history).toHaveLength(1)
    expect(s_of(sm, info.id).runtime.dispatch.promptUuids?.map((e) => e.u)).toContain((second as { uuid: string }).uuid)
    await sm.shutdown()
  })

  it('mid-turn slash invocation stays queued even when explicitly steered (turn-start interception owns it)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info } = ctx
    await sm.send(info.id, 'first') // 置 mid-turn
    // A steered supplement injects LITERAL text at a tool-hook boundary — the
    // provider's turn-start interception/expansion (compact control action,
    // command/skill bodies, MCP prompts) never runs on it. Slash-shaped text
    // must queue so that path owns it, so an explicit steer is refused.
    const second = await sm.send(info.id, '/compact keep API decisions')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(false)
    expect(handle.enqueueSupplement).not.toHaveBeenCalled()
    expect((second as { steeredAt?: number }).steeredAt).toBeUndefined()
    // queued-not-published: only 'first' enqueued immediately; the slash
    // prompt materializes at the turn terminal (recorded in the ledger).
    expect(handle.enqueueUserMessage).toHaveBeenCalledTimes(1)
    expect(s_of(sm, info.id).runtime.dispatch.promptUuids?.map((e) => e.u)).toContain((second as { uuid: string }).uuid)
    const writer = (sm as unknown as {
      writerFor(id: string): { queuedOps: ReadonlyArray<{ operationId: string }> }
    }).writerFor(info.id)
    expect(writer.queuedOps.map((o) => o.operationId)).toEqual([second.uuid])
    await sm.shutdown()
  })
})

// 测试内省 helper（私有 map 访问集中在两处，用后即弃）
function s_of(sm: SessionManager, id: string) {
  return (sm as unknown as { sessions: Map<string, { runtime: { dispatch: { promptUuids?: Array<{ u: string }> } } }> }).sessions.get(id)!
}
function first_uuid(sm: SessionManager, id: string) {
  return s_of(sm, id).runtime.dispatch.promptUuids![0]!.u
}

// ── Task 7: 投递确认（onSupplementDelivered → 帧 + 戳 + sidecar）────────

describe('supplement delivery handler', () => {
  it('injected outcome stamps the ring entry, clears in-flight, updates sidecar, broadcasts the frame', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, info, provider } = ctx
    const delivered = provider.lastOpts!.onSupplementDelivered!
    expect(typeof delivered).toBe('function')
    // 订阅 msgstat 通道收帧
    const msgstat = sm.subscribeMessageStatus(info.id)
    const frames: Array<{ kind: string; uuid?: string; state?: string }> = []
    void (async () => {
      for await (const f of msgstat!.iterable) {
        frames.push(f as { kind: string; uuid?: string; state?: string })
      }
    })()
    await sm.send(info.id, 'first') // 置 mid-turn
    const second = await sm.send(info.id, 'steer me')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(true)
    const steeredAt = (second as { steeredAt?: number }).steeredAt
    // 模拟 provider 在钩子边界投递完成
    delivered(second.uuid!, { ok: true, boundary: 'PreToolUse' })
    await new Promise((r) => setTimeout(r, 20)) // 让订阅循环吃到帧
    // ring 条目带 injectedAt
    const ringEntry = s.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === second.uuid) as { injectedAt?: number }
    expect(ringEntry.injectedAt).toEqual(expect.any(Number))
    expect(ringEntry.injectedAt).toBeGreaterThanOrEqual(steeredAt!)
    // in-flight 清空 + sidecar 更新
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(0)
    const sidecar = await (sm as unknown as { steeredStore: { load(id: string): Promise<Array<{ u: string; injectedAt?: number }>> } }).steeredStore.load(info.id)
    expect(sidecar?.[0]).toMatchObject({ u: second.uuid, injectedAt: expect.any(Number) })
    // live 帧已广播
    expect(frames).toContainEqual({ kind: 'message-steered', sessionId: info.id, uuid: second.uuid, state: 'injected', generation: 0 })
    msgstat!.unsubscribe()
    await sm.shutdown()
  })
  it('aborted outcome (handle destroy) marks nothing but clears in-flight tracking', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, info, provider } = ctx
    const delivered = provider.lastOpts!.onSupplementDelivered!
    await sm.send(info.id, 'first')
    const second = await sm.send(info.id, 'steer me')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(true)
    delivered(second.uuid!, { ok: false, reason: 'aborted' })
    const ringEntry = s.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === second.uuid) as { injectedAt?: number }
    expect(ringEntry.injectedAt).toBeUndefined()
    // aborted = handle 销毁（unload / respawn / crash-recovery 的统一路径）：
    // supplement 已不可投递，in-flight 跟踪必须清掉，否则残留 uuid 会让
    // respawn 后的会话带着幽灵条目（终审 Important #2）。
    expect(s.runtime.dispatch.steeredInFlight.has(second.uuid!)).toBe(false)
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(0)
    await sm.shutdown()
  })
  it('steeringSupported reflects the handle runtime state, falling back to provider capability', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info } = ctx
    // 默认（handle 未申报运行时状态）→ provider 能力位
    expect(sm.list().find((i) => i.id === info.id)).toMatchObject({ steeringSupported: true })
    // 老 CLI：handle 申报 steeringActive=false（spawn 时版本门控未过）
    ;(handle as FakeHandle).steeringActive = false
    expect(sm.list().find((i) => i.id === info.id)).toMatchObject({ steeringSupported: false })
    // 申报清空 → 回退能力位
    ;(handle as FakeHandle).steeringActive = undefined
    expect(sm.list().find((i) => i.id === info.id)).toMatchObject({ steeringSupported: true })
    await sm.shutdown()
  })
})

// ── Task 8: turn-end fallback（requeue + promptUuids 补录）──────────────

describe('turn-end steer fallback', () => {
  it('requeues undelivered supplements with prompt-uuid backfill and requeued frame', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    const first = await sm.send(info.id, 'first message')
    const second = await sm.send(info.id, 'pivot now')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(true)
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(1)
    handle.drainSupplements.mockReturnValue([{ uuid: second.uuid! }])
    handle.enqueueUserMessage.mockClear()

    ;(sm as unknown as { drainAndRequeueSteered: (s: unknown, settlesTurn: boolean) => void }).drainAndRequeueSteered(s, true)
    expect(handle.noteTurnSettled).toHaveBeenCalledTimes(1) // a real turn end closes admission

    expect(handle.enqueueUserMessage).toHaveBeenCalledWith(expect.objectContaining({ uuid: second.uuid! }))
    expect((second as { requeuedAt?: number }).requeuedAt).toEqual(expect.any(Number))
    // 【补录】promptUuids 现在两条都有（second 此刻起会 echo）
    expect(s.runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first.uuid, second.uuid])
    const sidecar = await (sm as unknown as { steeredStore: { load(id: string): Promise<Array<{ u: string; requeuedAt?: number }>> } }).steeredStore.load(info.id)
    expect(sidecar?.[0]).toMatchObject({ u: second.uuid, requeuedAt: expect.any(Number) })
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(0)
    await sm.shutdown()
  })
  it('requeues with the prompt uuid recorded BEFORE enqueue (synchronous consume pairs it)', async () => {
    // Native-flavored handle: the consume callback runs inside
    // enqueueUserMessage. Recording the prompt uuid after the enqueue would
    // leave the entry absent during the pairing scan — permanently unpaired.
    const ctx = await makeSyncConsumeSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    const first = await sm.send(info.id, 'first message')
    // The ordinary dispatch path already records before enqueue.
    expect(s.runtime.dispatch.promptUuids?.find((e) => e.u === first.uuid)?.v).toBe(first.uuid)
    // A mid-turn send queues and records a prompt uuid; the explicit steer
    // promotes it and prunes that entry (a steered message starts no turn).
    const second = await sm.send(info.id, 'pivot now')
    expect(s.runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first.uuid, second.uuid])
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(true)
    expect(s.runtime.dispatch.promptUuids?.map((e) => e.u)).toEqual([first.uuid])
    handle.drainSupplements.mockReturnValue([{ uuid: second.uuid! }])
    ;(sm as unknown as { drainAndRequeueSteered: (s: unknown, settlesTurn: boolean) => void }).drainAndRequeueSteered(s, true)
    // Requeued: recorded before the synchronous consume, which paired it.
    expect(s.runtime.dispatch.promptUuids?.find((e) => e.u === second.uuid)?.v).toBe(second.uuid)
    await sm.shutdown()
  })
  it('a non-settling bookend (settlesTurn=false) is a turn-end no-op — no close, no requeue', async () => {
    // A background-task-completion bookend lands MID-turn; treating it as a
    // turn end would close admission and prematurely requeue a pending steer.
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    await sm.send(info.id, 'first')
    const second = await sm.send(info.id, 'pivot now')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(true)
    handle.drainSupplements.mockReturnValue([{ uuid: second.uuid! }])
    handle.enqueueUserMessage.mockClear()
    ;(sm as unknown as { drainAndRequeueSteered: (s: unknown, settlesTurn: boolean) => void }).drainAndRequeueSteered(
      s,
      false,
    )
    expect(handle.noteTurnSettled).not.toHaveBeenCalled()
    expect(handle.drainSupplements).not.toHaveBeenCalled()
    expect(handle.enqueueUserMessage).not.toHaveBeenCalled()
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(1) // steer stays pending for injection
    await sm.shutdown()
  })
  it('leaves delivered entries alone (drain returns empty → no-op)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    await sm.send(info.id, 'first')
    const second = await sm.send(info.id, 'second')
    expect(await sm.steerQueuedMessage(info.id, second.uuid!)).toBe(true)
    handle.drainSupplements.mockReturnValue([])
    handle.enqueueUserMessage.mockClear()
    ;(sm as unknown as { drainAndRequeueSteered: (s: unknown, settlesTurn: boolean) => void }).drainAndRequeueSteered(s, true)
    expect(handle.enqueueUserMessage).not.toHaveBeenCalled()
    await sm.shutdown()
  })
})

// ── Task 9: interrupt 集成（先 drain，两态语义）──────────────────────────

async function seedSteeredPending(sm: SessionManager, s: { meta: { id: string }; runtime: { dispatch: { steeredInFlight: Map<string, AgentUserMessage> } } }, handle: FakeHandle, text = 'pivot') {
  // 直接复用 send 路径置 mid-turn + steer，然后让 drain 返回该 uuid
  await sm.send(s.meta.id, 'first')
  const steered = await sm.send(s.meta.id, text)
  expect(await sm.steerQueuedMessage(s.meta.id, steered.uuid!)).toBe(true)
  handle.drainSupplements.mockReturnValue([{ uuid: steered.uuid! }])
  return steered
}

describe('interrupt steer integration', () => {
  it('plain interrupt requeues steer pending (queued-message semantics)', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    const steered = await seedSteeredPending(sm, s, handle)
    handle.interrupt = vi.fn(async () => undefined)
    handle.enqueueUserMessage.mockClear()
    await sm.interrupt(info.id) // 无 cancelQueued
    expect(handle.enqueueUserMessage).toHaveBeenCalledWith(expect.objectContaining({ uuid: steered.uuid }))
    expect((steered as { requeuedAt?: number }).requeuedAt).toEqual(expect.any(Number))
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(0)
    await sm.shutdown()
  })
  it('cancelQueued withdraws steer pending AFTER draining them, before the provider interrupt', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, handle, info } = ctx
    const steered = await seedSteeredPending(sm, s, handle)
    const calls: string[] = []
    handle.drainSupplements.mockImplementation(() => {
      calls.push('drain')
      return [{ uuid: steered.uuid! }]
    })
    handle.interrupt = vi.fn(async () => {
      calls.push('provider-interrupt')
      return undefined
    })
    await sm.interrupt(info.id, { cancelQueued: true })
    // 顺序：先 drain（竞态对策——drain 后并发 hook 见空队列）
    expect(calls).toEqual(['drain', 'provider-interrupt'])
    // 撤回：ring 移除、withdrawnUuids、帧、sidecar、in-flight 清空
    expect(s.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === steered.uuid)).toBeUndefined()
    expect((s as unknown as { runtime: { dispatch: { withdrawnUuids: string[] } } }).runtime.dispatch.withdrawnUuids).toContain(steered.uuid)
    expect(s.runtime.dispatch.steeredInFlight.size).toBe(0)
    const sidecar = await (sm as unknown as { steeredStore: { load(id: string): Promise<Array<{ u: string; withdrawnAt?: number }>> } }).steeredStore.load(info.id)
    expect(sidecar?.[0]).toMatchObject({ u: steered.uuid, withdrawnAt: expect.any(Number) })
    await sm.shutdown()
  })
})

// ── Task 10: history 页拼接集成 ──────────────────────────────────────────

describe('getHistoryPage splice integration', () => {
  it('splices injected sidecar entries into provider pages and skips requeued', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, s, info } = ctx
    // 真 sidecar（makeSteeringSession 的 tmp stateDir）
    const store = (sm as unknown as { steeredStore: { record: (id: string, e: SteeredEntry) => Promise<void> } }).steeredStore
    await store.record(info.id, { u: 'steer-old', text: 'older steer', steeredAt: Date.parse('2026-10-14T09:00:00Z'), injectedAt: 1 })
    await store.record(info.id, { u: 'steer-mid', text: 'mid steer', steeredAt: Date.parse('2026-10-14T10:30:00Z'), injectedAt: 2 })
    await store.record(info.id, { u: 'steer-req', text: 'requeued steer', steeredAt: Date.parse('2026-10-14T10:45:00Z'), requeuedAt: 3 })
    // 假 provider 页：readProviderHistoryPage 走 provider.readHistoryPage——
    // FakeProvider 没实现它 → manager 的 fallback 路径。直接替换内部方法
    // 太重；改为断言 splice 已在 getHistoryPage 出口生效：用 vi.spyOn 锁
    // readProviderHistoryPage 返回一页带 timestamp 的磁盘消息。
    const diskPage = {
      messages: [
        { type: 'user', uuid: 'd1', timestamp: '2026-10-14T10:00:00Z', message: { role: 'user', content: 'd1' } },
        { type: 'user', uuid: 'd2', timestamp: '2026-10-14T11:00:00Z', message: { role: 'user', content: 'd2' } },
      ],
      totalCount: 2,
      startIndex: 0,
      hasMore: false,
    }
    const spy = vi
      .spyOn(sm as unknown as { readProviderHistoryPage: () => Promise<unknown> }, 'readProviderHistoryPage')
      .mockResolvedValue(diskPage)
    const page = (await sm.getHistoryPage(info.id, { limit: 10 })) as { messages: Array<{ uuid?: string }>; totalCount: number }
    expect(page.messages.map((m) => m.uuid)).toEqual(['steer-old', 'd1', 'steer-mid', 'd2']) // requeued 不出现
    expect(page.totalCount).toBe(4)
    spy.mockRestore()
    void s
    await sm.shutdown()
  })
})

// ── seq 窗口集成（merge pinning test）────────────────────────────────────
// Steered 消息在 dispatch 时由 pushToSession → recordTranscriptFor 打上 seq，
// 自动进入 transcript seq store；重启后的 reconcile 从 sidecar 还原整窗，
// steered 行必须随窗口一起回来（GET /sessions/:id/messages 的服务端事实源）。

describe('steered messages ride the transcript seq window', () => {
  const waitForFileContent = async (file: string, needle: string): Promise<boolean> => {
    for (let i = 0; i < 100; i++) {
      if (existsSync(file) && readFileSync(file, 'utf8').includes(needle)) return true
      await new Promise((r) => setTimeout(r, 20))
    }
    return existsSync(file) && readFileSync(file, 'utf8').includes(needle)
  }

  it('a steered message is seq-assigned at dispatch and reappears via getTranscriptWindow after a restart-shaped reconcile', async () => {
    const ctx = await makeSteeringSession()
    dirs.push(ctx.dir)
    const { sm, handle, info, dir } = ctx
    // 第一条正常排队 → mid-turn；第二条 mid-turn 纯文本 → steer
    await sm.send(info.id, 'first message')
    const steered = await sm.send(info.id, 'pivot to python')
    expect(await sm.steerQueuedMessage(info.id, steered.uuid!)).toBe(true)
    expect(handle.enqueueSupplement).toHaveBeenCalledWith({ uuid: steered.uuid, text: 'pivot to python' })

    // Dispatch 即打 seq（recordTranscriptFor 在 pushToSession 内同步执行）。
    const liveWin = await sm.getTranscriptWindow(info.id)
    const liveRow = liveWin.messages.find((m) => (m.msg as { uuid?: string }).uuid === steered.uuid)
    expect(liveRow).toBeDefined()
    expect((liveRow!.msg as { message?: { content?: string } }).message?.content).toBe('pivot to python')

    // 等侧面 ndjson sidecar 落盘（重启 reconcile 的唯一数据源）。
    const sidecarFile = join(dir, 'transcripts', `${info.id}.ndjson`)
    expect(await waitForFileContent(sidecarFile, steered.uuid!)).toBe(true)

    // Restart-shaped reconcile：同 state dir 上的全新 manager，冷 seq store
    // 从 sidecar 对账 —— steered 行必须随窗口回来。
    const store2 = new SessionStore({ stateDir: dir })
    await store2.load()
    const sm2 = new SessionManager({ store: store2 })
    try {
      const reloaded = await sm2.getTranscriptWindow(info.id)
      const row = reloaded.messages.find((m) => (m.msg as { uuid?: string }).uuid === steered.uuid)
      expect(row).toBeDefined()
      expect((row!.msg as { message?: { content?: string } }).message?.content).toBe('pivot to python')
      // seq 空间跨重启连续：steered 的 seq 不变。
      expect(row!.seq).toBe(liveRow!.seq)
    } finally {
      await sm2.shutdown()
    }
  })
})

// 抑制 randomUUID 未使用告警的引用（vitest tree-shake 友好）
void randomUUID
