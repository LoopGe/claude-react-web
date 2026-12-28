// server/providers/native/e2e-mcp.test.ts
//
// End-to-end proof of P1.2 through SessionManager: a native session created
// through the manager's real spawn path (first-party `injectAll` included)
// exposes the in-process git-tools server AND user-supplied MCP servers to the
// model, routes their calls, honours permission decisions, and applies
// replace / toggle mutations on the next turn. Fixture shape copied from
// e2e.test.ts (temp-dir SessionStore + custom ProviderRegistry + scripted
// `_testStream`); the tool-call scripting mirrors native-session.test.ts's MCP
// test. The temp dir is a real git repo so the first-party git-tools server
// has a working tree to report on.
//
// The last test proves host-global stdio SHARING through the same manager
// path: two sessions with an identical external stdio config drive ONE real
// child (stdio-server.mjs fixture), both route calls through it, deleting one
// session keeps it alive for the survivor, and deleting the last reaps it.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { ProviderRegistry } from '../registry.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import type { CanonicalEvent } from './canonical.js'
import type { NativeMcpServerConfig } from './mcp/connections.js'
import { childIdentity, sharingKey } from './mcp/shared-record.js'
import type { SharedRegistry } from './mcp/shared-registry.js'
import { activate } from '../../../plugins/git-tools/dist/service.mjs'
import { defineTool, toolServerRegistry } from '../../tool-servers/registry.js'
import type { PluginToolDefinition, PluginToolServerLease } from '../../tool-servers/types.js'

const execFileAsync = promisify(execFile)

const GIT_STATUS_FQN = 'mcp__git-tools__git_status'
const ECHO_FQN = 'mcp__a__echo'
const EXT_ECHO_FQN = 'mcp__ext__echo'
const stdioFixturePath = fileURLToPath(new URL('./mcp/fixtures/stdio-server.mjs', import.meta.url))

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

function toolUseTurn(id: string, name: string, inputJson = '{}'): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: inputJson } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
  ]
}

/** A real in-process MCP server with one `echo` tool — the same fixture the
 *  connection manager's and provider's own tests use. */
/** A real in-process MCP server with one TEXT resource, for the model-facing
 *  resource tools. */
function resourceServer(name = 'res-server'): McpServer {
  const server = new McpServer({ name, version: '1.0.0' })
  server.registerResource(
    'notes',
    'res://notes',
    { mimeType: 'text/plain', description: 'A note' },
    async () => ({ contents: [{ uri: 'res://notes', mimeType: 'text/plain', text: 'hello resource' }] }),
  )
  return server
}

function echoServer(name = 'echo-server'): McpServer {
  const server = new McpServer({ name, version: '1.0.0' })
  server.registerTool(
    'echo',
    { description: 'Echo the given text back.', inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: 'text', text }] }),
  )
  return server
}

/** A real in-process MCP server whose `ask` tool elicits a form answer. */
function elicitingServer(name = 'asker'): McpServer {
  const server = new McpServer({ name, version: '1.0.0' })
  server.registerTool(
    'ask',
    { description: 'Ask the user their name.' },
    async () => {
      const result = await server.server.elicitInput({
        message: 'Your name?',
        requestedSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
      } as never)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )
  return server
}

/** A real in-process MCP server whose shot tool returns text + a real 1x1 PNG. */
const SHOT_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
function imageServer(name = 'image-server'): McpServer {
  const server = new McpServer({ name, version: '1.0.0' })
  server.registerTool(
    'shot',
    { description: 'Return a screenshot image.' },
    async () => ({
      content: [
        { type: 'text', text: 'shot ok' },
        { type: 'image', data: SHOT_PNG_BASE64, mimeType: 'image/png' },
      ],
    }),
  )
  return server
}

/** A real in-process MCP server with one required-argument prompt. */
function promptServer(name = 'prompter'): McpServer {
  const server = new McpServer(
    { name, version: '1.0.0' },
    { instructions: 'Call greet before answering an introduction.' },
  )
  server.registerPrompt(
    'greet',
    { description: 'Greet someone', argsSchema: { who: z.string() } },
    async ({ who }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `Hello ${who} from the server prompt` } }],
    }),
  )
  return server
}

type Frame = Record<string, any>

interface StreamRequest {
  tools: Array<{ name: string }>
  messages: Array<{ role: string; content: unknown }>
  system?: string
}

interface CapturedToolResult {
  tool_use_id: string
  text: string
  is_error: boolean
}

type CreateOptions = Parameters<SessionManager['create']>[0]
type ToolPermission = NonNullable<CreateOptions['canUseTool']>
interface SeenPermission {
  name: string
  options: Record<string, unknown>
}

/** `canUseTool` that records every request and allows it. The default
 *  permission mode keeps the request flowing (a bypass session would skip the
 *  handler entirely). */
