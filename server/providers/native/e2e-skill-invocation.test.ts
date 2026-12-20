// Stage C integration proof through the real SessionManager, PermissionBroker,
// NativeProvider and native JSONL log. Only the Anthropic stream and compact
// summarizer are replaced: `_testStream` plays scripted canonical rounds and
// the summarizer records the exact input it receives without calling a network.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentDefinitionStore, type StoredAgentDefinition } from '../../agent-definition-store.js'
import { summarizeForCompact } from '../../compact-summary.js'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { ProviderRegistry } from '../registry.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import { nativeCoreOf } from '../native-host-frame-adapter.js'
import type { CanonicalEvent } from './canonical.js'
import { loadNativeSessionLogSync, NativeSessionLog } from './session-log/log.js'
import { projectNeutralEventToLegacy } from './session-log/format.js'
import type { NativeLogEvent } from './session-log/format.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import { BUILTIN_COMMANDS } from './commands.js'

/** The builtin slash rows every native catalog answer now carries ahead of
 *  the skill rows (the G3 slash surface). */
const BUILTIN_ROWS = BUILTIN_COMMANDS.map(({ name, description, argumentHint }) => ({
  name, description, argumentHint, builtin: true,
}))

// T6 read-side shrink: a v3 log exposes no live legacy read view. Reconstruct
// the legacy shape from the canonical neutral baseline via the pinned compat
// projection (a v1/v2 log keeps its canonical list); a null snapshot → [].
function legacyEventsOf(snapshot: { header: { id: string }; events: NativeLogEvent[]; neutralEvents?: NativeSessionEvent[] } | null | undefined): NativeLogEvent[] {
  if (!snapshot) return []
  return snapshot.neutralEvents
    ? snapshot.neutralEvents.map((event) => projectNeutralEventToLegacy(event, snapshot.header.id))
    : snapshot.events
}

vi.mock('../../compact-summary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../compact-summary.js')>()),
  summarizeForCompact: vi.fn(async () => 'COMPACT SUMMARY'),
}))

type Frame = Record<string, any>
type CreateOptions = Parameters<SessionManager['create']>[0]
type ModelMessage = { role: string; content: unknown }

interface StreamRequest {
  system: string
  tools: Array<{ name: string }>
  messages: ModelMessage[]
}

interface Fixture {
  sm: SessionManager
  provider: NativeProvider
  agentStore: AgentDefinitionStore
  requests: StreamRequest[]
  scripts: CanonicalEvent[][]
}

const managers: SessionManager[] = []
const sessionIds: Array<{ sm: SessionManager; id: string }> = []
const dirs: string[] = []
let previousConfigDir: string | undefined
let previousHome: string | undefined
let previousProfile: string | undefined

beforeEach(async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'sm-native-skill-recovery-config-'))
  dirs.push(configDir)
  await mkdir(join(configDir, 'skills'), { recursive: true })
  const homeDir = await mkdtemp(join(tmpdir(), 'sm-native-skill-recovery-home-'))
  dirs.push(homeDir)
  await mkdir(join(homeDir, '.agents', 'skills'), { recursive: true })
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  previousHome = process.env.HOME
  previousProfile = process.env.USERPROFILE
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  vi.mocked(summarizeForCompact).mockReset()
  vi.mocked(summarizeForCompact).mockResolvedValue('COMPACT SUMMARY')
}, 20000)

afterEach(async () => {
  vi.restoreAllMocks()
  for (const { sm, id } of sessionIds) {
    try { await sm.delete(id) } catch { /* already deleted or manager shut down */ }
  }
  sessionIds.length = 0
  for (const sm of managers) await sm.shutdown()
  managers.length = 0
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = previousProfile
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  dirs.length = 0
}, 20000)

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