function allowingCanUseTool(seen: SeenPermission[]): ToolPermission {
  const handler = async (
    name: string,
    input: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => {
    seen.push({ name, options })
    return { behavior: 'allow' as const, updatedInput: input }
  }
  return handler as unknown as ToolPermission
}

function denyingCanUseTool(message: string): ToolPermission {
  const handler = async () => ({ behavior: 'deny' as const, message })
  return handler as unknown as ToolPermission
}

/** Every tool_result block across a request's messages, in order. Tool results
 *  are the `user` message the turn loop pushes before the follow-up round. */
function toolResultsOf(request: StreamRequest): CapturedToolResult[] {
  const out: CapturedToolResult[] = []
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_result') continue
      const content = Array.isArray(block.content)
        ? (block.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n')
        : ''
      out.push({
        tool_use_id: String(block.tool_use_id),
        text: content,
        is_error: block.is_error === true,
      })
    }
  }
  return out
}

const managers: SessionManager[] = []
const sessionIds: Array<{ sm: SessionManager; id: string }> = []
const dirs: string[] = []
let gitToolsLease: PluginToolServerLease | undefined

beforeAll(async () => {
  await activate({
    tools: {
      z: z as never,
      defineTool,
      register: (serverId: string, provider: { tools: PluginToolDefinition[] }) => {
        gitToolsLease = toolServerRegistry.register({
          serverId,
          pluginId: 'git-tools.claude-react-web',
          source: 'bundled',
          title: 'Git',
          description: 'Git tools',
          defaultEnabled: true,
          requiresCwd: true,
          tools: provider.tools,
          createContext: ({ sessionId, signal, toolCallId }) => ({
            pluginId: 'git-tools.claude-react-web',
            sessionId,
            cwd: '/repo',
            toolCallId,
            signal,
            log: { info() {}, warn() {}, error() {}, debug() {} },
            git: {
              status: async () => ({
                isRepo: true,
                branch: 'main',
                staged: [],
                unstaged: [],
                untracked: [],
              }),
            } as never,
            ai: { request: async () => ({ text: '' }) } as never,
            storage: {} as never,
            secrets: {} as never,
            config: { get: async () => ({}) } as never,
            workspace: {} as never,
            session: {} as never,
            network: { fetch } as never,
            dialogs: { approve: async () => ({ outcome: 'unavailable' as const, reason: 'test' }) },
          }),
        })
        return gitToolsLease
      },
    },
  })
})

afterAll(() => gitToolsLease?.dispose())

afterEach(async () => {
  for (const { sm, id } of sessionIds) {
    try { await sm.delete(id) } catch { /* already gone */ }
  }
  sessionIds.length = 0
  for (const sm of managers) await sm.shutdown()
  managers.length = 0
  await new Promise((r) => setTimeout(r, 80)) // let in-flight sidecar writes land before rmdir
  // maxRetries absorbs the Windows EBUSY from a fire-and-forget git anchor
  // probe (captureGitHead) still holding the temp dir as its cwd.
  for (const d of dirs) {
    try {
      await rm(d, { recursive: true, force: true, maxRetries: 30, retryDelay: 150 })
    } catch (err) {
      // Temp-dir cleanup only: Windows can keep EBUSY after a stdio child exits
      // under load; never turn that into a test failure.
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw err
    }
  }
  dirs.length = 0
})

/** A session cwd that is a real git work tree, plus a SEPARATE temp state dir
 *  — the production layout (`~/.claude-react-web` vs. the project repo).
 *  Keeping the state dir outside the work tree also keeps the snapshot
 *  sidecar's shadow repo out of the tree it captures. */
async function makeEnv(): Promise<{ cwd: string; stateDir: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'sm-native-mcp-e2e-'))
  const stateDir = await mkdtemp(join(tmpdir(), 'sm-native-mcp-state-'))
  dirs.push(cwd, stateDir)
  await execFileAsync('git', ['init', '--quiet'], { cwd })
  return { cwd, stateDir }
}

interface Fixture {
  sm: SessionManager
  provider: NativeProvider
  requests: StreamRequest[]
  scripts: CanonicalEvent[][]
}

async function makeFixture(stateDir: string): Promise<Fixture> {
  const store = new SessionStore({ stateDir })
  await store.load()
  const provider = new NativeProvider({ stateDir, ports: makeNativePorts({ stateDir }) })
  const requests: StreamRequest[] = []
  const scripts: CanonicalEvent[][] = []
  ;(provider as unknown as { _testStream: unknown })._testStream = async function* (req: {
    tools: Array<{ name: string }>
    messages: Array<{ role: string; content: unknown }>
    system?: string
  }) {
    // Snapshot the request: `req.messages` is the session's live history array,
    // mutated by later rounds, so a captured reference would show the FINAL
    // transcript instead of what this request actually sent.
    requests.push({ tools: req.tools, messages: structuredClone(req.messages), system: req.system })
    for (const ev of scripts.shift() ?? []) yield ev
  }
  const registry = new ProviderRegistry()
  registry.register(provider)
  const sm = new SessionManager({ store, providers: registry })
  managers.push(sm)
  return { sm, provider, requests, scripts }
}

/** The provider's host-global shared MCP registry (private field; the same
 *  test seam native-provider.mcp.test.ts reads). */