async function makeEnv(): Promise<{ cwd: string; stateDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sm-native-skill-recovery-'))
  dirs.push(root)
  const cwd = join(root, 'project')
  const stateDir = join(root, 'state')
  await mkdir(cwd, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  return { cwd, stateDir }
}

async function makeFixture(stateDir: string): Promise<Fixture> {
  const store = new SessionStore({ stateDir })
  await store.load()
  const agentStore = new AgentDefinitionStore({ stateDir })
  await agentStore.load()
  const provider = new NativeProvider({ stateDir, agentStore, ports: makeNativePorts({ stateDir }) })
  const requests: StreamRequest[] = []
  const scripts: CanonicalEvent[][] = []
  provider._testStream = async function* (req: {
    system: string
    tools: unknown[]
    messages: unknown[]
  }) {
    requests.push({
      system: req.system,
      tools: [...req.tools] as Array<{ name: string }>,
      messages: structuredClone(req.messages) as ModelMessage[],
    })
    const script = scripts.shift()
    if (!script) throw new Error('unexpected native stream request: no scripted round queued')
    for (const event of script) yield event
  }
  const registry = new ProviderRegistry()
  registry.register(provider)
  // No canUseTool override: sessions exercise the manager's real PermissionBroker.
  const sm = new SessionManager({
    store,
    providers: registry,
    agentStore,
    forwardSubagentText: true,
  })
  managers.push(sm)
  return { sm, provider, agentStore, requests, scripts }
}

function remember(sm: SessionManager, id: string): string {
  sessionIds.push({ sm, id })
  return id
}

async function createSession(
  fx: Fixture,
  cwd: string,
  extra: Partial<CreateOptions> = {},
): Promise<string> {
  const info = await fx.sm.create({
    cwd,
    model: 'test-model',
    provider: 'native',
    title: 'skill-invocation-recovery-e2e',
    permissionMode: 'dontAsk',
    ...extra,
  })
  return remember(fx.sm, info.id)
}

async function commandNames(sm: SessionManager, id: string): Promise<string[]> {
  const commands = await sm.supportedCommands(id) as Array<{ name: string }>
  return commands.map((command) => command.name)
}

function collect(sm: SessionManager, id: string): { frames: Frame[]; unsubscribe: () => void } {
  const sub = sm.subscribe(id)
  const frames: Frame[] = []
  void (async () => {
    for await (const frame of sub.iterable) frames.push(frame as Frame)
  })()
  return { frames, unsubscribe: () => sub.unsubscribe() }
}

async function sendAndWait(
  fx: Fixture,
  id: string,
  frames: Frame[],
  text: string,
): Promise<Frame> {
  const resultCount = frames.filter((frame) => frame.type === 'result').length
  await fx.sm.send(id, text)
  await vi.waitFor(() => {
    expect(frames.filter((frame) => frame.type === 'result').length).toBe(resultCount + 1)
  }, { timeout: 5000 })
  return frames.filter((frame) => frame.type === 'result').at(-1)!
}

async function writeSkill(
  cwd: string,
  name: string,
  body: string,
  frontmatter: string[] = [],
): Promise<void> {
  const dir = join(cwd, '.claude', 'skills', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    `description: ${name} description`,
    ...frontmatter,
    '---',
    '',
    body,
  ].join('\n'), 'utf8')
}

function canonicalBody(cwd: string, name: string, body: string): string {
  return `Base directory for this skill: ${join(cwd, '.claude', 'skills', name)}\n\n${body}`
}

function normalizedContent(content: unknown): unknown {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return content
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => {
    if (!block || typeof block !== 'object') return ''
    const record = block as Frame
    return typeof record.text === 'string' ? record.text : contentText(record.content)
  }).join('\n')
}

function frameText(frame: unknown): string {
  if (!frame || typeof frame !== 'object') return ''
  const record = frame as Frame
  return contentText(record.message?.content ?? record.content)
}

function userText(frame: unknown): string {
  if (!frame || typeof frame !== 'object') return ''
  const content = (frame as Frame).message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block?.type === 'text')
    .map((block) => block.text as string).join('\n')
}

function framesText(frames: unknown): string {
  return Array.isArray(frames) ? frames.map(frameText).join('\n') : frameText(frames)
}

function userFramesText(frames: unknown): string {
  return Array.isArray(frames) ? frames.map(userText).join('\n') : userText(frames)
}

/** Skill-catalog context is model-visible, not a user turn; tests about the
 *  user/skill message order ignore it (its own tests pin its publication). */
function nonCatalogMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.filter((message) => {
    const text = contentText(message.content)
    return !(text.includes('<system-reminder>') && (
      text.includes('<available_skills>')
      || text.includes('No skills are currently available')
      || text.includes('No skills could be confirmed')
    ))
  })
}

function projectMessages(messages: readonly ModelMessage[]): Array<{ role: string; content: unknown }> {
  return messages.map((message) => ({
    role: message.role,
    content: normalizedContent(message.content),
  }))
}

function userMessage(text: string): ModelMessage {
  // The neutral vocabulary carries user content as blocks; the wire request
  // normalizes a bare-string prompt to a text block (the model-facing text is
  // unchanged). Expected request messages therefore use the block form.
  return { role: 'user', content: [{ type: 'text', text }] }
}

function assistantMessage(text: string): ModelMessage {
  return { role: 'assistant', content: [{ type: 'text', text }] }
}

function skillEvents(events: readonly NativeLogEvent[]): Extract<NativeLogEvent, { type: 'session/skill' }>[] {
  return events.filter((event): event is Extract<NativeLogEvent, { type: 'session/skill' }> =>
    event.type === 'session/skill')
}