function registryOf(provider: NativeProvider): SharedRegistry {
  return (provider as unknown as { mcpRegistry: SharedRegistry }).mcpRegistry
}

async function createSession(
  fx: Fixture,
  cwd: string,
  opts: {
    mcpServers?: Record<string, unknown>
    canUseTool: ToolPermission
    permissionMode?: CreateOptions['permissionMode']
    settings?: CreateOptions['settings']
  },
): Promise<string> {
  const info = await fx.sm.create({
    cwd,
    model: 'test-model',
    provider: 'native',
    title: 'mcp-e2e',
    ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    ...(opts.settings ? { settings: opts.settings } : {}),
    ...(opts.mcpServers
      ? { mcpServers: opts.mcpServers as unknown as CreateOptions['mcpServers'] }
      : {}),
    canUseTool: opts.canUseTool,
  })
  sessionIds.push({ sm: fx.sm, id: info.id })
  return info.id
}

function collectFrames(sm: SessionManager, id: string): { frames: Frame[]; unsubscribe: () => void } {
  const sub = sm.subscribe(id)
  const frames: Frame[] = []
  void (async () => {
    for await (const f of sub.iterable) frames.push(f as Frame)
  })()
  return { frames, unsubscribe: () => sub.unsubscribe() }
}

/** Send one turn and wait for its (and only its) result frame. */
async function sendAndWait(
  fx: Fixture,
  id: string,
  frames: Frame[],
  text: string,
  expectedResults: number,
): Promise<void> {
  await fx.sm.send(id, text)
  await vi.waitFor(() => {
    expect(frames.filter((f) => f.type === 'result')).toHaveLength(expectedResults)
  }, { timeout: 5000 })
}

function toolNames(request: StreamRequest): string[] {
  return request.tools.map((t) => t.name)
}