function liveHandle(sm: SessionManager, id: string): { history: ModelMessage[]; log: NativeSessionLog } {
  const handle = (sm as unknown as {
    sessions: Map<string, { services: { handle: unknown } }>
  }).sessions.get(id)!.services.handle
  // T10: history/log live on the neutral core, reached through the wrapped handle.
  return nativeCoreOf(handle as Parameters<typeof nativeCoreOf>[0]) as unknown as { history: ModelMessage[]; log: NativeSessionLog }
}

function toolResultsOf(request: StreamRequest, toolUseId: string): Array<{
  text: string
  isError: boolean
}> {
  const results: Array<{ text: string; isError: boolean }> = []
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content as Frame[]) {
      if (block.type !== 'tool_result' || block.tool_use_id !== toolUseId) continue
      results.push({
        text: Array.isArray(block.content)
          ? block.content.map((part: Frame) => part.text ?? '').join('\n')
          : String(block.content ?? ''),
        isError: block.is_error === true,
      })
    }
  }
  return results
}

async function appendLogEvents(stateDir: string, id: string, cwd: string, events: Parameters<NativeSessionLog['append']>[0][]): Promise<void> {
  const log = NativeSessionLog.open({ stateDir, id, cwd, resume: true })
  for (const event of events) log.append(event)
  await log.flush()
  await log.close()
}

async function runSlashWithSubagent(fx: Fixture, id: string, frames: Frame[], agentId: string): Promise<void> {
  fx.scripts.push(
    toolUseTurn(agentId, 'Agent', {
      description: 'child context',
      prompt: 'CHILD CONTEXT',
      subagent_type: 'general-purpose',
    }),
    textTurn('CHILD RESULT'),
    textTurn('PARENT RESULT'),
  )
  await sendAndWait(fx, id, frames, '/demo compact this')
}