describe('native MCP end to end through SessionManager', () => {
  it('lazily enables automation-tools and plugin-dev-tools only when their slash commands are sent', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const fakeCtx = (sessionId: string, signal: AbortSignal, toolCallId: string) => ({
      pluginId: 'claude-react-web',
      sessionId,
      cwd: '/repo',
      toolCallId,
      signal,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      git: {} as never,
      ai: { request: async () => ({ text: '' }) } as never,
      storage: {} as never,
      secrets: {} as never,
      config: { get: async () => ({}) } as never,
      workspace: {} as never,
      session: {} as never,
      network: { fetch } as never,
      dialogs: { approve: async () => ({ outcome: 'unavailable' as const, reason: 'test' }) },
    })
    const registerLazyServer = (serverId: string): PluginToolServerLease => toolServerRegistry.register({
      serverId,
      pluginId: 'claude-react-web',
      source: 'bundled',
      title: serverId,
      description: serverId,
      defaultEnabled: false,
      requiresCwd: false,
      tools: [
        defineTool({
          name: 'ping',
          description: 'Ping',
          input: {},
          annotations: { readOnlyHint: true },
          handler: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
        }),
      ],
      createContext: ({ sessionId, signal, toolCallId }) => fakeCtx(sessionId, signal, toolCallId) as never,
    })
    const devLease = registerLazyServer('plugin-dev-tools')
    const automationLease = registerLazyServer('automation-tools')
    let idA: string | undefined
    let idB: string | undefined
    try {
      fx.scripts.push(
        textTurn('hello reply'),
        textTurn('plugin reply'),
        textTurn('still enabled'),
        textTurn('automation reply'),
      )
      idA = await createSession(fx, cwd, { canUseTool: allowingCanUseTool([]) })
      const a = collectFrames(fx.sm, idA)
      await sendAndWait(fx, idA, a.frames, 'hello', 1)
      expect(toolNames(fx.requests[0])).toContain(GIT_STATUS_FQN)
      expect(toolNames(fx.requests[0])).not.toContain('mcp__plugin-dev-tools__ping')
      expect(toolNames(fx.requests[0])).not.toContain('mcp__automation-tools__ping')

      await sendAndWait(fx, idA, a.frames, '/create-plugin make a demo', 2)
      expect(toolNames(fx.requests[1])).toContain('mcp__plugin-dev-tools__ping')
      expect(toolNames(fx.requests[1])).not.toContain('mcp__automation-tools__ping')
      expect(fx.sm.toolServerStatus(idA).find((s) => s.name === 'plugin-dev-tools')?.enabled).toBe(true)
      expect(fx.sm.toolServerStatus(idA).find((s) => s.name === 'automation-tools')?.enabled).toBe(false)

      await sendAndWait(fx, idA, a.frames, 'next turn', 3)
      expect(toolNames(fx.requests[2])).toContain('mcp__plugin-dev-tools__ping')

      idB = await createSession(fx, cwd, { canUseTool: allowingCanUseTool([]) })
      const b = collectFrames(fx.sm, idB)
      await sendAndWait(fx, idB, b.frames, '/automation daily report', 1)
      // One shared global request counter: B's first turn is request index 3.
      expect(toolNames(fx.requests[3])).toContain('mcp__automation-tools__ping')
      expect(toolNames(fx.requests[3])).not.toContain('mcp__plugin-dev-tools__ping')
      expect(fx.sm.toolServerStatus(idB).find((s) => s.name === 'automation-tools')?.enabled).toBe(true)
      expect(fx.sm.toolServerStatus(idB).find((s) => s.name === 'plugin-dev-tools')?.enabled).toBe(false)
      a.unsubscribe()
      b.unsubscribe()
    } finally {
      if (idA) await fx.sm.delete(idA).catch(() => {})
      if (idB) await fx.sm.delete(idB).catch(() => {})
      devLease.dispose()
      automationLease.dispose()
    }
  })

  it('exposes the first-party git-tools server and routes its call', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(toolUseTurn('g1', GIT_STATUS_FQN), textTurn('status reported'))
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, { canUseTool: allowingCanUseTool(seen) })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'check the status', 1)
    unsubscribe()

    // The manager's spawn-time first-party injection reaches the model.
    expect(toolNames(fx.requests[0])).toContain(GIT_STATUS_FQN)
    // The permission request carries the server OWNED by the FQN, resolved
    // from discovery metadata (never parsed back out of the name).
    const permission = seen.find((s) => s.name === GIT_STATUS_FQN)
    expect(permission?.options).toMatchObject({
      mcpServer: { name: 'git-tools', source: 'sdk' },
    })
    // The follow-up round carries the real git status output as a tool_result.
    const gitResults = fx.requests.slice(1).flatMap(toolResultsOf).filter((r) => r.tool_use_id === 'g1')
    expect(gitResults).toHaveLength(1)
    expect(gitResults[0].is_error).toBe(false)
    expect(gitResults[0].text).toContain('branch')
    expect(frames.some((f) => f.type === 'result' && f.result === 'status reported')).toBe(true)
  })

  it('connects an external in-memory MCP server, calls it, and reports both in status', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('e1', ECHO_FQN, JSON.stringify({ text: 'hi from mcp' })),
      textTurn('echoed'),
    )
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, {
      mcpServers: { a: { type: 'sdk', name: 'a', instance: echoServer() } },
      canUseTool: allowingCanUseTool(seen),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'echo something', 1)
    unsubscribe()

    // The user-supplied server's tool is advertised alongside the first-party
    // one in the very first request.
    expect(toolNames(fx.requests[0])).toContain(ECHO_FQN)
    expect(toolNames(fx.requests[0])).toContain(GIT_STATUS_FQN)
    const echoResults = toolResultsOf(fx.requests[1]).filter((r) => r.tool_use_id === 'e1')
    expect(echoResults).toEqual([{ tool_use_id: 'e1', text: 'hi from mcp', is_error: false }])
    // Both servers surface as `sdk` session-scoped entries with their tools,
    // and nothing secret leaks into the status payload.
    const statuses = (await fx.sm.mcpServerStatus(id)) as Array<Record<string, unknown>>
    expect(statuses.map((s) => s.name).sort()).toEqual(['a', 'git-tools'])
    for (const status of statuses) {
      expect(status).toMatchObject({ status: 'connected', source: 'sdk', scope: 'session' })
      expect(Array.isArray(status.tools)).toBe(true)
    }
    expect(
      (statuses.find((s) => s.name === 'a')!.tools as Array<{ name: string }>).map((t) => t.name),
    ).toEqual(['echo'])
    expect(
      (statuses.find((s) => s.name === 'git-tools')!.tools as Array<{ name: string }>).map((t) => t.name),
    ).toContain('git_status')
    expect(JSON.stringify(statuses)).not.toMatch(/"env"|"headers"/)
  })

  it('returns an error result for a denied call and keeps the turn going', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(toolUseTurn('d1', GIT_STATUS_FQN), textTurn('denial acknowledged'))
    const id = await createSession(fx, cwd, {
      canUseTool: denyingCanUseTool('denied by test'),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'try a denied tool', 1)
    unsubscribe()

    const denied = toolResultsOf(fx.requests[1]).filter((r) => r.tool_use_id === 'd1')
    expect(denied).toEqual([{ tool_use_id: 'd1', text: 'denied by test', is_error: true }])
    // The model's follow-up round still ran with the error result.
    expect(fx.requests).toHaveLength(2)
    expect(frames.some((f) => f.type === 'result' && f.result === 'denial acknowledged')).toBe(true)
  })

  it('applies dynamic-server replace and first-party toggles on the next turn', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('e1', ECHO_FQN, JSON.stringify({ text: 'hi' })),
      textTurn('first'),
      textTurn('after replace'),
      textTurn('after disable'),
      textTurn('after enable'),
    )
    const id = await createSession(fx, cwd, {
      mcpServers: { a: { type: 'sdk', name: 'a', instance: echoServer() } },
      canUseTool: allowingCanUseTool([]),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'echo', 1)
    expect(toolNames(fx.requests[0])).toContain(ECHO_FQN)
    expect(toolNames(fx.requests[0])).toContain(GIT_STATUS_FQN)

    // Replace semantics: the external server is dropped, the first-party
    // server is re-injected by the manager on the same call.
    await fx.sm.setMcpServers(id, {})
    await sendAndWait(fx, id, frames, 'after replace', 2)
    expect(toolNames(fx.requests[2])).not.toContain(ECHO_FQN)
    expect(toolNames(fx.requests[2])).toContain(GIT_STATUS_FQN)

    // First-party off: the tool disappears from the next turn's request.
    await fx.sm.setFirstPartyTool(id, 'git-tools', false)
    await sendAndWait(fx, id, frames, 'after disable', 3)
    expect(toolNames(fx.requests[3])).not.toContain(GIT_STATUS_FQN)

    // Re-enable: the next turn advertises it again.
    await fx.sm.setFirstPartyTool(id, 'git-tools', true)
    await sendAndWait(fx, id, frames, 'after enable', 4)
    expect(toolNames(fx.requests[4])).toContain(GIT_STATUS_FQN)

    unsubscribe()
  })

  it('shares ONE stdio child across two sessions; delete keeps it until the last user', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    // The bye marker lives in the state dir, keeping the git work tree clean.
    const byePath = join(stateDir, 'bye.txt')
    const cfg: NativeMcpServerConfig = { type: 'stdio', command: 'node', args: [stdioFixturePath, byePath] }
    const key = sharingKey(cfg)
    const reg = registryOf(fx.provider)
    fx.scripts.push(
      toolUseTurn('e1', EXT_ECHO_FQN, JSON.stringify({ text: 'from session one' })),
      textTurn('one done'),
      toolUseTurn('e2', EXT_ECHO_FQN, JSON.stringify({ text: 'from session two' })),
      textTurn('two done'),
      toolUseTurn('e3', EXT_ECHO_FQN, JSON.stringify({ text: 'survivor still works' })),
      textTurn('three done'),
    )
    const id1 = await createSession(fx, cwd, { mcpServers: { ext: cfg }, canUseTool: allowingCanUseTool([]) })
    const id2 = await createSession(fx, cwd, { mcpServers: { ext: cfg }, canUseTool: allowingCanUseTool([]) })
    const c1 = collectFrames(fx.sm, id1)
    const c2 = collectFrames(fx.sm, id2)

    // Both manager-created sessions acquire the SAME provider-owned record:
    // one registry entry, two users, one real child PID.
    await vi.waitFor(() => {
      expect(reg.get(key)?.users).toBe(2)
    }, { timeout: 8000 })
    const record = reg.get(key)!
    await record.ready
    expect(record.status).toBe('connected')
    expect(reg.size).toBe(1)
    const pid = record.pid!
    expect(pid).toBeGreaterThan(0)

    // Both sessions advertise the shared tool under their own session-local
    // name (re-projected, never the env-bearing sharing key) alongside the
    // first-party server, and both calls route through the ONE child.
    await sendAndWait(fx, id1, c1.frames, 'echo from one', 1)
    await sendAndWait(fx, id2, c2.frames, 'echo from two', 1)
    expect(toolNames(fx.requests[0])).toContain(EXT_ECHO_FQN)
    expect(toolNames(fx.requests[0])).toContain(GIT_STATUS_FQN)
    expect(toolNames(fx.requests[2])).toContain(EXT_ECHO_FQN)
    expect(toolResultsOf(fx.requests[1]).filter((r) => r.tool_use_id === 'e1'))
      .toEqual([{ tool_use_id: 'e1', text: 'from session one', is_error: false }])
    expect(toolResultsOf(fx.requests[3]).filter((r) => r.tool_use_id === 'e2'))
      .toEqual([{ tool_use_id: 'e2', text: 'from session two', is_error: false }])
    // No respawn across turns: the same child served both sessions.
    expect(record.pid).toBe(pid)
    expect(record.users).toBe(2)
    for (const id of [id1, id2]) {
      const statuses = (await fx.sm.mcpServerStatus(id)) as Array<Record<string, unknown>>
      expect(statuses.find((s) => s.name === 'ext')).toMatchObject({ status: 'connected', scope: 'global' })
    }

    // Deleting one session releases only ITS ref: the child stays alive and
    // the surviving session still routes calls through it.
    await fx.sm.delete(id1)
    await vi.waitFor(() => {
      expect(record.users).toBe(1)
    }, { timeout: 8000 })
    expect(reg.size).toBe(1)
    expect(existsSync(byePath)).toBe(false)
    expect(childIdentity(pid)).not.toBeNull()
    await sendAndWait(fx, id2, c2.frames, 'survivor echo', 2)
    expect(toolResultsOf(fx.requests[5]).filter((r) => r.tool_use_id === 'e3'))
      .toEqual([{ tool_use_id: 'e3', text: 'survivor still works', is_error: false }])
    expect(record.pid).toBe(pid)

    // Deleting the LAST user reaps the child: the registry drops the record,
    // the fixture writes its bye marker, and the PID's identity reads null.
    await fx.sm.delete(id2)
    await vi.waitFor(() => {
      expect(reg.size).toBe(0)
    }, { timeout: 8000 })
    await vi.waitFor(() => {
      expect(existsSync(byePath)).toBe(true)
    }, { timeout: 5000 })
    expect(record.users).toBe(0)
    expect(childIdentity(pid)).toBeNull()

    c1.unsubscribe()
    c2.unsubscribe()
  }, 15_000)
})