describe('native skill invocation recovery end to end', () => {
  it('keeps one raw invocation across live, disk, search, raw-cut fork and resume with ordered model history', async () => {
    const { cwd, stateDir } = await makeEnv()
    const demoV1 = 'DEMO-V1\n'
    await writeSkill(cwd, 'demo', demoV1)
    const first = await makeFixture(stateDir)
    const id = await createSession(first, cwd)
    const seen = collect(first.sm, id)
    const body = canonicalBody(cwd, 'demo', demoV1) + '\n\nARGUMENTS: do X'

    first.scripts.push(textTurn('SLASH REPLY'))
    await sendAndWait(first, id, seen.frames, '/demo do X')
    expect(first.requests).toHaveLength(1)
    expect(nonCatalogMessages(first.requests[0].messages).slice(-2)).toEqual([
      userMessage('/demo do X'),
      { role: 'user', content: [{ type: 'text', text: body }] },
    ])
    expect(JSON.stringify(nonCatalogMessages(first.requests[0].messages).slice(-2)).match(/do X/g)).toHaveLength(2)
    expect(body).not.toContain('name: demo')

    const sourceLog = loadNativeSessionLogSync(stateDir, id)!
    const rawIndex = legacyEventsOf(sourceLog).findIndex((event) =>
      event.type === 'user' && JSON.stringify(event.message.content).includes('/demo do X'))
    expect(rawIndex).toBeGreaterThanOrEqual(0)
    expect(legacyEventsOf(sourceLog)[rawIndex + 1]).toMatchObject({ type: 'session/skill', name: 'demo', body })
    const rawUuid = (legacyEventsOf(sourceLog)[rawIndex] as { uuid: string }).uuid

    const diskPage = await first.provider.readHistoryPage(id, { limit: 50 })
    expect(framesText(diskPage.messages)).toContain('/demo do X')
    expect(framesText(diskPage.messages)).not.toContain(body)
    expect(await first.sm.searchMessages('/demo do X', { sessionId: id })).not.toHaveLength(0)
    expect(await first.sm.searchMessages(body, { sessionId: id })).toHaveLength(0)

    // The real broker's dontAsk read-only path allows this Skill call without a
    // test permission callback. Its result is the same canonical body with the
    // tool's own args substituted through the CLI ARGUMENTS fallback — there is
    // no tool-only suffix.
    first.scripts.push(
      toolUseTurn('skill-tool-1', 'Skill', { skill: 'demo', args: 'TOOL ARGS' }),
      textTurn('TOOL DONE'),
    )
    await sendAndWait(first, id, seen.frames, 'load demo through the tool')
    expect(toolResultsOf(first.requests[2], 'skill-tool-1')).toEqual([{
      text: canonicalBody(cwd, 'demo', demoV1) + '\n\nARGUMENTS: TOOL ARGS',
      isError: false,
    }])
    expect(userFramesText(first.sm.getHistory(id))).not.toContain(body)
    expect(seen.frames.filter((frame) =>
      frame.type === 'user' && userText(frame).includes(body))).toEqual([])

    // Cutting at the raw user uuid includes its immediately following hidden
    // instruction, but not the later assistant or Skill-tool turns.
    const fork = await first.sm.fork(id, { resumeSessionAt: rawUuid })
    remember(first.sm, fork.id)
    const forkSeen = collect(first.sm, fork.id)
    first.scripts.push(textTurn('FORK REPLY'))
    await sendAndWait(first, fork.id, forkSeen.frames, 'fork next')
    const forkRequest = first.requests[3]
    expect(projectMessages(nonCatalogMessages(forkRequest.messages).slice(0, nonCatalogMessages(first.requests[0].messages).length)))
      .toEqual(projectMessages(nonCatalogMessages(first.requests[0].messages)))
    expect(nonCatalogMessages(forkRequest.messages).at(-1)).toEqual(userMessage('fork next'))
    const forkEvents = legacyEventsOf(loadNativeSessionLogSync(stateDir, fork.id))
    const forkRaw = forkEvents.findIndex((event) => event.type === 'user' && event.uuid === rawUuid)
    expect(forkEvents[forkRaw + 1]).toMatchObject({ type: 'session/skill', name: 'demo', body })
    expect(JSON.stringify(await first.provider.readHistoryPage(fork.id, { limit: 50 })))
      .toContain('/demo do X')
    forkSeen.unsubscribe()

    const branchHistory = [
      ...first.requests[2].messages,
      assistantMessage('TOOL DONE'),
    ]
    await first.sm.shutdown()
    const second = await makeFixture(stateDir)
    await second.sm.resume(id)
    remember(second.sm, id)
    const resumedSeen = collect(second.sm, id)
    second.scripts.push(textTurn('RESUME REPLY'))
    await sendAndWait(second, id, resumedSeen.frames, 'resume next')
    expect(projectMessages(second.requests[0].messages)).toEqual([
      ...projectMessages(branchHistory),
      ...projectMessages([userMessage('resume next')]),
    ])
    expect(framesText(second.sm.getHistory(id))).toContain('/demo do X')
    expect(userFramesText(second.sm.getHistory(id))).not.toContain(body)
    resumedSeen.unsubscribe()
    seen.unsubscribe()
  })

  it('applies persona and invocation policy, uses a reload on the next turn, and leaves unknown skills as text', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'DEMO-V1\n')
    await writeSkill(cwd, 'other', 'OTHER\n')
    await writeSkill(cwd, 'model-off', 'MODEL-OFF\n', ['disable-model-invocation: true'])
    await writeSkill(cwd, 'model-only', 'MODEL-ONLY\n', ['user-invocable: false'])
    const fx = await makeFixture(stateDir)
    fx.agentStore.upsert({
      name: 'other-only',
      description: 'Allow only other',
      prompt: 'OTHER-ONLY',
      skills: ['other'],
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    } as StoredAgentDefinition)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)

    fx.scripts.push(textTurn('V1 DONE'))
    await sendAndWait(fx, id, seen.frames, '/demo first')
    expect(nonCatalogMessages(fx.requests[0].messages).at(-1)).toEqual({
      role: 'user', content: [{ type: 'text', text: canonicalBody(cwd, 'demo', 'DEMO-V1\n') + '\n\nARGUMENTS: first' }],
    })

    await fx.sm.setAgent(id, 'other-only')
    expect(await commandNames(fx.sm, id)).not.toContain('demo')
    expect(await commandNames(fx.sm, id)).toContain('other')
    fx.scripts.push(textTurn('PERSONA EXCLUDED'))
    await sendAndWait(fx, id, seen.frames, '/demo excluded')
    expect(nonCatalogMessages(fx.requests[1].messages).at(-1)).toEqual(userMessage('/demo excluded'))
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id)))).toHaveLength(1)

    await fx.sm.setAgent(id, null)
    expect(await commandNames(fx.sm, id)).toContain('demo')
    await writeSkill(cwd, 'demo', 'DEMO-V2\n')
    await fx.sm.reloadSkills(id)
    fx.scripts.push(textTurn('V2 DONE'))
    await sendAndWait(fx, id, seen.frames, '/demo second')
    expect(nonCatalogMessages(fx.requests[2].messages).at(-1)).toEqual({
      role: 'user', content: [{ type: 'text', text: canonicalBody(cwd, 'demo', 'DEMO-V2\n') + '\n\nARGUMENTS: second' }],
    })
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id))).map((event) => event.body)).toEqual([
      canonicalBody(cwd, 'demo', 'DEMO-V1\n') + '\n\nARGUMENTS: first',
      canonicalBody(cwd, 'demo', 'DEMO-V2\n') + '\n\nARGUMENTS: second',
    ])

    fx.scripts.push(textTurn('MODEL OFF SLASH'))
    await sendAndWait(fx, id, seen.frames, '/model-off user allowed')
    expect(nonCatalogMessages(fx.requests[3].messages).at(-1)).toEqual({
      role: 'user', content: [{ type: 'text', text: canonicalBody(cwd, 'model-off', 'MODEL-OFF\n') + '\n\nARGUMENTS: user allowed' }],
    })
    fx.scripts.push(
      toolUseTurn('model-off-tool', 'Skill', { skill: 'model-off' }),
      textTurn('MODEL OFF TOOL REFUSED'),
    )
    await sendAndWait(fx, id, seen.frames, 'try model-off through the tool')
    expect(toolResultsOf(fx.requests[5], 'model-off-tool')).toEqual([{
      text: 'unknown skill: model-off', isError: true,
    }])

    fx.scripts.push(textTurn('MODEL ONLY SLASH IS TEXT'))
    await sendAndWait(fx, id, seen.frames, '/model-only slash refused')
    expect(nonCatalogMessages(fx.requests[6].messages).at(-1)).toEqual(userMessage('/model-only slash refused'))
    fx.scripts.push(
      toolUseTurn('model-only-tool', 'Skill', { skill: 'model-only', args: 'MODEL ARGS' }),
      textTurn('MODEL ONLY TOOL LOADED'),
    )
    await sendAndWait(fx, id, seen.frames, 'load model-only through the tool')
    expect(toolResultsOf(fx.requests[8], 'model-only-tool')).toEqual([{
      text: canonicalBody(cwd, 'model-only', 'MODEL-ONLY\n') + '\n\nARGUMENTS: MODEL ARGS',
      isError: false,
    }])

    fx.scripts.push(textTurn('UNKNOWN IS TEXT'))
    const unknownResult = await sendAndWait(fx, id, seen.frames, '/does-not-exist anything')
    expect(unknownResult.is_error).not.toBe(true)
    expect(nonCatalogMessages(fx.requests[9].messages).at(-1)).toEqual(userMessage('/does-not-exist anything'))
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id)))).toHaveLength(3)
    seen.unsubscribe()
  })

  it('scopes reloaded commands and execution to the active persona through the manager broadcast', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'DEMO\n')
    await writeSkill(cwd, 'other', 'OTHER\n')
    const fx = await makeFixture(stateDir)
    fx.agentStore.upsert({
      name: 'other-only',
      description: 'Allow only other',
      prompt: 'OTHER-ONLY',
      skills: ['other'],
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    } as StoredAgentDefinition)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)
    await fx.sm.setAgent(id, 'other-only')
    const otherCommand = { name: 'other', description: 'other description', argumentHint: '' }
    expect(await fx.sm.supportedCommands(id)).toEqual([...BUILTIN_ROWS, otherCommand])

    fx.scripts.push(textTurn('EXCLUDED BEFORE RELOAD'))
    await sendAndWait(fx, id, seen.frames, '/demo before reload')
    expect(nonCatalogMessages(fx.requests[0].messages).at(-1)).toEqual(userMessage('/demo before reload'))

    const changes: Frame[] = []
    const sub = fx.sm.subscribeCommandChanges(id)!
    void (async () => {
      for await (const change of sub.iterable) changes.push(change as Frame)
    })()
    expect(await fx.sm.reloadSkills(id)).toEqual({ skills: [...BUILTIN_ROWS, otherCommand] })
    await vi.waitFor(() => expect(changes).toContainEqual({ commands: [...BUILTIN_ROWS, otherCommand] }))
    expect(await fx.sm.supportedCommands(id)).toEqual([...BUILTIN_ROWS, otherCommand])

    fx.scripts.push(textTurn('EXCLUDED AFTER RELOAD'))
    await sendAndWait(fx, id, seen.frames, '/demo after reload')
    expect(nonCatalogMessages(fx.requests[1].messages).at(-1)).toEqual(userMessage('/demo after reload'))
    fx.scripts.push(textTurn('OTHER AFTER RELOAD'))
    await sendAndWait(fx, id, seen.frames, '/other still works')
    expect(nonCatalogMessages(fx.requests[2].messages).slice(-2)).toEqual([
      userMessage('/other still works'),
      { role: 'user', content: [{ type: 'text', text: canonicalBody(cwd, 'other', 'OTHER\n') + '\n\nARGUMENTS: still works' }] },
    ])
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id))).map((event) => event.name)).toEqual(['other'])
    sub.unsubscribe()
    seen.unsubscribe()
  })

  it('recovers a pre-request flush failure into identical next-live and resumed history without starting a stream', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'DURABLE FAILURE BODY\n')
    const first = await makeFixture(stateDir)
    const id = await createSession(first, cwd)
    const seen = collect(first.sm, id)
    const body = canonicalBody(cwd, 'demo', 'DURABLE FAILURE BODY\n') + '\n\nARGUMENTS: survives failure'
    const flush = vi.spyOn(liveHandle(first.sm, id).log, 'flush')
      .mockRejectedValueOnce(new Error('pre-request flush failed'))

    const failed = await sendAndWait(first, id, seen.frames, '/demo survives failure')
    expect(failed.is_error).toBe(true)
    expect(failed.result).toContain('pre-request flush failed')
    expect(first.requests).toHaveLength(0)
    flush.mockRestore()

    first.scripts.push(textTurn('RECOVERED LIVE'))
    await sendAndWait(first, id, seen.frames, 'next live')
    expect(first.requests).toHaveLength(1)
    expect(nonCatalogMessages(first.requests[0].messages).slice(-3)).toEqual([
      userMessage('/demo survives failure'),
      { role: 'user', content: [{ type: 'text', text: body }] },
      userMessage('next live'),
    ])
    const events = legacyEventsOf(loadNativeSessionLogSync(stateDir, id))
    expect(events.filter((event) => event.type === 'user' && JSON.stringify(event).includes('/demo survives failure')))
      .toHaveLength(1)
    expect(skillEvents(events).filter((event) => event.body === body)).toHaveLength(1)

    await first.sm.shutdown()
    const second = await makeFixture(stateDir)
    await second.sm.resume(id)
    remember(second.sm, id)
    const resumedSeen = collect(second.sm, id)
    second.scripts.push(textTurn('RECOVERED RESUME'))
    await sendAndWait(second, id, resumedSeen.frames, 'next resumed')
    expect(projectMessages(second.requests[0].messages)).toEqual([
      ...projectMessages(first.requests[0].messages),
      ...projectMessages([assistantMessage('RECOVERED LIVE'), userMessage('next resumed')]),
    ])
    resumedSeen.unsubscribe()
    seen.unsubscribe()
  })

  it('does not backfill a raw-only crash prefix or rewrite an old expanded user event', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'CURRENT BODY\n')
    const first = await makeFixture(stateDir)
    const crashedId = await createSession(first, cwd)
    const legacyId = await createSession(first, cwd)
    await first.sm.shutdown()

    await appendLogEvents(stateDir, crashedId, cwd, [{
      type: 'user',
      uuid: randomUUID(),
      session_id: crashedId,
      parent_tool_use_id: null,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '/demo crashed before injection' }] },
    }])
    const legacyDocument = [
      '---', 'name: demo', 'description: old expanded skill', '---', '', 'OLD EXPANDED BODY',
    ].join('\n')
    await appendLogEvents(stateDir, legacyId, cwd, [{
      type: 'user',
      uuid: randomUUID(),
      session_id: legacyId,
      parent_tool_use_id: null,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: legacyDocument }] },
    }, { type: 'turn/end', reason: 'completed' }])

    const second = await makeFixture(stateDir)
    await second.sm.resume(crashedId)
    remember(second.sm, crashedId)
    const seen = collect(second.sm, crashedId)
    second.scripts.push(textTurn('AFTER CRASH'))
    await sendAndWait(second, crashedId, seen.frames, 'after crash')
    expect(nonCatalogMessages(second.requests[0].messages).slice(-2)).toEqual([
      { role: 'user', content: [{ type: 'text', text: '/demo crashed before injection' }] },
      userMessage('after crash'),
    ])
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, crashedId)))).toEqual([])

    const legacyBefore = legacyEventsOf(loadNativeSessionLogSync(stateDir, legacyId))
    await second.sm.resume(legacyId)
    remember(second.sm, legacyId)
    expect(framesText(liveHandle(second.sm, legacyId).history)).toContain(legacyDocument)
    expect(framesText(liveHandle(second.sm, legacyId).history)).not.toContain('CURRENT BODY')
    const legacyPage = await second.provider.readHistoryPage(legacyId, { limit: 50 })
    expect(framesText(legacyPage.messages)).toContain(legacyDocument)
    expect(framesText(legacyPage.messages)).not.toContain('CURRENT BODY')
    expect(await second.sm.searchMessages('/demo original', { sessionId: legacyId })).toHaveLength(0)
    expect(await second.sm.searchMessages('OLD EXPANDED BODY', { sessionId: legacyId })).not.toHaveLength(0)
    expect(legacyEventsOf(loadNativeSessionLogSync(stateDir, legacyId))).toEqual(legacyBefore)
    expect(skillEvents(legacyBefore)).toEqual([])
    seen.unsubscribe()
  })

  it('feeds manual and automatic compaction the hidden instruction and the subagent report without exposing either projection', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'COMPACT SKILL BODY\n')
    const fx = await makeFixture(stateDir)
    const body = canonicalBody(cwd, 'demo', 'COMPACT SKILL BODY\n') + '\n\nARGUMENTS: compact this'

    const manualId = await createSession(fx, cwd, { permissionMode: 'bypassPermissions' })
    const manualSeen = collect(fx.sm, manualId)
    await runSlashWithSubagent(fx, manualId, manualSeen.frames, 'agent-manual')
    expect(framesText(fx.sm.getHistory(manualId))).not.toContain(body)
    expect(await fx.sm.searchMessages(body, { sessionId: manualId })).toHaveLength(0)
    let manualInput: Frame[] = []
    vi.mocked(summarizeForCompact).mockImplementationOnce(async (messages) => {
      manualInput = structuredClone(messages) as Frame[]
      return 'MANUAL SUMMARY'
    })
    const manualNext = await fx.sm.compact(manualId)
    remember(fx.sm, manualNext.id)
    const manualTexts = manualInput.map(frameText)
    expect(manualTexts.join('\n')).toContain('/demo compact this')
    expect(manualTexts.join('\n')).toContain(body)
    expect(manualInput.findIndex((frame) => frameText(frame).includes('/demo compact this')))
      .toBeLessThan(manualInput.findIndex((frame) => frameText(frame).includes(body)))
    expect(manualInput.some((frame) =>
      frame.parent_tool_use_id === 'agent-manual' && frameText(frame).includes('CHILD RESULT'))).toBe(true)
    manualSeen.unsubscribe()

    const autoId = await createSession(fx, cwd, {
      permissionMode: 'bypassPermissions',
      // The provider derives the threshold from the pinned effective window:
      // min(floor(0.8 × 85537), 85537 − 20000 − 65536) = 1 — output reserve +
      // headroom bind, so every scripted usage-10 turn crosses it.
      settings: { autoCompactWindow: 85537 },
    } as Partial<CreateOptions>)
    const autoSeen = collect(fx.sm, autoId)
    let autoInput: Frame[] = []
    vi.mocked(summarizeForCompact).mockImplementationOnce(async (messages) => {
      autoInput = structuredClone(messages) as Frame[]
      return 'AUTO SUMMARY'
    })
    await runSlashWithSubagent(fx, autoId, autoSeen.frames, 'agent-auto')
    await vi.waitFor(() => {
      expect(autoInput.length).toBeGreaterThan(0)
      expect(fx.sm.getHistory(autoId)?.some((frame) =>
        (frame as Frame).subtype === 'compact_boundary')).toBe(true)
    }, { timeout: 5000 })
    expect(autoInput.map(frameText).join('\n')).toContain(body)
    // The authoritative model-history input is model-visible only: the child's
    // sidechain copy is excluded; its report survives as the main-history Agent
    // tool_result. The manual half above keeps the full sidechain context —
    // sm.compact is the shared merged-ring path (/handoff + plugin-compact).
    expect(autoInput.some((frame) => frame.parent_tool_use_id === 'agent-auto')).toBe(false)
    expect(autoInput.some((frame) =>
      frame.parent_tool_use_id === null && frameText(frame).includes('CHILD RESULT'))).toBe(true)
    expect(framesText(fx.sm.getHistory(autoId))).not.toContain(body)
    expect(framesText((await fx.provider.readHistoryPage(autoId, { limit: 50 })).messages)).not.toContain(body)
    expect(await fx.sm.searchMessages(body, { sessionId: autoId })).toHaveLength(0)
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, autoId)))).toHaveLength(1)
    autoSeen.unsubscribe()
  })
}, { timeout: 20000 })

// Phase 7.4/7.6: a `$skill` mention is a HOST annotation on the prompt, not
// more prompt text. These prove the whole chain (manager → adapter → native
// core) lands the bodies in the turn that named them, through the `/name` seam.
describe('native mention skill injection (phase 7.4)', () => {
  it('injects the body after the prompt that named the skill, as a /name-shaped instruction', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'MENTION BODY\n')
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)
    const body = canonicalBody(cwd, 'demo', 'MENTION BODY\n')

    fx.scripts.push(textTurn('MENTION REPLY'))
    await fx.sm.send(id, '$demo run this', undefined, { names: ['demo'], maxBytes: 40_000 })
    await vi.waitFor(() => {
      expect(seen.frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(nonCatalogMessages(fx.requests[0].messages).slice(-2)).toEqual([
      userMessage('$demo run this'),
      userMessage(body),
    ])
    const events = legacyEventsOf(loadNativeSessionLogSync(stateDir, id))
    const raw = events.findIndex((event) =>
      event.type === 'user' && JSON.stringify(event.message.content).includes('$demo run this'))
    expect(events[raw + 1]).toMatchObject({ type: 'session/skill', name: 'demo', body })
    // Model-only, exactly like /name: the bubble and the search index keep the
    // prompt the user typed.
    expect(framesText(fx.sm.getHistory(id))).not.toContain(body)
    expect(await fx.sm.searchMessages(body, { sessionId: id })).toHaveLength(0)
    seen.unsubscribe()
  })

  it('injects one body per named skill, in document order (phase 7.6)', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'alpha', 'ALPHA BODY\n')
    await writeSkill(cwd, 'beta', 'BETA BODY\n')
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)
    const alpha = canonicalBody(cwd, 'alpha', 'ALPHA BODY\n')
    const beta = canonicalBody(cwd, 'beta', 'BETA BODY\n')

    fx.scripts.push(textTurn('TWO BODY REPLY'))
    await fx.sm.send(id, '$alpha then $beta', undefined, { names: ['alpha', 'beta'], maxBytes: 40_000 })
    await vi.waitFor(() => {
      expect(seen.frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(nonCatalogMessages(fx.requests[0].messages).slice(-3)).toEqual([
      userMessage('$alpha then $beta'),
      userMessage(alpha),
      userMessage(beta),
    ])
    // Both bodies anchor to the SAME prompt, so compaction keeps them together.
    const handle = (fx.sm as unknown as {
      sessions: Map<string, { services: { handle: { getSkillCompactionEntries?: () => readonly { afterUserUuid: string; body: string }[] } } }>
    }).sessions.get(id)!.services.handle
    const entries = handle.getSkillCompactionEntries?.()
    expect(entries).toHaveLength(2)
    expect(entries![0]).toEqual({ afterUserUuid: expect.any(String), body: alpha })
    expect(entries![1]).toEqual({ afterUserUuid: entries![0]!.afterUserUuid, body: beta })
    seen.unsubscribe()
  })

  it('spends the turn budget by fair share, skipping the body that does not fit its share', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'huge', `${'X'.repeat(6_000)}\n`)
    await writeSkill(cwd, 'tiny', 'TINY BODY\n')
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)
    const tiny = canonicalBody(cwd, 'tiny', 'TINY BODY\n')

    fx.scripts.push(textTurn('SHARE REPLY'))
    // 8 KiB for two bodies: the first share (4 KiB) cannot hold `huge`, so it is
    // skipped without truncation and its share rolls to `tiny`.
    await fx.sm.send(id, '$huge $tiny', undefined, { names: ['huge', 'tiny'], maxBytes: 8 * 1024 })
    await vi.waitFor(() => {
      expect(seen.frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(nonCatalogMessages(fx.requests[0].messages).slice(-2)).toEqual([
      userMessage('$huge $tiny'),
      userMessage(tiny),
    ])
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id)))).toHaveLength(1)
    seen.unsubscribe()
  })

  it('skips a body over its share but still runs the turn', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'big', `${'X'.repeat(40 * 1024)}\n`)
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)

    fx.scripts.push(textTurn('BIG REPLY'))
    await fx.sm.send(id, '$big go', undefined, { names: ['big'], maxBytes: 32 * 1024 })
    await vi.waitFor(() => {
      expect(seen.frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(nonCatalogMessages(fx.requests[0].messages).at(-1)).toEqual(userMessage('$big go'))
    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id)))).toEqual([])
    seen.unsubscribe()
  })

  it('does not stack a mention body onto a prompt that already IS a /name invocation', async () => {
    const { cwd, stateDir } = await makeEnv()
    await writeSkill(cwd, 'demo', 'DEDUPE BODY\n')
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, cwd)
    const seen = collect(fx.sm, id)

    fx.scripts.push(textTurn('DEDUPE REPLY'))
    await fx.sm.send(id, '/demo do X', undefined, { names: ['demo'], maxBytes: 40_000 })
    await vi.waitFor(() => {
      expect(seen.frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(skillEvents(legacyEventsOf(loadNativeSessionLogSync(stateDir, id)))).toHaveLength(1)
    expect(nonCatalogMessages(fx.requests[0].messages).slice(-2)).toEqual([
      userMessage('/demo do X'),
      userMessage(canonicalBody(cwd, 'demo', 'DEDUPE BODY\n') + '\n\nARGUMENTS: do X'),
    ])
    seen.unsubscribe()
  })
}, { timeout: 20000 })