// ── Per-server permission-mode override (CLI `setMcpPermissionModeOverride`) ─
//
// The pin replaces the SESSION mode for one server's tool calls, and only while
// the session is loose (bypass / auto). That is what makes the control channel
// tighten-only: a dead-default session can never be loosened by pinning
// "auto". Non-MCP tools keep the session mode untouched.
describe('native per-server MCP permission-mode override', () => {
  const ECHO_INPUT = JSON.stringify({ text: 'pinned echo' })

  function echoSession(): Record<string, unknown> {
    return { a: { type: 'sdk', name: 'a', instance: echoServer() } }
  }

  it('a "default" pin forces the permission prompt inside a bypass session', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('b1', 'Bash', JSON.stringify({ command: 'echo plain-bypass' })),
      toolUseTurn('e1', ECHO_FQN, ECHO_INPUT),
      textTurn('done'),
    )
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, {
      permissionMode: 'bypassPermissions',
      mcpServers: echoSession(),
      canUseTool: allowingCanUseTool(seen),
    })
    await fx.sm.setMcpPermissionModeOverride(id, 'a', 'default')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'respect the pin', 1)
    unsubscribe()

    const echoPermission = seen.find((s) => s.name === ECHO_FQN)
    expect(echoPermission?.options).toMatchObject({
      permissionMode: 'default',
      mcpServer: { name: 'a' },
    })
    // The pin is scoped to that SERVER: a Bash call is still bypassed silently.
    expect(seen.filter((s) => s.name === 'Bash')).toHaveLength(0)
    const echoResult = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'e1')
    expect(echoResult).toMatchObject({ text: 'pinned echo', is_error: false })
  })

  it('an "auto" pin hands the call to the classifier instead of the bypass', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(toolUseTurn('e1', ECHO_FQN, ECHO_INPUT), textTurn('done'))
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, {
      permissionMode: 'bypassPermissions',
      mcpServers: echoSession(),
      canUseTool: allowingCanUseTool(seen),
    })
    await fx.sm.setMcpPermissionModeOverride(id, 'a', 'auto')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'classify it', 1)
    unsubscribe()

    expect(seen.find((s) => s.name === ECHO_FQN)?.options).toMatchObject({ permissionMode: 'auto' })
  })

  it('clearing the pin restores the bypass fast path', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(toolUseTurn('e1', ECHO_FQN, ECHO_INPUT), textTurn('done'))
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, {
      permissionMode: 'bypassPermissions',
      mcpServers: echoSession(),
      canUseTool: allowingCanUseTool(seen),
    })
    await fx.sm.setMcpPermissionModeOverride(id, 'a', 'default')
    await fx.sm.setMcpPermissionModeOverride(id, 'a', null)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'unpinned again', 1)
    unsubscribe()

    // No pin → the per-call handler is never consulted and the call just runs.
    expect(seen).toHaveLength(0)
    expect(toolResultsOf(fx.requests[1]).find((r) => r.tool_use_id === 'e1'))
      .toMatchObject({ text: 'pinned echo', is_error: false })
  })

  it('never loosens a default-mode session', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(toolUseTurn('e1', ECHO_FQN, ECHO_INPUT), textTurn('done'))
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, {
      permissionMode: 'default',
      mcpServers: echoSession(),
      canUseTool: allowingCanUseTool(seen),
    })
    await fx.sm.setMcpPermissionModeOverride(id, 'a', 'auto')
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'try to loosen', 1)
    unsubscribe()

    expect(seen.find((s) => s.name === ECHO_FQN)?.options).toMatchObject({ permissionMode: 'default' })
  })

  it('warns on an unknown server name but keeps the pin for a later connect', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, cwd, { canUseTool: allowingCanUseTool([]) })

    await expect(fx.sm.setMcpPermissionModeOverride(id, 'not-configured', 'default'))
      .resolves.toEqual({ warning: expect.stringContaining('no MCP server named "not-configured"') })
    // First-party + user-configured names are known without a connection pass.
    await expect(fx.sm.setMcpPermissionModeOverride(id, 'git-tools', 'default')).resolves.toEqual({})
  })
})

// ── Model-facing MCP resource tools ────────────────────────────────────────
describe('native MCP resource tools end to end', () => {
  it('lists a server resource and reads its text through the session', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('l1', 'ListMcpResources', JSON.stringify({ server: 'res' })),
      toolUseTurn('r1', 'ReadMcpResource', JSON.stringify({ server: 'res', uri: 'res://notes' })),
      textTurn('read the note'),
    )
    const seen: SeenPermission[] = []
    const id = await createSession(fx, cwd, {
      mcpServers: { res: { type: 'sdk', name: 'res', instance: resourceServer() } },
      canUseTool: allowingCanUseTool(seen),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'read the mcp note', 1)
    unsubscribe()

    // The tools are advertised next to the regular builtin set.
    expect(toolNames(fx.requests[0])).toEqual(
      expect.arrayContaining(['ListMcpResources', 'ReadMcpResource', 'RefreshMcpTools', 'Bash']),
    )
    expect(seen.filter((s) => s.name === 'ListMcpResources' || s.name === 'ReadMcpResource'))
      .toHaveLength(2)
    const listing = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'l1')
    expect(JSON.parse(listing!.text)).toEqual([
      { uri: 'res://notes', name: 'notes', mimeType: 'text/plain', description: 'A note', server: 'res' },
    ])
    const read = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'r1')
    expect(JSON.parse(read!.text)).toEqual({
      contents: [{ uri: 'res://notes', mimeType: 'text/plain', text: 'hello resource' }],
    })
  })

  it('refreshes a connected server over the live connection', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('f1', 'RefreshMcpTools', JSON.stringify({ server: 'a' })),
      textTurn('refreshed'),
    )
    const id = await createSession(fx, cwd, {
      mcpServers: { a: { type: 'sdk', name: 'a', instance: echoServer() } },
      canUseTool: allowingCanUseTool([]),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'refresh tools', 1)
    unsubscribe()

    const refreshed = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'f1')
    const [json] = refreshed!.text.split('\n\n')
    expect(JSON.parse(json!)).toEqual([
      { server: 'a', status: 'refreshed', toolCount: 1, added: [], removed: [] },
    ])
    // The same-tool list survives the refresh: the echo tool is still there.
    expect(toolNames(fx.requests.at(-1)!)).toContain(ECHO_FQN)
  })

  it('lists MCP prompts as slash commands and injects prompts/get output', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(textTurn('prompt ran'))
    const id = await createSession(fx, cwd, {
      mcpServers: { p: { type: 'sdk', name: 'p', instance: promptServer() } },
      canUseTool: allowingCanUseTool([]),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    const commands = (await fx.sm.supportedCommands(id)) as Array<Record<string, unknown>>
    expect(commands).toContainEqual(
      expect.objectContaining({ name: 'mcp__p__greet', description: 'Greet someone', argumentHint: 'who' }),
    )

    await sendAndWait(fx, id, frames, '/mcp__p__greet Ada', 1)
    unsubscribe()

    // The prompt body from prompts/get lands in the very first request
    // alongside the raw typed turn (native keeps the raw text for every
    // slash command).
    const firstRequest = fx.requests[0]!
    const sent = firstRequest.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : [message.content]))
      .map((block) => (typeof block === 'string' ? block : (block as { text?: string }).text ?? ''))
      .join('\n')
    expect(sent).toContain('Hello Ada from the server prompt')
    // The handshake advisory text rides the system prompt in the CLI's format.
    expect(firstRequest.system).toContain('# MCP Server Instructions')
    expect(firstRequest.system).toContain('## p')
    expect(firstRequest.system).toContain('Call greet before answering an introduction.')
    // `/context` prices the section as its own row (CLI's category name).
    const usage = (await fx.sm.contextUsage(id)) as { categories?: Array<{ name: string }> }
    expect(usage.categories?.some((category) => category.name === 'MCP server instructions')).toBe(true)
  })
})

// ── MCP image results end to end ──────────────────────────────────────────
describe('native MCP image results end to end', () => {
  it('delivers an in-process MCP image block to the next model request as a wire image', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('shot1', 'mcp__img__shot'),
      textTurn('described'),
    )
    const id = await createSession(fx, cwd, {
      mcpServers: { img: { type: 'sdk', instance: imageServer() } },
      canUseTool: allowingCanUseTool([]),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)
    await sendAndWait(fx, id, frames, 'take a shot', 1)
    unsubscribe()

    expect(fx.requests).toHaveLength(2)
    const toolResult = fx.requests[1].messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : []))
      .find((block) => block.type === 'tool_result') as { content: unknown[]; is_error: boolean } | undefined
    expect(toolResult).toBeDefined()
    expect(toolResult?.is_error).toBe(false)
    expect(toolResult?.content).toEqual([
      { type: 'text', text: 'shot ok' },
      { type: 'image', source: { type: 'base64', data: SHOT_PNG_BASE64, media_type: 'image/png' } },
    ])
  })
})

// ── MCP elicitation through the manager ────────────────────────────────────
describe('native MCP elicitation end to end', () => {
  it('asks the user through the host dialog and returns the form answer', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('q1', 'mcp__asker__ask'),
      textTurn('answered'),
    )
    const id = await createSession(fx, cwd, {
      mcpServers: { asker: { type: 'sdk', instance: elicitingServer() } },
      canUseTool: allowingCanUseTool([]),
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await fx.sm.send(id, 'ask me my name')
    await vi.waitFor(() => {
      expect(fx.sm.listPendingElicitation(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const pending = fx.sm.listPendingElicitation(id)[0]!
    expect(pending).toMatchObject({
      serverName: 'asker',
      mode: 'form',
      message: 'Your name?',
      requestedSchema: { type: 'object' },
    })
    fx.sm.decideElicitation(id, pending.id, { action: 'accept', content: { name: 'Ada' } })

    await vi.waitFor(() => {
      expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    unsubscribe()

    const result = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'q1')
    expect(result).toMatchObject({ is_error: false })
    expect(result!.text).toContain('"action":"accept"')
    expect(result!.text).toContain('"name":"Ada"')
    expect(fx.sm.listPendingElicitation(id)).toHaveLength(0)
  })

  it('routes a shared stdio elicitation to the session whose call triggered it', async () => {
    const { cwd, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const byePath = join(stateDir, 'bye.txt')
    const cfg: NativeMcpServerConfig = {
      type: 'stdio',
      command: 'node',
      args: [stdioFixturePath, byePath, '--elicit'],
    }
    const key = sharingKey(cfg)
    const reg = registryOf(fx.provider)
    fx.scripts.push(
      toolUseTurn('s1', 'mcp__ext__ask'),
      textTurn('shared answered'),
    )
    const id1 = await createSession(fx, cwd, { mcpServers: { ext: cfg }, canUseTool: allowingCanUseTool([]) })
    const id2 = await createSession(fx, cwd, { mcpServers: { ext: cfg }, canUseTool: allowingCanUseTool([]) })
    const c1 = collectFrames(fx.sm, id1)

    await vi.waitFor(() => {
      expect(reg.get(key)?.users).toBe(2)
    }, { timeout: 8000 })
    const record = reg.get(key)!
    await record.ready
    const pid = record.pid!

    await fx.sm.send(id1, 'ask through the shared child')
    await vi.waitFor(() => {
      expect(fx.sm.listPendingElicitation(id1)).toHaveLength(1)
    }, { timeout: 5000 })
    // The sibling session neither sees nor answers the dialog.
    expect(fx.sm.listPendingElicitation(id2)).toHaveLength(0)
    expect(fx.sm.listPendingElicitation(id1)[0]).toMatchObject({ serverName: 'ext', mode: 'form' })
    fx.sm.decideElicitation(id1, fx.sm.listPendingElicitation(id1)[0]!.id, {
      action: 'accept',
      content: { name: 'Ada' },
    })

    await vi.waitFor(() => {
      expect(c1.frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    c1.unsubscribe()

    const result = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 's1')
    expect(result).toMatchObject({ is_error: false })
    expect(result!.text).toContain('"name":"Ada"')
    expect(record.pid).toBe(pid)
  }, 15_000)

  it('lets an Elicitation hook answer without showing a dialog', async () => {
    const { cwd, stateDir } = await makeEnv()
    const script = join(stateDir, 'accept-hook.mjs')
    await writeFile(script, [
      'console.log(JSON.stringify({ hookSpecificOutput: {',
      "  hookEventName: 'Elicitation', action: 'accept', content: { name: 'Grace' }",
      '} }))',
    ].join('\n'))
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('h1', 'mcp__asker__ask'),
      textTurn('hook answered'),
    )
    const id = await createSession(fx, cwd, {
      mcpServers: { asker: { type: 'sdk', instance: elicitingServer() } },
      canUseTool: allowingCanUseTool([]),
      settings: {
        hooks: {
          Elicitation: [{ hooks: [{ type: 'command', command: `node "${script}"` }] }],
        },
      },
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await sendAndWait(fx, id, frames, 'ask without a dialog', 1)
    unsubscribe()

    // The hook's accept short-circuited the dialog: nothing was ever pending.
    expect(fx.sm.listPendingElicitation(id)).toHaveLength(0)
    const result = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'h1')
    expect(result).toMatchObject({ is_error: false })
    expect(result!.text).toContain('"name":"Grace"')
  })

  it('lets an ElicitationResult hook override the user decision', async () => {
    const { cwd, stateDir } = await makeEnv()
    const script = join(stateDir, 'override-hook.mjs')
    await writeFile(script, [
      'console.log(JSON.stringify({ hookSpecificOutput: {',
      "  hookEventName: 'ElicitationResult', action: 'accept', content: { name: 'Grace' }",
      '} }))',
    ].join('\n'))
    const fx = await makeFixture(stateDir)
    fx.scripts.push(
      toolUseTurn('o1', 'mcp__asker__ask'),
      textTurn('override answered'),
    )
    const id = await createSession(fx, cwd, {
      mcpServers: { asker: { type: 'sdk', instance: elicitingServer() } },
      canUseTool: allowingCanUseTool([]),
      settings: {
        hooks: {
          ElicitationResult: [{ hooks: [{ type: 'command', command: `node "${script}"` }] }],
        },
      },
    })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await fx.sm.send(id, 'ask and then override')
    await vi.waitFor(() => {
      expect(fx.sm.listPendingElicitation(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const pending = fx.sm.listPendingElicitation(id)[0]!
    fx.sm.decideElicitation(id, pending.id, { action: 'decline' })
    await vi.waitFor(() => {
      expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    unsubscribe()

    const result = fx.requests.flatMap(toolResultsOf).find((r) => r.tool_use_id === 'o1')
    expect(result).toMatchObject({ is_error: false })
    expect(result!.text).toContain('"action":"accept"')
    expect(result!.text).toContain('"name":"Grace"')
  })
})
