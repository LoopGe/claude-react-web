import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest'

// Worktree-chain tests spawn real git per op (add/remove/prune/recreate) —
// well past the 5s default on Windows. Budget follows the heavy-suite
// precedent (30s).
vi.setConfig({ testTimeout: 30_000 })
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import * as nodeFs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { rmRf } from './__test-utils__/index.js'
import { SUBSCRIBER_QUEUE_CAP } from './async-subscription.js'
import { encodeCwd, subagentTranscriptPath } from './subagent-watcher.js'
import { hasNativeSessionLog } from './providers/native/session-log/log.js'
import type { TaskOutputStore } from './task-output-store.js'
import type { ProcessExitInfo } from './process-monitor.js'
import type { AgentProvider, ProviderCapabilities, ProviderSessionHandle } from './providers/types.js'
import { ProviderRegistry } from './providers/registry.js'
import type { StructuredRunRequest, StructuredRunResult } from '../shared/structured.js'

// Wrap node:fs/promises so `stat` is a controllable mock that defaults to the
// real implementation (preexisting stat users keep working) but individual
// tests can override it — SessionManager.readFile stats the file to floor an
// mtime before seeding the CLI read-state cache. vi.mock guarantees the
// manager's `import { stat }` reads this same mocked `stat`.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof nodeFs
  return { ...actual, stat: vi.fn(actual.stat) }
})

// --- SDK mock ---------------------------------------------------------------
//
// The real `query({ prompt, options })` spawns the `claude` CLI. For tests
// we replace it with a controllable async generator. Each mocked call is
// captured so tests can inspect what options the SessionManager passed in
// (e.g. the `resume` field) and drive messages into the generator.

interface MockQueryHandle {
  options: Record<string, unknown>
  consumed: unknown[]
  emit: (msg: unknown) => void
  finish: () => void
  throwError: (err: unknown) => void
  interrupt: ReturnType<typeof vi.fn>
  backgroundTasks: ReturnType<typeof vi.fn>
  stopTask: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  setMaxThinkingTokens: ReturnType<typeof vi.fn>
  setModel: ReturnType<typeof vi.fn>
  setPermissionMode: ReturnType<typeof vi.fn>
  applyFlagSettings: ReturnType<typeof vi.fn>
  supportedModels: ReturnType<typeof vi.fn>
  supportedCommands: ReturnType<typeof vi.fn>
  supportedAgents: ReturnType<typeof vi.fn>
  mcpServerStatus: ReturnType<typeof vi.fn>
  readMcpResource: ReturnType<typeof vi.fn>
  toggleMcpServer: ReturnType<typeof vi.fn>
  reconnectMcpServer: ReturnType<typeof vi.fn>
  setMcpServers: ReturnType<typeof vi.fn>
  setMcpPermissionModeOverride: ReturnType<typeof vi.fn>
  getContextUsage: ReturnType<typeof vi.fn>
  accountInfo: ReturnType<typeof vi.fn>
  generateSessionTitle: ReturnType<typeof vi.fn>
  readFile: ReturnType<typeof vi.fn>
  seedReadState: ReturnType<typeof vi.fn>
}

const mockHandles: MockQueryHandle[] = []

// Default mock: pretend every session's transcript file is present on
// disk. fork()/resume() probe this via `getSessionInfo({ dir })` to
// reject missing-jsonl sources before spawning a doomed Query — tests
// that exercise that failure path override with mockResolvedValueOnce.
//
// Wrapped in `vi.hoisted` because vi.mock factories run BEFORE module-
// scope const declarations (Vitest hoists them). Without hoisting the
// closure inside the factory hits a TDZ on the bare `const` and any
// call into getSessionInfo via the SDK shim falls through to the
// vi.fn default (returns undefined), which makes hasSdkTranscript()
// always report "transcript missing" and breaks every fork/resume
// happy-path test.
const { mockGetSessionInfo, mockListSessions, mockListSubagents, mockRenameSession } = vi.hoisted(() => {
  return {
    mockGetSessionInfo: vi.fn<(id: string, opts?: { dir?: string }) => Promise<unknown>>(
      async (id) => ({ sessionId: id }),
    ),
    mockListSessions: vi.fn<(opts?: { dir?: string }) => Promise<unknown[]>>(
      async () => [],
    ),
    mockListSubagents: vi.fn<(id: string, opts?: { dir?: string }) => Promise<string[]>>(
      async () => [],
    ),
    mockRenameSession: vi.fn<(id: string, title: string, opts?: { dir?: string }) => Promise<unknown>>(async () => {}),
  }
})

// First-party in-process servers are injected into every session's
// mcpServers map at spawn / live setMcpServers. Mock the registry so no real
// in-process McpServer is constructed; mockInjectAll mirrors the real logic
// (inject the `git-tools` server when the resolver enables it and a cwd is
// present), letting tests assert on the injected entry.
const { mockInjectAll } = vi.hoisted(() => ({ mockInjectAll: vi.fn() }))
mockInjectAll.mockImplementation((cwd: string | null, enabled: (name: string) => boolean) => {
  if (enabled('git-tools') && cwd) return { 'git-tools': { type: 'sdk', name: 'git-tools' } }
  return undefined
})
vi.mock('./sdk-tools/registry.js', () => ({
  firstPartyRegistry: {
    injectAll: mockInjectAll,
    readOnlyToolFqns: () => new Set(['mcp__git-tools__git_status', 'mcp__git-tools__git_branches']),
    mutatingToolFqns: () => new Set(['mcp__git-tools__git_stage']),
    list: () => [{ name: 'git-tools', description: '', defaultEnabled: true, requiresCwd: true, buildTools: () => [] }],
    // toolServerStatus embeds this listing verbatim — the real registry's
    // listToolDefs content is pinned in sdk-tools/registry.test.ts.
    listToolDefs: () => [{ name: 'git-tools', description: '', tools: [{ name: 'stub_tool', description: 'stub', readOnly: true }] }],
  },
}))
vi.mock('./sdk-tools/app-tools.js', () => ({
  APP_TOOLS_SERVER_NAME: 'git-tools',
  buildAppToolsServer: vi.fn((cwd: string) => ({ type: 'sdk', name: 'git-tools', instance: { cwd } })),
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  return {
    getSessionInfo: (id: string, opts?: { dir?: string }) => mockGetSessionInfo(id, opts),
    listSessions: (opts?: { dir?: string }) => mockListSessions(opts),
    listSubagents: (id: string, opts?: { dir?: string }) => mockListSubagents(id, opts),
    renameSession: (id: string, title: string, opts?: { dir?: string }) => mockRenameSession(id, title, opts),
    query({ prompt, options }: { prompt: unknown; options: Record<string, unknown> }) {
      const queue: unknown[] = []
      let waiter: ((v: IteratorResult<unknown>) => void) | null = null
      let done = false
      let errored: unknown = null

      // Match the real SDK's prompt consumption pacing:
      //   - On spawn, the SDK calls iter.next() once to get the FIRST
      //     user message that started the turn.
      //   - It does NOT call iter.next() again until AFTER emitting
      //     `result` for the current turn — at which point it pulls the
      //     next queued user message (or blocks waiting for one).
      //
      // This pacing matters for tests of working-state behavior: between
      // start-of-turn and result, queued user messages SIT in the input
      // Pushable's queue (queueDepth > 0). A naive "drain everything in
      // a loop" mock keeps a waiter permanently armed, so push() never
      // queues anything, and queueDepth-based logic in production is
      // invisible to tests.
      const promptIter = (prompt as AsyncIterable<unknown>)?.[Symbol.asyncIterator]?.()
      let drainInFlight = false
      const drainOne = () => {
        if (!promptIter || done || drainInFlight) return
        drainInFlight = true
        promptIter.next().then((r) => {
          if (!r.done) {
            handle.consumed.push(r.value)
            // Mirror the real SDK: onUserMessageConsumed fires when a
            // queued user message is dequeued for the next turn.
            const consumedCb = (options as { onUserMessageConsumed?: (m: unknown) => void })
              .onUserMessageConsumed
            if (typeof consumedCb === 'function') {
              try { consumedCb(r.value) } catch { /* never break iteration */ }
            }
          }
        }).finally(() => { drainInFlight = false })
      }
      // Initial drain: SDK consumes the first user message to start its
      // first turn.
      drainOne()

      const pushResolved = (r: IteratorResult<unknown>) => {
        if (waiter) {
          const w = waiter
          waiter = null
          w(r)
        }
      }

      const handle: MockQueryHandle = {
        options,
        consumed: [],
        emit: (msg) => {
          if (done) return
          if (waiter) pushResolved({ value: msg, done: false })
          else queue.push(msg)
          // After result, the real SDK pulls the next queued user
          // message to start its next turn. Mirror that here so tests
          // exercising back-to-back turns see the input queue drain
          // between turns.
          if ((msg as { type?: string })?.type === 'result') drainOne()
        },
        finish: () => {
          done = true
          pushResolved({ value: undefined, done: true })
        },
        throwError: (err) => {
          errored = err
          done = true
          pushResolved({ value: undefined, done: true })
        },
        interrupt: vi.fn(async () => {}),
        backgroundTasks: vi.fn(async () => false),
        stopTask: vi.fn(async () => {}),
        // Query.close() terminates the stream — mark the generator done so any
        // parked/pending next() resolves instead of hanging the pump.
        close: vi.fn(() => {
          done = true
          pushResolved({ value: undefined, done: true })
        }),
        setMaxThinkingTokens: vi.fn(async () => {}),
        setModel: vi.fn(async () => {}),
        setPermissionMode: vi.fn(async () => {}),
        applyFlagSettings: vi.fn(async () => {}),
        supportedModels: vi.fn(async () => []),
        supportedCommands: vi.fn(async () => []),
        supportedAgents: vi.fn(async () => []),
        mcpServerStatus: vi.fn(async () => ({})),
        readMcpResource: vi.fn(async (_serverName: string, uri: string) => ({
          contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<html>app</html>' }],
        })),
        toggleMcpServer: vi.fn(async () => {}),
        reconnectMcpServer: vi.fn(async () => {}),
        setMcpServers: vi.fn(async (servers: Record<string, unknown>) => ({
          added: Object.keys(servers),
          removed: [],
          errors: {},
        })),
        setMcpPermissionModeOverride: vi.fn(async () => ({})),
        getContextUsage: vi.fn(async () => ({})),
        accountInfo: vi.fn(async () => ({})),
        generateSessionTitle: vi.fn(async (_desc: string, _opts?: { persist?: boolean }) => 'Mock auto title'),
        readFile: vi.fn(async () => ({ available: false })),
        seedReadState: vi.fn(async () => {}),
      }
      mockHandles.push(handle)

      const q = {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<unknown>> {
              if (errored) {
                const e = errored
                errored = null
                return Promise.reject(e)
              }
              if (queue.length) {
                return Promise.resolve({ value: queue.shift(), done: false })
              }
              if (done) return Promise.resolve({ value: undefined, done: true })
              return new Promise((r) => {
                waiter = r
              })
            },
            return(): Promise<IteratorResult<unknown>> {
              done = true
              return Promise.resolve({ value: undefined, done: true })
            },
          }
        },
        interrupt: handle.interrupt,
        backgroundTasks: handle.backgroundTasks,
        stopTask: handle.stopTask,
        close: handle.close,
        setMaxThinkingTokens: handle.setMaxThinkingTokens,
        setModel: handle.setModel,
        setPermissionMode: handle.setPermissionMode,
        applyFlagSettings: handle.applyFlagSettings,
        supportedModels: handle.supportedModels,
        supportedCommands: handle.supportedCommands,
        supportedAgents: handle.supportedAgents,
        mcpServerStatus: handle.mcpServerStatus,
        readMcpResource: handle.readMcpResource,
        toggleMcpServer: handle.toggleMcpServer,
        reconnectMcpServer: handle.reconnectMcpServer,
        setMcpServers: handle.setMcpServers,
        setMcpPermissionModeOverride: handle.setMcpPermissionModeOverride,
        getContextUsage: handle.getContextUsage,
        accountInfo: handle.accountInfo,
        generateSessionTitle: handle.generateSessionTitle,
        readFile: handle.readFile,
        seedReadState: handle.seedReadState,
      }
      return q
    },
  }
})

// Mock server/exec.js so exec-abort tests can drive the abort path without
// spawning a real subprocess (the real execCommand goes through cmd.exe on
// Windows, where SIGKILL on the shell wrapper orphans the child — a real
// exec.ts limitation, not something the abort-wiring tests should depend on).
// escapeXml is passed through as the real implementation; execCommand is
// controllable: it resolves {interrupted:true} when the supplied signal
// aborts, otherwise hangs like a long-running command until aborted.
vi.mock('./exec.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./exec.js')>()
  return {
    ...orig,
    escapeXml: orig.escapeXml,
    execCommand: vi.fn(
      (_cwd: string, _command: string, opts: { signal?: AbortSignal } = {}) =>
        new Promise((resolve) => {
          const done = { stdout: '', stderr: '', exitCode: 0, interrupted: false, truncated: false }
          if (opts.signal) {
            if (opts.signal.aborted) { resolve({ ...done, interrupted: true }); return }
            opts.signal.addEventListener(
              'abort',
              () => resolve({ ...done, interrupted: true }),
              { once: true },
            )
          }
          // No abort → never resolves (mirrors a long-running command). Tests
          // that want a normal completion call mockResolvedValueOnce instead.
        }),
    ),
  }
})

// Mock compact-summary so compact() tests never hit the real Anthropic API.
// summarizeForCompact is the single LLM dependency of SessionManager.compact;
// tests override its resolved value per-case.
vi.mock('./compact-summary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./compact-summary.js')>()),
  summarizeForCompact: vi.fn(async () => 'MOCK SUMMARY'),
}))

// Native attachment hydration is exercised against real stores in its own
// suite. These manager tests control its result to isolate lifecycle behavior.
vi.mock('./compact-attachments.js', () => ({
  buildCompactAttachmentContent: vi.fn(async () => ({
    content: [], hasAttachments: false, hasNativeMedia: false,
  })),
}))

// session-worktree wrapped so tests can force ensureWorktreeForResume to
// throw once (worktree-resume transient-failure split). Everything defaults
// to the real implementation; only tests that opt in mock it.
vi.mock('./session-worktree.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./session-worktree.js')>()
  return {
    ...orig,
    ensureWorktreeForResume: vi.fn(orig.ensureWorktreeForResume),
  }
})

// Helper: yield to the event loop so the SessionManager's pump() can
// process whatever the mock just emitted. The pump iterates asynchronously,
// so a `setImmediate`-tick is enough to drain one message.
const tick = () => new Promise((r) => setImmediate(r))
// Wall-clock wait for conditions that depend on real time — fs I/O (sidecar
// writes, the subagent watcher's async transcript tail) or long pump chains,
// which a fixed number of setImmediate ticks does not reliably span (ticks
// spend almost no wall time while the awaited work does; under CI load the
// gap widens). Polls every 5ms until the deadline, then reports the final
// state; callers assert the boolean (or ignore it when the condition is
// advisory). File-scope on purpose: the per-describe copies this replaces
// drifted (sync vs async cond, differing tick budgets) and had to be edited
// in lockstep.
const waitFor = async (cond: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 5))
  }
}

// Import AFTER vi.mock so the SessionManager picks up the mocked SDK.
import { SessionManager, resolveConfiguredModel, backfillSubagentCompletions, mergeResultFrames, projectSeedImageRefs, sidecarImageContentByUuid } from './session-manager.js'
import { FILE_REFERENCE_GUIDANCE } from './file-reference-guidance.js'
import { ensureWorktreeForResume } from './session-worktree.js'
import type { Session } from './session-types.js'
import { ClaudeSessionHandle } from './providers/claude/claude-session.js'
import { SessionStore } from './persistence.js'
import { resolveMemoryRoots } from './providers/native-host-auto-memory.js'
import { AgentDefinitionStore } from './agent-definition-store.js'
import { __setConfigForTest, config as defaultConfig } from './config.js'
import { McpConfigStore } from './mcp-config.js'
import { MpStore } from './mp-store.js'
import { execCommand as mockExecCommand } from './exec.js'
import { summarizeForCompact } from './compact-summary.js'
import { buildCompactAttachmentContent } from './compact-attachments.js'
import { buildSessionRouter } from './routes/sessions.js'
import { HttpError } from './errors.js'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { ONE_M_CONTEXT_BETA } from '../shared/context-steps.js'
import { COMPACT_SUMMARY_TIMEOUT_MS } from '../shared/compact-deadline.js'
import { cleanupGitFixtures, makeRepo } from './test-git-fixtures.js'
import { branchExists } from './git.js'
import { SnapshotStore } from './snapshot/snapshot-store.js'
import { TranscriptSidecar, makeCommitV2, readPendingRebuilds } from './transcript-sidecar.js'
import { TranscriptWriter } from './transcript-writer.js'
import { buildOrderedProjection, type PendingOperation, type ProjectionEntry } from './transcript-reconcile.js'
import { occurrenceIdOf } from './transcript-projection.js'
import { ScheduledSendManager } from './scheduled-send-manager.js'
import { REBUILD_REQUIRED } from '../shared/ws-protocol.js'
import { SessionSubscriptionRegistry } from './session-plugin-subscription.js'
import { AppPluginStore } from './app-plugins/app-plugin-store.js'
import { AppPluginManager } from './app-plugins/app-plugin-manager.js'
import { ResetJournal } from './reset-journal.js'
import { isTerminalTaskStatus, type TaskRecordUi } from '../shared/tasks.js'
import { NativeProvider } from './providers/native/native-provider.js'
import { NativeSessionLog, loadNativeSessionLogSync } from './providers/native/session-log/log.js'
import { projectNeutralEventToLegacy } from './providers/native/session-log/format.js'
import type { NativeSessionEvent } from './providers/native/vocabulary/session-event.js'
import { nativeCoreOf } from './providers/native-host-frame-adapter.js'
import { neutralEventsOf } from './providers/native/session-log/neutral-read.js'
import { pushBounded, stampReceivedAt } from './history-utils.js'
import { brandString } from './providers/native/vocabulary/brand.js'
import { createAssistantMessage, createToolResultMessage } from './providers/native/vocabulary/message.js'

// T6 read-side shrink: a v3 log exposes no live legacy read view. Reconstruct
// the legacy shape from the canonical neutral baseline via the pinned compat
// projection (a v1/v2 log keeps its canonical list). Preserves the input's
// events element type so legacy-shape assertions keep their narrowing.
function legacyViewOf<L extends { header: { id: string }; events: readonly unknown[]; neutralEvents?: readonly NativeSessionEvent[] | null }>(log: L): L['events'] {
  if (log.neutralEvents) {
    return log.neutralEvents.map((event) => projectNeutralEventToLegacy(event, log.header.id)) as unknown as L['events']
  }
  return log.events as unknown as L['events']
}
import type { CanonicalEvent } from './providers/native/canonical.js'
import { AttachmentObjectStore } from './attachment-object-store.js'
import { attachmentRoot, imageObjectPathOf } from './attachment-paths.js'
import { inspectImageBytes } from '../shared/image-inspect.js'
import { imageRefId, type ImageAttachmentRef } from '../shared/image-attachment.js'
import { imageHandleText, parseImageHandle } from '../shared/image-handle.js'
import { fileHandleText } from '../shared/upload-handle.js'
import { UPLOAD_SUBDIR } from './upload-store.js'

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'claude-rw-sm-'))
}

// Resume validates that cwd exists. Use the host's real temp dir instead of
// POSIX /tmp, which is not guaranteed to exist on a Windows runner.
const TEST_CWD = tmpdir()

/** A minimal seed pair: an Agent tool_use plus its async launch ack — the
 *  durable transcript shape the seed-time completion backfill scans for
 *  (shared by the SessionManager and discard describe blocks). */
function ackSeed(toolUseId: string, agentId: string): unknown[] {
  return [
    {
      type: 'assistant',
      uuid: `a-${toolUseId}`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { description: 'work' } }] },
    },
    {
      type: 'user',
      uuid: `u-${toolUseId}`,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: `Async agent launched successfully.\nagentId: ${agentId}\n`,
        }],
      },
    },
  ]
}

/** Write a subagent sidecar transcript with one terminal assistant frame. */
function writeSidecar(cwd: string, sessionId: string, agentId: string, stopReason: string, text: string): void {
  const p = subagentTranscriptPath(cwd, sessionId, agentId)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(
    p,
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stopReason } }) + '\n',
  )
}

/** Create real CLI transcript artifacts for permanent-delete tests. */
function writeTranscriptArtifacts(configDir: string, sessionId: string): { mainPath: string; sessionDir: string } {
  const projectDir = join(configDir, 'projects', 'D--test')
  const sessionDir = join(projectDir, sessionId)
  mkdirSync(join(sessionDir, 'subagents'), { recursive: true })
  const mainPath = join(projectDir, `${sessionId}.jsonl`)
  writeFileSync(mainPath, '{}\n')
  writeFileSync(join(sessionDir, 'subagents', 'agent-one.jsonl'), '{}\n')
  return { mainPath, sessionDir }
}

function nativeTextTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 1, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 1 } },
  ]
}

function nativeWriteTurn(toolUseId: string, filePath: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 1, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id: toolUseId, name: 'Write' } },
    {
      kind: 'block_delta',
      index: 0,
      delta: { type: 'tool_input', json: JSON.stringify({ file_path: filePath, content: 'x' }) },
    },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 1 } },
  ]
}

async function seedPreSelectionNativeLog(
  stateDir: string,
  id: string,
  cwd: string,
  opts: { explicitClear?: boolean } = {},
): Promise<void> {
  const log = NativeSessionLog.open({ stateDir, id, cwd, resume: false })
  log.append({ type: 'session/context', text: 'legacy context' })
  if (opts.explicitClear) {
    log.append({
      type: 'session/agent',
      name: null,
      base: { model: 'base-model', permissionMode: 'default' },
      timestamp: '2026-11-11T00:00:00.000Z',
    })
  }
  log.append({
    type: 'assistant',
    uuid: 'legacy-assistant',
    session_id: id,
    parent_tool_use_id: null,
    timestamp: '2026-11-11T00:00:01.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: 'legacy reply' }] },
  })
  log.append({ type: 'turn/end', reason: 'completed' })
  await log.flush()
  await log.close()
}

function legacyAgentStore(): AgentDefinitionStore {
  const definition = {
    name: 'reviewer',
    description: 'Legacy reviewer',
    prompt: 'LEGACY-PERSONA-MUST-NOT-APPLY',
    model: 'legacy-persona-model',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }
  return {
    get: (name: string) => name === 'reviewer' ? definition : undefined,
  } as unknown as AgentDefinitionStore
}

function captureNativeRequests(sm: SessionManager): Array<{ model: string; system: string }> {
  const requests: Array<{ model: string; system: string }> = []
  const provider = (sm as unknown as { providers: { get(name: string): NativeProvider } }).providers.get('native')
  provider._testStream = async function* (req: { model: string; system: string }) {
    requests.push({ model: req.model, system: req.system })
    for (const event of nativeTextTurn('done')) yield event
  }
  return requests
}

type TestSubagentReader = {
  listSubagents(ref: { id: string; cwd: string }): Promise<string[]>
  readTranscript(ref: { id: string; cwd: string }, agentId: string): Promise<unknown[]>
}

function subagentProviderForTest(sm: SessionManager, name: string): AgentProvider & { subagentTranscripts?: TestSubagentReader } {
  return (sm as unknown as { providers: { get(name: string): AgentProvider } }).providers.get(name)
}

// Minimal stdio JSON-RPC child runtime for the Task 4 production-path plugin
// blocker test (mirrors app-plugins/plugin-runtime.test.ts's fixture loop). The
// plugin's executeCommand handler hangs forever, so the invocation stays accepted
// (in-flight) until the host cancels it — exactly the work quiesceEligible must
// not rebuild over.
const PLUGIN_CHILD_RUNTIME = `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n') }
const handlers = { activate: async () => ({ ok: true }), deactivate: async () => ({ ok: true }) }
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg || typeof msg !== 'object' || !('method' in msg)) return
  Promise.resolve(handlers[msg.method]?.(msg.params)).then(
    (result) => { if (msg.id != null) send({ jsonrpc: '2.0', id: msg.id, result: result ?? null }) },
    (err) => { if (msg.id != null) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } }) },
  )
})
`
function buildHangPlugin(root: string, id: string): string {
  const dir = join(root, id.replace(/\./g, '_'))
  mkdirSync(join(dir, 'dist'), { recursive: true })
  const manifest = {
    manifestVersion: 1, id, name: id, version: '1.0.0',
    engines: { claudeReactWeb: '^0.6.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    permissions: ['storage'],
    contributes: { commands: [{ id: `${id}.run`, title: 'Run' }], contextMenus: [], actions: [], configuration: { properties: [] } },
  }
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'dist', 'service.mjs'), `${PLUGIN_CHILD_RUNTIME}\nhandlers.executeCommand = async () => { await new Promise(() => {}) }\n`)
  return dir
}

describe('SessionManager', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    // Reset the SDK mocks: clear call history AND restore the default
    // "transcript exists" implementation, so a `mockResolvedValueOnce`
    // override leaking past its test can't cascade into others.
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    mockListSessions.mockReset()
    mockListSessions.mockImplementation(async () => [])
    vi.mocked(mockExecCommand).mockClear()
    vi.mocked(summarizeForCompact).mockReset()
    vi.mocked(summarizeForCompact).mockResolvedValue('MOCK SUMMARY')
    vi.mocked(buildCompactAttachmentContent).mockReset()
    vi.mocked(buildCompactAttachmentContent).mockResolvedValue({
      content: [], hasAttachments: false, hasNativeMedia: false,
    })
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    // Short model-switch retry delay (same idea as deleteLockMaxWaitMs in the
    // op-lock suite): the retry path is exercised here, and the production
    // 1.5s wait would slow the suite without adding signal.
    sm = new SessionManager({ store, modelSwitchRetryDelayMs: 5 })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('create() spawns a Query and returns info with working=false', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    expect(info.running).toBe(true)
    expect(info.working).toBe(false)
    expect(info.cwd).toBe(TEST_CWD)
    expect(mockHandles).toHaveLength(1)
    expect(mockHandles[0].options.resume).toBeUndefined()
    // Pin the SDK session_id to our id so the on-disk transcript filename
    // matches `id` (the bug this guards against: SDK auto-generated its own
    // UUID, so our id matched no jsonl and fork/resume probes failed).
    expect(mockHandles[0].options.sessionId).toBe(info.id)
  })

  describe('auth-aware effective default provider', () => {
    // The manager's effective default is private; read it through the same
    // cast precedent as subagentProviderForTest. Every create / resume /
    // runStructured fallback reads this one member.
    function smDefaultProvider(manager: SessionManager): string {
      return (manager as unknown as { defaultProvider: string }).defaultProvider
    }

    // Only the structured-output flag matters on these paths (runStructured
    // checks the method's presence, not caps); everything else stays off.
    const EFFECTIVE_DEFAULT_CAPS: ProviderCapabilities = {
      supportsFineGrainedPermissions: false,
      supportsMcp: false,
      supportsModelSwitch: false,
      supportsInterrupt: false,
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
      supportsAccountInfo: false,
      supportsSessionTitle: false,
      supportsTaskControl: false,
      supportsStructuredOutput: true,
      supportsReadFile: false,
      supportsSubagentTranscripts: false,
      supportsTaskOutputStream: false,
      supportsSteering: false,
      supportsSandbox: false,
      supportsHooks: false,
      supportsMemory: false,
      tasksSurviveRestart: false,
      interleavedSubagentHistory: false,
      hostDrivenAutoCompact: false,
      persistentAttachmentRefs: false,
      cliSidePlanSteering: false,
      ownsCliTranscriptJsonl: false,
      hostAutoMemoryStore: false,
    }

    function structuredProvider(name: string) {
      const runStructured = vi.fn(async (): Promise<StructuredRunResult> => ({ ok: true, structuredOutput: { via: name } }))
      const provider: AgentProvider = {
        name,
        capabilities: EFFECTIVE_DEFAULT_CAPS,
        createSession(): ProviderSessionHandle {
          throw new Error('createSession is not part of the effective-default contract')
        },
        runStructured,
      }
      return { provider, runStructured }
    }

    it('effective default is native when a token is configured, claude when not', () => {
      const before = defaultConfig.authToken
      try {
        __setConfigForTest({ authToken: 'tok' })
        expect(smDefaultProvider(sm)).toBe('native')
        __setConfigForTest({ authToken: '' })
        expect(smDefaultProvider(sm)).toBe('claude')
        // Boot state (config.json never loaded): undefined is also "no token".
        __setConfigForTest({ authToken: undefined })
        expect(smDefaultProvider(sm)).toBe('claude')
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    it('effective default is dynamic (reflects config change without restart)', async () => {
      const before = defaultConfig.authToken
      __setConfigForTest({ authToken: '' })
      const live = new SessionManager({ store, modelSwitchRetryDelayMs: 5 })
      try {
        expect(smDefaultProvider(live)).toBe('claude')
        __setConfigForTest({ authToken: 'tok' })
        expect(smDefaultProvider(live)).toBe('native')
        __setConfigForTest({ authToken: '' })
        expect(smDefaultProvider(live)).toBe('claude')
      } finally {
        await live.shutdown()
        __setConfigForTest({ authToken: before })
      }
    })

    it('zero migration: an existing claude session stays claude after the token flips the default to native', async () => {
      const before = defaultConfig.authToken
      __setConfigForTest({ authToken: '' })
      try {
        // No token: a provider-less create resolves (and stamps) claude.
        const claude = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
        expect(sm.list().find((s) => s.id === claude.id)?.provider).toBe('claude')
        expect(store.get(claude.id)?.provider).toBe('claude')

        // The SAME live manager's effective default flips to native...
        __setConfigForTest({ authToken: 'tok' })
        expect(smDefaultProvider(sm)).toBe('native')

        // ...but the existing session never reaches the getter: its stamped
        // meta.provider keeps it claude, live and dormant (zero migration).
        expect(sm.list().find((s) => s.id === claude.id)?.provider).toBe('claude')
        expect(store.get(claude.id)?.provider).toBe('claude')
        await sm.unload(claude.id)
        expect(sm.list().find((s) => s.id === claude.id)?.provider).toBe('claude')
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    it('explicit opts.defaultProvider override wins over the auth-aware default', async () => {
      const before = defaultConfig.authToken
      try {
        __setConfigForTest({ authToken: 'tok' })
        const pinnedClaude = new SessionManager({ store, defaultProvider: 'claude', modelSwitchRetryDelayMs: 5 })
        try {
          expect(smDefaultProvider(pinnedClaude)).toBe('claude')
        } finally {
          await pinnedClaude.shutdown()
        }
        __setConfigForTest({ authToken: '' })
        const pinnedNative = new SessionManager({ store, defaultProvider: 'native', modelSwitchRetryDelayMs: 5 })
        try {
          expect(smDefaultProvider(pinnedNative)).toBe('native')
        } finally {
          await pinnedNative.shutdown()
        }
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    it('runStructured follows the effective default', async () => {
      const before = defaultConfig.authToken
      const claude = structuredProvider('claude')
      const native = structuredProvider('native')
      const registry = new ProviderRegistry()
      registry.register(claude.provider)
      registry.register(native.provider)
      const runner = new SessionManager({ store, providers: registry, modelSwitchRetryDelayMs: 5 })
      const req: StructuredRunRequest = { prompt: 'p', schema: { type: 'object' } }
      try {
        __setConfigForTest({ authToken: 'tok' })
        await runner.runStructured(req)
        expect(native.runStructured).toHaveBeenCalledTimes(1)
        expect(claude.runStructured).not.toHaveBeenCalled()
        // Removing the token flips the same live manager back to claude.
        __setConfigForTest({ authToken: '' })
        await runner.runStructured(req)
        expect(claude.runStructured).toHaveBeenCalledTimes(1)
        expect(native.runStructured).toHaveBeenCalledTimes(1)
      } finally {
        await runner.shutdown()
        __setConfigForTest({ authToken: before })
      }
    })

    it('resume-picker adoption rank follows the effective default', async () => {
      const before = defaultConfig.authToken
      // Both providers claim the same disk id; claude is registered FIRST so
      // only the default-first rank can make native win under a token.
      const claimant = (name: string): AgentProvider => ({
        name,
        capabilities: EFFECTIVE_DEFAULT_CAPS,
        createSession(): ProviderSessionHandle {
          throw new Error('createSession is not part of the effective-default contract')
        },
        getSessionInfo: async (id) => ({ sessionId: id, cwd: TEST_CWD, lastModified: 1234, createdAt: 1000, known: false, running: false, terminated: false }),
      })
      const registry = new ProviderRegistry()
      registry.register(claimant('claude'))
      registry.register(claimant('native'))
      const adopter = new SessionManager({ store, providers: registry, modelSwitchRetryDelayMs: 5 })
      const adopt = (id: string) =>
        (adopter as unknown as { adoptDiskSession(id: string): Promise<{ provider?: string } | undefined> }).adoptDiskSession(id)
      try {
        __setConfigForTest({ authToken: 'tok' })
        expect((await adopt('disk-1'))?.provider).toBe('native')
        __setConfigForTest({ authToken: '' })
        expect((await adopt('disk-2'))?.provider).toBe('claude')
      } finally {
        await adopter.shutdown()
        __setConfigForTest({ authToken: before })
      }
    })
  })

  describe('adopt-on-resume (Phase 3b)', () => {
    const prevEnv = process.env.CLAUDE_CONFIG_DIR
    let configDir: string
    beforeEach(() => {
      configDir = mkdtempSync(join(tmpdir(), 'sm-adopt-claude-'))
      process.env.CLAUDE_CONFIG_DIR = configDir
    })
    afterEach(() => {
      if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevEnv
      rmRf(configDir)
    })

    function plant(id: string, lines: unknown[]): void {
      const p = join(configDir, 'projects', 'proj')
      mkdirSync(p, { recursive: true })
      writeFileSync(join(p, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    }
    const userLine = (uuid: string, text: string) => ({
      type: 'user', uuid, timestamp: new Date().toISOString(),
      message: { role: 'user', content: text }, parent_tool_use_id: null,
    })
    function claudeMeta(id: string) {
      return {
        id, provider: 'claude', cwd: TEST_CWD, createdAt: 1, lastActivityAt: 1,
        lastTurnAt: 1, messageCount: 1, terminated: false, mcpServerNames: [],
      }
    }
    const adopt = (m: unknown) =>
      (sm as unknown as { adoptToNativeIfPossible(m: unknown): Promise<{ provider?: string }> }).adoptToNativeIfPossible(m)

    it('with a token, a dormant claude session converts and flips to native', async () => {
      const before = defaultConfig.authToken
      const id = randomUUID()
      plant(id, [userLine('u1', 'hello')])
      store.upsert(claudeMeta(id) as never)
      try {
        __setConfigForTest({ authToken: 'tok' })
        const flipped = await adopt(store.get(id))
        expect(flipped.provider).toBe('native')
        expect(store.get(id)?.provider).toBe('native')
        expect(await hasNativeSessionLog(store.getDir(), id)).toBe(true)
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    it('tokenless keeps claude and writes no successor', async () => {
      const before = defaultConfig.authToken
      const id = randomUUID()
      plant(id, [userLine('u1', 'hello')])
      store.upsert(claudeMeta(id) as never)
      try {
        __setConfigForTest({ authToken: '' })
        const kept = await adopt(store.get(id))
        expect(kept.provider).toBe('claude')
        expect(store.get(id)?.provider).toBe('claude')
        expect(await hasNativeSessionLog(store.getDir(), id)).toBe(false)
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    it('a refused conversion keeps claude (lossless-by-refusal)', async () => {
      const before = defaultConfig.authToken
      const id = randomUUID()
      plant(id, [userLine('u1', 'hello'), { type: 'mystery-line' }])
      store.upsert(claudeMeta(id) as never)
      try {
        __setConfigForTest({ authToken: 'tok' })
        const kept = await adopt(store.get(id))
        expect(kept.provider).toBe('claude')
        expect(await hasNativeSessionLog(store.getDir(), id)).toBe(false)
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    it('a native meta passes through untouched', async () => {
      const id = randomUUID()
      const meta = { ...claudeMeta(id), provider: 'native' }
      const same = await adopt(meta)
      expect(same.provider).toBe('native')
    })

    it('the delegation passes the override-aware default: a claude-pinned manager never adopts even with a token', async () => {
      const before = defaultConfig.authToken
      const id = randomUUID()
      plant(id, [userLine('u1', 'hello')])
      store.upsert(claudeMeta(id) as never)
      // With authToken set, effectiveDefaultProvider() would say native — only
      // `this.defaultProvider` (the explicit override) keeps this manager from
      // migrating its claude-pinned deployment's sessions. Regression guard
      // for the delegation in adoptToNativeIfPossible.
      const pinned = new SessionManager({ store, defaultProvider: 'claude', modelSwitchRetryDelayMs: 5 })
      try {
        __setConfigForTest({ authToken: 'tok' })
        const kept = await (pinned as unknown as {
          adoptToNativeIfPossible(m: unknown): Promise<{ provider?: string }>
        }).adoptToNativeIfPossible(store.get(id))
        expect(kept.provider).toBe('claude')
        expect(store.get(id)?.provider).toBe('claude')
        expect(await hasNativeSessionLog(store.getDir(), id)).toBe(false)
      } finally {
        __setConfigForTest({ authToken: before })
        await pinned.shutdown()
      }
    })
  })

  describe('setup-required (Phase 3c)', () => {
    function metaWith(id: string, provider: string) {
      return {
        id, provider, cwd: TEST_CWD, createdAt: 1, lastActivityAt: 1,
        lastTurnAt: 1, messageCount: 1, terminated: false, mcpServerNames: [],
      }
    }

    it('tokenless resume of a claude session still rides claude (no setup gate)', async () => {
      const before = defaultConfig.authToken
      const id = randomUUID()
      store.upsert(metaWith(id, 'claude') as never)
      try {
        __setConfigForTest({ authToken: '' })
        const info = await sm.resume(id)
        expect(info.provider).toBe('claude')
      } finally {
        __setConfigForTest({ authToken: before })
      }
    })

    // The TURN-time setup refusal lives at the native credential boundary
    // (native-provider credentials()), tested in native-session.test.ts
    // ("context-profile-missing-token" → /setup-required/). Send itself does
    // not gate synchronously: a native session opens credential-less (reads
    // work), and the first real turn surfaces the refusal — scripted-stream
    // tests never reach the credential boundary.
  })

  it('projects provider task-control capability for live and dormant sessions', async () => {
    const claude = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    expect(claude.taskControlSupported).toBe(true)

    const native = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
    expect(native.taskControlSupported).toBe(true)
    await sm.unload(native.id)
    expect(sm.list().find((session) => session.id === native.id)?.taskControlSupported).toBe(true)
  })

  it('projects locked-feature booleans for native (plugins + memory supported) and claude (live and dormant)', async () => {
    const claude = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    const native = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
    // Plugins, hooks and memory are supported on native too; sandbox/account
    // stay claude-only.
    const keys = ['sandboxSupported', 'accountInfoSupported'] as const
    expect(claude.pluginsSupported).toBe(true)
    expect(native.pluginsSupported).toBe(true)
    expect(claude.memorySupported).toBe(true)
    expect(native.memorySupported).toBe(true)
    for (const k of keys) {
      expect(claude[k]).toBe(true)
      expect(native[k]).toBe(false)
    }
    // Hooks is NOT locked on native: its engine runs the session-scoped config.
    expect(native.hooksSupported).toBe(true)
    expect(claude.hooksSupported).toBe(true)
    // Dormant projection (infoFromMeta) re-derives the same booleans from the
    // provider registry — no live handle is involved.
    await sm.unload(native.id)
    await sm.unload(claude.id)
    const dormantNative = sm.list().find((session) => session.id === native.id)
    const dormantClaude = sm.list().find((session) => session.id === claude.id)
    expect(dormantNative?.pluginsSupported).toBe(true)
    expect(dormantClaude?.pluginsSupported).toBe(true)
    expect(dormantNative?.memorySupported).toBe(true)
    expect(dormantClaude?.memorySupported).toBe(true)
    for (const k of keys) {
      expect(dormantNative?.[k]).toBe(false)
      expect(dormantClaude?.[k]).toBe(true)
    }
    expect(dormantNative?.hooksSupported).toBe(true)
    expect(dormantClaude?.hooksSupported).toBe(true)
  })

  it('projects pluginSkillsSupported true for both providers (live and dormant)', async () => {
    const claude = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    const native = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
    expect(claude.pluginSkillsSupported).toBe(true)
    expect(native.pluginSkillsSupported).toBe(true)
    // pluginsSupported (plugins as agent extensions) is also true on native
    // now (full plugin parity); pluginSkills is the selective skill-discovery
    // capability, functional on both providers.
    expect(claude.pluginsSupported).toBe(true)
    expect(native.pluginsSupported).toBe(true)
    // Dormant projection (infoFromMeta) re-derives the same boolean from the
    // provider registry — no live handle is involved.
    await sm.unload(native.id)
    await sm.unload(claude.id)
    expect(sm.list().find((session) => session.id === native.id)?.pluginSkillsSupported).toBe(true)
    expect(sm.list().find((session) => session.id === claude.id)?.pluginSkillsSupported).toBe(true)
  })

  it('create() defaults betas to the 1M-context flag when none is supplied', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    // The SDK subprocess must be spawned with the 1M beta, exactly like the
    // New Session dialog does on every create.
    expect(mockHandles[0].options.betas).toEqual([ONE_M_CONTEXT_BETA])
    // And it must be persisted onto the session meta so resume / fork / clear
    // inherit it instead of silently dropping back to 200K on the next spawn.
    expect(store.get(info.id)?.betas).toEqual([ONE_M_CONTEXT_BETA])
  })

  it('create() leaves explicitly supplied betas untouched', async () => {
    const info = await sm.create({
      cwd: TEST_CWD,
      model: 'test-model',
      betas: ['some-custom-beta'],
    } as unknown as Parameters<SessionManager['create']>[0])
    expect(mockHandles[0].options.betas).toEqual(['some-custom-beta'])
    expect(store.get(info.id)?.betas).toEqual(['some-custom-beta'])
  })

  it('create() respects an explicit empty betas list as an opt-out (no 1M default)', async () => {
    const info = await sm.create({
      cwd: TEST_CWD,
      model: 'test-model',
      betas: [],
    } as Parameters<SessionManager['create']>[0])
    // `[]` is the API-visible way to say "run at the model's native window" —
    // it must NOT be rewritten to the 1M flag.
    expect(mockHandles[0].options.betas).toEqual([])
    expect(store.get(info.id)?.betas).toEqual([])
  })

  it('pins subagent model-alias env vars to the session model', async () => {
    await sm.create({ cwd: TEST_CWD, model: 'gw/some-model' })
    const env = mockHandles[0].options.env as Record<string, string>
    // All four aliases resolve to the session's explicit model so subagents
    // (Task/Agent/Explore) never fall back to an ID the gateway rejects.
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gw/some-model')
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('gw/some-model')
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('gw/some-model')
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe('gw/some-model')
  })

  it('falls back to the default model for the alias env vars when none is given', async () => {
    await sm.create({ cwd: TEST_CWD })
    const env = mockHandles[0].options.env as Record<string, string>
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(defaultConfig.defaultModel)
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe(defaultConfig.defaultModel)
  })

  it('does not contaminate the shared env cache across sessions with different models', async () => {
    await sm.create({ cwd: TEST_CWD, model: 'model-a' })
    await sm.create({ cwd: TEST_CWD, model: 'model-b' })
    const envA = mockHandles[0].options.env as Record<string, string>
    const envB = mockHandles[1].options.env as Record<string, string>
    // Shallow-copy isolation: session A's aliases must not be overwritten by
    // session B spawning with a different model.
    expect(envA.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('model-a')
    expect(envB.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('model-b')
    expect(envA).not.toBe(envB)
  })

  describe('aux model resolution and single-model routing', () => {
    it('create ignores a modelGroupId body key and pins the requested model', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'model-a', modelGroupId: 'g1' } as any)
      expect(info.model).toBe('model-a')
    })

    it('resolves the aux target model to the session model without a group', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'gw/some-model' })
      expect(sm.auxTargetFor(info.id, 'recap')).toMatchObject({ model: 'gw/some-model' })
    })

    it('aux target ignores a legacy modelGroupId — falls back to the session model', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'gw/main' })
      // A pre-migration session could still carry a group tag; aux must not
      // route to the group's haiku slot anymore.
      const live = (sm as unknown as { sessions: Map<string, { modelGroupId?: string }> }).sessions.get(info.id)!
      live.modelGroupId = 'g1'
      expect(sm.auxTargetFor(info.id, 'recap')).toMatchObject({ model: 'gw/main' })
      expect(sm.auxTargetFor(info.id, 'pluginAi')).toMatchObject({ model: 'gw/main' })
    })

    it('prefers the profile override, and reads it from the SESSION profile', async () => {
      // The override is a per-profile field, so a session pinned to B must
      // use B's — reading the active profile's would apply one profile's model
      // to another profile's session.
      const before = {
        profiles: defaultConfig.profiles,
        activeProfileId: defaultConfig.activeProfileId,
      }
      const profile = (id: string, recapModel: string): import('./config.js').ProviderProfile => ({
        id, name: id, authToken: 'sk-' + id, baseUrl: 'https://gw-' + id,
        modelList: ['vendor/model'], recapModel, commitMessageModel: '',
      })
      try {
        __setConfigForTest({
          profiles: [profile('A', 'vendor/from-a'), profile('B', 'vendor/from-b')],
          activeProfileId: 'A',
        })
        const info = await sm.create({ cwd: TEST_CWD, profileId: 'B', model: 'vendor/model' } as Parameters<SessionManager['create']>[0])
        expect(sm.auxTargetFor(info.id, 'recap')).toMatchObject({
          model: 'vendor/from-b',
          baseUrl: 'https://gw-B',
          authToken: 'sk-B',
        })
        // …and 'commitMessage' follows the same profile (its own field, empty
        // here ⇒ the session model), never the active profile's endpoint.
        expect(sm.auxTargetFor(info.id, 'commitMessage')).toMatchObject({
          model: 'vendor/model',
          baseUrl: 'https://gw-B',
          authToken: 'sk-B',
        })
      } finally {
        __setConfigForTest({ ...before })
      }
    })

    it('persists the profile pin so a dormant session still resolves its own profile', async () => {
      // The pin is what identifies WHICH profile's credentials apply. It is
      // not derivable from the active profile, so it has to survive a restart
      // — otherwise a dormant session is resolved against whatever profile
      // happens to be active, sending its model to the wrong endpoint.
      const before = {
        profiles: defaultConfig.profiles,
        activeProfileId: defaultConfig.activeProfileId,
      }
      const profile = (id: string): import('./config.js').ProviderProfile => ({
        id, name: id, authToken: 'sk-' + id, baseUrl: 'https://gw-' + id,
        modelList: ['vendor/big', 'vendor/small'],
        recapModel: '', commitMessageModel: '',
      })
      try {
        __setConfigForTest({
          profiles: [profile('A'), profile('B')],
          activeProfileId: 'A',
        })
        const info = await sm.create({
          cwd: TEST_CWD, profileId: 'B', model: 'vendor/big',
        } as Parameters<SessionManager['create']>[0])
        expect(sm.auxTargetFor(info.id, 'recap')).toMatchObject({
          model: 'vendor/big', baseUrl: 'https://gw-B', authToken: 'sk-B',
        })
        expect(store.get(info.id)?.profileId).toBe('B')

        // A second manager over the same store IS the restart case: the
        // session is dormant, so only the persisted pin can resolve it.
        const restarted = new SessionManager({ store })
        expect(restarted.auxTargetFor(info.id, 'recap')).toMatchObject({
          model: 'vendor/big', baseUrl: 'https://gw-B', authToken: 'sk-B',
        })
        void restarted.shutdown()
      } finally {
        __setConfigForTest({ ...before })
      }
    })

    it('single-model sessions collapse all four aliases to the model', async () => {
      await sm.create({ cwd: TEST_CWD, model: 'gw/some-model' })
      const env = mockHandles[0].options.env as Record<string, string>
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gw/some-model')
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('gw/some-model')
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('gw/some-model')
      expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe('gw/some-model')
    })

    it('setModel never applies a fallbackModel flag setting', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'gw/start' })
      mockHandles[0].applyFlagSettings.mockClear()
      const updated = await sm.setModel(info.id, 'gw/other')
      expect(mockHandles[0].applyFlagSettings).not.toHaveBeenCalledWith({ fallbackModel: null })
      expect(updated.model).toBe('gw/other')
    })
  })

  it('global stream emits `created` on spawn and `update` on subsequent changes', async () => {
    const sub = sm.subscribeGlobal()
    const it = sub.iterable[Symbol.asyncIterator]()
    const info = await sm.create({})
    const first = await it.next()
    expect(first.done).toBe(false)
    expect(first.value).toMatchObject({ kind: 'created', session: { id: info.id } })
    // Triggering a send → result cycle should emit `update`, never a
    // second `created` (that would cause the frontend to draw two cards).
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    // The pending persist after send() and the persist after result both
    // emit one `update` event each; poll until we see at least one.
    const kinds: string[] = []
    // Drain whatever's queued up in the next two steps.
    for (let i = 0; i < 4; i++) {
      const next = await Promise.race([
        it.next(),
        new Promise<IteratorResult<unknown>>((r) => setTimeout(() => r({ value: null, done: true }), 50)),
      ])
      if (next.done) break
      const ev = next.value as { kind: string }
      kinds.push(ev.kind)
    }
    expect(kinds.length).toBeGreaterThan(0)
    for (const k of kinds) expect(k).toBe('update')
    sub.unsubscribe()
  })

  it('send() marks the session as working; result clears it and stamps lastTurnAt', async () => {
    const info = await sm.create({})
    await sm.send(info.id, 'hi')
    expect(sm.get(info.id).working).toBe(true)

    const before = Date.now()
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    const after = sm.get(info.id)
    expect(after.working).toBe(false)
    expect(after.lastTurnAt).toBeDefined()
    expect(after.lastTurnAt!).toBeGreaterThanOrEqual(before)
  })

  it('send() clears the previous turn summary before the next turn starts', async () => {
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'result', subtype: 'success', result: '上一轮回复' })
    await tick()
    expect(sm.get(info.id).lastTurnSummary).toBe('上一轮回复')

    // A new user turn invalidates it: if this turn ends without a result
    // (interrupt heal, local `!` exec, clean cancellation), the falling-edge
    // toast must not re-announce the previous turn's reply.
    await sm.send(info.id, 'next')
    expect(sm.get(info.id).lastTurnSummary).toBeUndefined()
  })

  it('reports backgroundSubagentCount + a working phase while a background subagent is in flight', async () => {
    const info = await sm.create({ cwd: '/tmp/workspace' })
    expect(info.backgroundSubagentCount).toBe(0)
    expect(info.phase).toBe('idle')

    // Point the transcript watcher at the throwaway state dir so its poll
    // never touches the real ~/.claude. No transcript exists there, so the
    // watcher stays armed and the count holds at 1 (instead of completing
    // synchronously on the watcher's immediate first poll).
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      // Feed the pump an async launch ack: an Agent tool_result whose content
      // starts with the anchored launch marker and carries an agentId line.
      mockHandles[0].emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_bg_1',
            content: 'Async agent launched successfully.\nagentId: agent-1\n',
          }],
        },
      })
      await tick()

      const waiting = sm.get(info.id)
      // Parent turn is NOT running — only the background subagent is.
      expect(waiting.working).toBe(false)
      expect(waiting.backgroundSubagentCount).toBe(1)
      expect(waiting.phase).toBe('working')
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
    // Force-terminate so unload() clears the still-armed watcher's interval.
    await sm.delete(info.id)
  })

  it('clears backgroundSubagentCount once the background subagent settles', async () => {
    const info = await sm.create({ cwd: '/tmp/workspace' })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      // Pre-write a terminal assistant frame to the subagent's transcript so
      // the watcher's immediate first poll sees a completed subagent.
      const txnPath = subagentTranscriptPath('/tmp/workspace', info.id, 'agent-1')
      mkdirSync(dirname(txnPath), { recursive: true })
      writeFileSync(
        txnPath,
        JSON.stringify({
          type: 'assistant',
          message: {
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'subagent done' }],
          },
        }) + '\n',
      )

      mockHandles[0].emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_bg_2',
            content: 'Async agent launched successfully.\nagentId: agent-1\n',
          }],
        },
      })
      await tick()
      await waitFor(() => sm.get(info.id).backgroundSubagentCount === 0)

      const settled = sm.get(info.id)
      expect(settled.backgroundSubagentCount).toBe(0)
      expect(settled.phase).toBe('idle')
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('keeps backgroundSubagentCount at 1 when the only terminal-looking frame is an API-error-truncated stop_sequence', async () => {
    // Regression for the sidebar 'waiting'→'live' flip: a transient API error
    // mid-run makes the CLI write an assistant message with
    // stop_reason:'stop_sequence' and an error notice — the subagent then
    // recovers and keeps producing. If the watcher treated that as completion,
    // backgroundSubagentCount would drop to 0 (sidebar 'live') while the
    // subagent is still running. It must stay at 1 ('waiting').
    const info = await sm.create({ cwd: '/tmp/workspace' })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      // Pre-write a transcript whose only terminal-looking stop_reason is the
      // error-truncated stop_sequence (no real end_turn yet).
      const txnPath = subagentTranscriptPath('/tmp/workspace', info.id, 'agent-err')
      mkdirSync(dirname(txnPath), { recursive: true })
      writeFileSync(
        txnPath,
        JSON.stringify({
          type: 'assistant',
          message: {
            stop_reason: 'stop_sequence',
            content: [{ type: 'text', text: 'API Error: Connection lost mid-response. The response above may be incomplete.' }],
          },
        }) + '\n',
      )

      mockHandles[0].emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_bg_err',
            content: 'Async agent launched successfully.\nagentId: agent-err\n',
          }],
        },
      })
      await tick()
      // Give the first (async) transcript read time to land so the assertion
      // below sees its outcome rather than a not-yet-read watcher.
      await new Promise((r) => setTimeout(r, 100))

      const waiting = sm.get(info.id)
      // NOT false-completed: the watcher is still polling the transcript.
      expect(waiting.backgroundSubagentCount).toBe(1)
      expect(waiting.phase).toBe('working')
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
    // Force-terminate so unload() clears the still-armed watcher's interval.
    await sm.delete(info.id)
  })

  // -------------------------------------------------------------------------
  // Background-task control (SDK gap #1): backgroundTasks()/stopTask() are
  // delegated through the provider handle (capability-gated), and the
  // subagent watcher seeds/folds `session.tasks` so TasksPanel sees
  // watcher-tracked subagents the CLI never emits task_* frames for.
  // -------------------------------------------------------------------------

  it('backgroundTasks() forwards to the Query and returns the SDK boolean', async () => {
    const info = await sm.create({})
    mockHandles[0].backgroundTasks.mockResolvedValueOnce(true)
    const result = await sm.backgroundTasks(info.id, 'tu_1')
    expect(result).toBe(true)
    expect(mockHandles[0].backgroundTasks).toHaveBeenCalledWith('tu_1')
    // No toolUseId → forwards undefined (CLI's Ctrl+B "all tasks" semantics).
    await sm.backgroundTasks(info.id)
    expect(mockHandles[0].backgroundTasks).toHaveBeenLastCalledWith(undefined)
  })

  it('stopTask() forwards the taskId to the Query', async () => {
    const info = await sm.create({})
    await sm.stopTask(info.id, 'task-7')
    expect(mockHandles[0].stopTask).toHaveBeenCalledWith('task-7')
  })

  it('backgroundTasks() 501s when the provider handle lacks the method', async () => {
    // requireHandleMethod's guard: a handle without backgroundTasks must
    // surface a clean HttpError 501, not a TypeError from calling undefined.
    const info = await sm.create({})
    const proto = ClaudeSessionHandle.prototype as unknown as Record<string, unknown>
    const desc = Object.getOwnPropertyDescriptor(ClaudeSessionHandle.prototype, 'backgroundTasks')!
    delete proto.backgroundTasks
    try {
      await expect(sm.backgroundTasks(info.id)).rejects.toThrow('does not support background tasks')
    } finally {
      Object.defineProperty(ClaudeSessionHandle.prototype, 'backgroundTasks', desc)
    }
  })

  it('a background launch ack seeds a running TaskRecord; a real task_notification cancels the watcher and settles it', async () => {
    const info = await sm.create({ cwd: '/tmp/workspace' })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      // Arm the watcher via the pump's launch-ack path (no transcript on
      // disk, so it stays polling).
      mockHandles[0].emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_bg_tasks',
            content: 'Async agent launched successfully.\nagentId: agent-tasks\n',
          }],
        },
      })
      await tick()

      expect(sm.get(info.id)!.backgroundSubagentCount).toBe(1)
      // The watcher seeded a running TaskRecord (taskId = agentId) so the
      // TasksPanel sees subagents the CLI emits no task_* frames for.
      const seeded = sm.subscribeTasks(info.id)!.snapshot
      expect(seeded.find((t) => t.taskId === 'agent-tasks')).toMatchObject({
        toolUseId: 'tu_bg_tasks',
        taskType: 'subagent',
        status: 'running',
        isBackgrounded: true,
      })

      // A REAL task_notification for the same tool call: the watcher must be
      // cancelled (no synthesized duplicate later) and the seeded record
      // folded to terminal via the pump's applyTaskEvent.
      mockHandles[0].emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-tasks',
        tool_use_id: 'tu_bg_tasks',
        status: 'completed',
        summary: 'all done',
      })
      await tick()

      expect(sm.get(info.id)!.backgroundSubagentCount).toBe(0)
      const settled = sm.subscribeTasks(info.id)!.snapshot
      expect(settled.find((t) => t.taskId === 'agent-tasks')).toMatchObject({
        status: 'completed',
      })
      // The notification's `summary` is a completion payload (here: the
      // subagent's final text), not live progress — it must not land in
      // progressSummary. The client's subagent result merge reads the summary
      // off the raw frame, so nothing is lost by leaving the slot alone.
      expect(settled.find((t) => t.taskId === 'agent-tasks')!.progressSummary).toBeUndefined()
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
    await sm.delete(info.id)
  })

  it('a real task_notification whose task_id differs from the agentId drops the phantom seed', async () => {
    const info = await sm.create({ cwd: '/tmp/workspace' })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      mockHandles[0].emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_bg_mm',
            content: 'Async agent launched successfully.\nagentId: agent-mismatch\n',
          }],
        },
      })
      await tick()
      expect(sm.get(info.id)!.backgroundSubagentCount).toBe(1)
      expect(
        sm.subscribeTasks(info.id)!.snapshot.find((t) => t.taskId === 'agent-mismatch'),
      ).toMatchObject({ toolUseId: 'tu_bg_mm', status: 'running' })

      // The SDK's task_id need not equal the launch-ack's agentId. The pump
      // folds the REAL record under the frame's task_id first; the watcher
      // cancel then drops the still-running seed keyed by the agentId — it
      // would otherwise linger as a duplicate 'running' row in TasksPanel.
      mockHandles[0].emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'sdk-task-9',
        tool_use_id: 'tu_bg_mm',
        status: 'completed',
        summary: 'real record',
      })
      await tick()

      expect(sm.get(info.id)!.backgroundSubagentCount).toBe(0)
      const snapshot = sm.subscribeTasks(info.id)!.snapshot
      expect(snapshot.find((t) => t.taskId === 'sdk-task-9')).toMatchObject({
        status: 'completed',
      })
      // Completion summary, not live progress — see the note above.
      expect(snapshot.find((t) => t.taskId === 'sdk-task-9')!.progressSummary).toBeUndefined()
      expect(snapshot.find((t) => t.taskId === 'agent-mismatch')).toBeUndefined()
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
    await sm.delete(info.id)
  })

  // -------------------------------------------------------------------------
  // Seed-time backfill of missing background-subagent completions.
  //
  // The CLI does not persist task_notification frames (or result frames) to
  // its JSONL, so a completion that no client consumed live is unrecoverable
  // by replay: every reload re-seeds the Agent tool_use as 'running' (the
  // launch ack is skipped by design) and the WorkingBubble pill strands on a
  // multi-hour-old timer. The durable data to reconstruct the REAL outcome
  // exists — the subagent's own sidecar transcript — so the resume seed
  // synthesizes the missing notification instead of relying on delivery luck.
  // (ackSeed / writeSidecar are module-scope helpers shared with the
  // discard-describe tests below.)
  // -------------------------------------------------------------------------

  describe('backfillSubagentCompletions', () => {
    let realConfigDir: string | undefined
    beforeEach(() => {
      realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    })

    it('synthesizes a terminal notification from the durable sidecar transcript', async () => {
      writeSidecar('/tmp/workspace', 'sess-1', 'agent-1', 'end_turn', 'DONE — commit 90762696')
      const seed = ackSeed('tu_1', 'agent-1') as never[]
      const out = await backfillSubagentCompletions(seed, { cwd: '/tmp/workspace', sessionId: 'sess-1' })
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({
        type: 'system',
        subtype: 'task_notification',
        tool_use_id: 'tu_1',
        task_id: 'agent-1',
        session_id: 'sess-1',
        status: 'completed',
        summary: 'DONE — commit 90762696',
      })
      // receivedAt comes from stampReceivedAt (monotonic), never a raw
      // Date.now() — same-ms ordering against pump-stamped frames.
      expect(typeof (out[0] as { receivedAt?: unknown }).receivedAt).toBe('number')
      expect(typeof (out[0] as { uuid?: unknown }).uuid).toBe('string')
    })

    it('synthesizes stopped when the sidecar transcript has no terminal frame', async () => {
      // The subagent ran inside the PREVIOUS subprocess — once that process
      // is gone it can never produce another transcript line, so no terminal
      // frame means the work died with it. Same semantics as the watcher's
      // process-exit path.
      const seed = ackSeed('tu_2', 'agent-2') as never[]
      const out = await backfillSubagentCompletions(seed, { cwd: '/tmp/workspace', sessionId: 'sess-1' })
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({
        type: 'system',
        subtype: 'task_notification',
        tool_use_id: 'tu_2',
        status: 'stopped',
        summary: '',
      })
    })

    it('does not synthesize for a launch ack whose notification already exists', async () => {
      writeSidecar('/tmp/workspace', 'sess-1', 'agent-3', 'end_turn', 'done')
      const seed = [
        ...ackSeed('tu_3', 'agent-3'),
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'agent-3',
          tool_use_id: 'tu_3',
          status: 'completed',
          summary: 'real frame survived in the client cache',
        },
      ] as never[]
      expect(await backfillSubagentCompletions(seed, { cwd: '/tmp/workspace', sessionId: 'sess-1' })).toHaveLength(0)
    })

    it('does not synthesize when the completion reached the transcript via the XML injection path', async () => {
      // Harnesses that deliver background-subagent results as user-role
      // <task-notification> XML have that frame PERSISTED in the jsonl. The
      // notified-scan must recognize it (not just system frames), or every
      // resume would re-synthesize a duplicate that clobbers the XML-captured
      // <result> on the client.
      const seed = [
        ...ackSeed('tu_xml', 'agent-xml'),
        {
          type: 'user',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{
              type: 'text',
              text: '<task-notification>\n<tool-use-id>tu_xml</tool-use-id>\n<status>completed</status>\n<summary>xml delivery</summary>\n<result>the real result body</result>\n</task-notification>',
            }],
          },
        },
      ] as never[]
      expect(await backfillSubagentCompletions(seed, { cwd: '/tmp/workspace', sessionId: 'sess-1' })).toHaveLength(0)
    })

    it('returns empty for a seed with no launch acks', async () => {
      const seed = [
        { type: 'assistant', uuid: 'a', message: { content: 'plain text' } },
        { type: 'user', uuid: 'u', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bash', content: 'ok' }] } },
      ] as never[]
      expect(await backfillSubagentCompletions(seed, { cwd: '/tmp/workspace', sessionId: 'sess-1' })).toHaveLength(0)
    })

    it('synthesizes only for the acks missing a notification (mixed seed)', async () => {
      writeSidecar('/tmp/workspace', 'sess-1', 'agent-5', 'end_turn', 'five done')
      const seed = [
        ...ackSeed('tu_4', 'agent-4'), // no notification, no sidecar → stopped
        ...ackSeed('tu_5', 'agent-5'), // no notification, sidecar terminal → completed
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'agent-6',
          tool_use_id: 'tu_6',
          status: 'completed',
          summary: 'already notified',
        },
        ...ackSeed('tu_6', 'agent-6'), // ack present AND notification present → skip
      ] as never[]
      const out = await backfillSubagentCompletions(seed, { cwd: '/tmp/workspace', sessionId: 'sess-1' })
      expect(out).toHaveLength(2)
      expect(out.map((m) => (m as { tool_use_id?: string }).tool_use_id).sort()).toEqual(['tu_4', 'tu_5'])
      const byId = new Map(out.map((m) => [(m as { tool_use_id?: string }).tool_use_id, m]))
      expect(byId.get('tu_4')).toMatchObject({ status: 'stopped' })
      expect(byId.get('tu_5')).toMatchObject({ status: 'completed', summary: 'five done' })
    })
  })

  it('resume() backfills missing background-subagent completions into the seeded ring', async () => {
    // A REAL workspace directory — resume() validates the cwd exists.
    const workspace = makeTmpDir()
    const info = await sm.create({ cwd: workspace })
    // The durable sidecar transcript: the agent really finished (end_turn).
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const readPage = vi.spyOn(
      sm as unknown as { readProviderHistoryPage: (provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => Promise<unknown> },
      'readProviderHistoryPage',
    )
    try {
      writeSidecar(workspace, info.id, 'agent-bf', 'end_turn', 'DONE — all gates green')

      // Drive the live session to a settled state, then unload.
      mockHandles[0].emit({ type: 'result' })
      await tick()
      await sm.unload(info.id)

      // The disk page (what a restart's resume actually seeds from) carries
      // the Agent tool_use + launch ack but NO task_notification — the CLI
      // never persists one.
      readPage.mockResolvedValue({
        messages: ackSeed('tu_bf', 'agent-bf'),
        totalCount: 2,
        startIndex: 0,
        hasMore: false,
      })

      const resumed = await sm.resume(info.id)

      const hist = sm.getHistory(resumed.id) ?? []
      const notifications = hist.filter((m) => (m as { subtype?: string }).subtype === 'task_notification')
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        type: 'system',
        subtype: 'task_notification',
        tool_use_id: 'tu_bf',
        status: 'completed',
        summary: 'DONE — all gates green',
      })
    } finally {
      readPage.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
    await sm.delete(info.id)
    rmRf(workspace)
  })

  it('the watcher\'s synthesized notification settles the seeded TaskRecord to terminal', async () => {
    const info = await sm.create({ cwd: '/tmp/workspace' })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      // Pre-write a terminal assistant frame so the watcher's immediate
      // first poll sees the subagent completed and synthesizes the
      // notification (which folds the seed record — it never passes through
      // the pump).
      const txnPath = subagentTranscriptPath('/tmp/workspace', info.id, 'agent-seed')
      mkdirSync(dirname(txnPath), { recursive: true })
      writeFileSync(
        txnPath,
        JSON.stringify({
          type: 'assistant',
          message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
        }) + '\n',
      )

      mockHandles[0].emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_bg_seed',
            content: 'Async agent launched successfully.\nagentId: agent-seed\n',
          }],
        },
      })
      await tick()
      await tick()
      const liveTasks = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, { status: string }> }>
      }).sessions.get(info.id)!.tasks
      await waitFor(() => liveTasks.get('agent-seed')?.status === 'completed')

      const snapshot = sm.subscribeTasks(info.id)!.snapshot
      expect(snapshot.find((t) => t.taskId === 'agent-seed')).toMatchObject({
        toolUseId: 'tu_bg_seed',
        status: 'completed',
      })
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('carries a user turn sent during the autoResume window to the resumed handle (parked SDK waiter detached on abort)', async () => {
    const info = await sm.create({})
    const firstHandle = mockHandles[0]
    // Complete a first turn so autoResume's `lastTurnAt` guard passes. The
    // result re-arms the mock SDK's input waiter, so the SDK's streamInput is
    // now parked in next() — exactly the idle state that precedes a clean exit.
    await sm.send(info.id, 'first')
    await tick()
    firstHandle.emit({ type: 'result', session_id: info.id })
    await tick()
    expect(mockHandles[0].consumed.map((m) => (m as { message?: { content?: unknown } }).message?.content)).toEqual(['first'])

    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      autoResume: (session: unknown) => Promise<boolean>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
    }
    const session = internals.sessions.get(info.id)!
    let releaseResumeOpts!: (opts: Record<string, unknown>) => void
    internals.buildResumeOpts = vi.fn((): Promise<Record<string, unknown>> => new Promise((resolve) => {
      releaseResumeOpts = resolve
    }))

    // Simulate the clean-exit path (handleProcessExit): mark the session
    // exiting and abort the handle BEFORE autoResume. abort() now DETACHES the
    // parked SDK input waiter (the fix for the message-loss finding), so the
    // first window send QUEUES instead of being handed to that waiter and
    // dropped — the SDK's streamInput checks its abort signal after each pull.
    ;(session as { exiting: boolean }).exiting = true
    ;(session as { handle: { abort: () => void } }).handle.abort()

    const resuming = internals.autoResume(session)

    expect((session as { handle: { closed: boolean } }).handle.closed).toBe(false)
    const sent = sm.send(info.id, 'sent-during-auto-resume')
    expect(sm.getHistory(info.id)?.some((message) =>
      (message as { message?: { content?: unknown } }).message?.content === 'sent-during-auto-resume',
    )).toBe(true)
    // It sits in the old handle's input queue — NOT consumed by the old SDK
    // (the waiter was detached, so push queued instead of direct hand-off).
    expect((session as { handle: { queueDepth: number } }).handle.queueDepth).toBe(1)
    expect(mockHandles[0].consumed.some((m) =>
      (m as { message?: { content?: unknown } }).message?.content === 'sent-during-auto-resume',
    )).toBe(false)

    // Release resume opts → respawnInPlace drains the old queue and
    // re-enqueues onto the fresh handle, which the mock consumes as its first
    // input.
    releaseResumeOpts({ resume: info.id })
    await expect(sent).resolves.toMatchObject({ type: 'user' })
    await resuming
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBe(info.id)
    expect(mockHandles[1].consumed.some((m) =>
      (m as { message?: { content?: unknown } }).message?.content === 'sent-during-auto-resume',
    )).toBe(true)
  })

  it('drains and surfaces a user turn stranded when buildResumeOpts throws during autoResume', async () => {
    const info = await sm.create({})
    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      autoResume: (session: unknown) => Promise<boolean>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
    }
    const session = internals.sessions.get(info.id)!
    // Establish the autoResume precondition (a completed turn).
    ;(session as { lastTurnAt?: number }).lastTurnAt = Date.now()

    // Subscribe so we can observe the ephemeral "undelivered" notice.
    const sub = sm.subscribe(info.id)
    const it = sub.iterable[Symbol.asyncIterator]()

    // Park buildResumeOpts so we can send during the resume window, then fail
    // the resume — the stranded turn must be surfaced, not silently abandoned.
    let rejectBuildResumeOpts!: (err: unknown) => void
    internals.buildResumeOpts = vi.fn(
      (): Promise<Record<string, unknown>> => new Promise((_, reject) => {
        rejectBuildResumeOpts = reject
      }),
    )
    ;(session as { exiting: boolean }).exiting = true
    // Clean-exit path (handleProcessExit) aborts the handle, detaching the
    // parked SDK input waiter so the window send QUEUES (drainable) instead of
    // being handed straight to the waiter.
    ;(session as { handle: { abort: () => void } }).handle.abort()

    const resuming = internals.autoResume(session)
    // First frame: the window send itself (broadcast to history/subscribers).
    const firstFrame = it.next()
    const sent = sm.send(info.id, 'stranded-during-window')
    expect((session as { handle: { queueDepth: number } }).handle.queueDepth).toBe(1)
    // Second frame: the ephemeral undelivered notice.
    const noticeFrame = it.next()

    rejectBuildResumeOpts(new Error('mcp refresh failed'))
    await expect(sent).resolves.toMatchObject({ type: 'user' })
    await expect(resuming).rejects.toThrow('mcp refresh failed')

    expect((await firstFrame).value).toMatchObject({ type: 'user' })
    const notice = (await noticeFrame).value as { type?: string; error?: string }
    expect(notice.type).toBe('system')
    expect(notice.error).toContain('stranded-during-window')
    // The stranded turn was drained (not abandoned) and the handle destroyed.
    expect((session as { handle: { queueDepth: number } }).handle.queueDepth).toBe(0)
    expect((session as { handle: { closed: boolean } }).handle.closed).toBe(true)
    sub.unsubscribe()
  })

  it('autoResume bails (no respawn) if the session is unloaded while buildResumeOpts is pending', async () => {
    const info = await sm.create({})
    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      autoResume: (session: unknown) => Promise<boolean>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
    }
    const session = internals.sessions.get(info.id)!
    // Establish the autoResume precondition (a completed turn).
    ;(session as { lastTurnAt?: number }).lastTurnAt = Date.now()
    let releaseResumeOpts!: (opts: Record<string, unknown>) => void
    internals.buildResumeOpts = vi.fn((): Promise<Record<string, unknown>> => new Promise((resolve) => {
      releaseResumeOpts = resolve
    }))
    ;(session as { exiting: boolean }).exiting = true

    const resuming = internals.autoResume(session)
    // A concurrent unload() (Delete / shutdown) removes the session from the
    // live map while the resume setup is still pending.
    await sm.unload(info.id)
    // Release resume opts — the post-await liveness re-check must see the
    // session is gone and return WITHOUT respawning a Query for a dead session.
    releaseResumeOpts({ resume: info.id })
    await expect(resuming).resolves.toBe(true)
    // No respawn happened: still exactly one mock handle (the original).
    expect(mockHandles).toHaveLength(1)
  })

  it('rejects a user turn when the provider input is already closed', async () => {
    const info = await sm.create({})
    const internals = sm as unknown as {
      sessions: Map<string, { handle: { destroy: (reason: string) => void } }>
    }
    internals.sessions.get(info.id)!.handle.destroy('test-closed-input')

    await expect(sm.send(info.id, 'must-not-be-acknowledged')).rejects.toThrow(/not ready for input/i)
    expect(sm.getHistory(info.id)).toHaveLength(0)
  })

  it('pendingTurns caps at 1 across multiple sends', async () => {
    // Multiple back-to-back sends never inflate pendingTurns past 1
    // (which would otherwise stick the UI in "working" forever once
    // the SDK merged queued messages into fewer turns than were sent).
    const info = await sm.create({ cwd: dir })
    await sm.send(info.id, 'first')
    await sm.send(info.id, 'second')
    await sm.send(info.id, 'third')
    expect(sm.get(info.id).working).toBe(true)
    const pendingOf = () =>
      (sm as unknown as { sessions: Map<string, { pendingTurns: number }> }).sessions.get(info.id)!.pendingTurns
    // The invariant under test: back-to-back sends never inflate pendingTurns
    // past 1 (which would stick the UI in "working" forever once the SDK merged
    // queued messages into fewer turns). T7b: 'second'/'third' are queued-not-
    // published and materialize at turn terminals, where afterUserMessagePublished
    // still caps at 1. (Working-state continuity through the drain is pinned by
    // the 'result keeps working=true' test.)
    expect(pendingOf()).toBe(1)
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r-cap', session_id: info.id, num_turns: 1, result: 'ok' })
    await tick()
    expect(pendingOf()).toBeLessThanOrEqual(1)
  })

  it('result keeps working=true while another user message is still queued', async () => {
    // Repro for the WorkingBubble flicker bug: user sends msg A, then
    // queues msg B while A is still running. When the SDK emits result
    // for A, the pump used to unconditionally clear pendingTurns to 0,
    // momentarily flipping working=false until the next HTTP send()
    // bumped it back. The fix: if the input pushable still has queued
    // items when result lands, keep pendingTurns=1 so the working state
    // stays continuous.
    const info = await sm.create({})
    const first = sm.send(info.id, 'first')
    const second = sm.send(info.id, 'second')
    const [, secondMsg] = await Promise.all([first, second])
    // Mock SDK drains 'first' immediately on spawn (initial drainOne).
    // T7b: 'second' is queued-not-published; the FIRST result is its turn
    // terminal, so the pump materializes it (seq + ring + provider enqueue)
    // BEFORE the moreQueued check — queueDepth>0 keeps working continuous.
    mockHandles[0].emit({ type: 'result' })
    // BUG WAS: working would flip to false here. FIXED: 'second' materializes
    // into the queue at the terminal, so working stays true (no idle flash).
    expect(await waitFor(() => (sm.getHistory(info.id) as Array<{ uuid?: string }>).some((m) => m.uuid === (secondMsg as { uuid: string }).uuid))).toBe(true)
    expect(sm.get(info.id).working).toBe(true)
    // clears as normal once the materialized turn drains.
    mockHandles[0].emit({ type: 'result' })
    expect(await waitFor(() => !sm.get(info.id).working)).toBe(true)
  })

  it('subscribe() streams live messages (history read via getHistory)', async () => {
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', message: { content: 'hello' } })
    await tick()

    const sub = sm.subscribe(info.id)
    const ring = sm.getHistory(info.id) as Array<{ type?: string }>
    expect(ring).toHaveLength(1)
    expect(ring[0]).toMatchObject({ type: 'assistant' })

    const it = sub.iterable[Symbol.asyncIterator]()
    const pending = it.next()
    mockHandles[0].emit({ type: 'assistant', message: { content: 'world' } })
    const delivered = await pending
    expect(delivered.value).toMatchObject({ type: 'assistant' })
    sub.unsubscribe()
  })

  describe('two-ring history split (main vs subagent)', () => {
    const sessionOf = (manager: SessionManager, id: string) => {
      const internals = manager as unknown as {
        sessions: Map<string, { history: Array<{ uuid?: string }>; subagentHistory: Array<{ uuid?: string }> }>
      }
      const s = internals.sessions.get(id)
      if (!s) throw new Error(`session ${id} not live`)
      return s
    }
    const uuids = (frames: Array<{ uuid?: string }>) => frames.map((m) => m.uuid)

    it('routes frames by parent_tool_use_id into separate rings', async () => {
      const info = await sm.create({})
      mockHandles[0].emit({ type: 'assistant', uuid: 'm1', parent_tool_use_id: null, message: { content: 'main' } })
      mockHandles[0].emit({ type: 'assistant', uuid: 's1', parent_tool_use_id: 'tu_task', message: { content: 'subagent text' } })
      await tick()
      const s = sessionOf(sm, info.id)
      expect(uuids(s.history)).toEqual(['m1'])
      expect(uuids(s.subagentHistory)).toEqual(['s1'])
    })

    it('subagent volume evicts only subagent frames — the main ring is untouched', async () => {
      const smSmall = new SessionManager({ store, historyCap: 3, subagentHistoryCap: 2 })
      const info = await smSmall.create({})
      const h = mockHandles.at(-1)!
      // Fill the main ring to its cap…
      for (let i = 0; i < 3; i++) {
        h.emit({ type: 'assistant', uuid: `m${i}`, parent_tool_use_id: null, message: { content: 'x' } })
      }
      // …then flood past the subagent cap. Before the split this would have
      // evicted main-thread frames out of the replay surface.
      for (let i = 0; i < 5; i++) {
        h.emit({ type: 'assistant', uuid: `s${i}`, parent_tool_use_id: 'tu_t', message: { content: 'x' } })
      }
      await tick()
      const s = sessionOf(smSmall, info.id)
      expect(uuids(s.history)).toEqual(['m0', 'm1', 'm2'])
      expect(uuids(s.subagentHistory)).toEqual(['s3', 's4'])
      await smSmall.shutdown()
    })

    it('subscribe() returns the merged chronological view of both rings', async () => {
      const info = await sm.create({})
      // Pre-stamp receivedAt (stampReceivedAt is set-only-if-absent, so the
      // pump keeps these) to force a deterministic interleaved order.
      mockHandles[0].emit({ type: 'assistant', uuid: 'm1', parent_tool_use_id: null, receivedAt: 1, message: { content: 'x' } })
      mockHandles[0].emit({ type: 'assistant', uuid: 's1', parent_tool_use_id: 'tu_t', receivedAt: 2, message: { content: 'x' } })
      mockHandles[0].emit({ type: 'assistant', uuid: 'm2', parent_tool_use_id: null, receivedAt: 3, message: { content: 'x' } })
      await tick()
      const sub = sm.subscribe(info.id)
      expect(uuids(sm.getHistory(info.id) as Array<{ uuid?: string }>)).toEqual(['m1', 's1', 'm2'])
      sub.unsubscribe()
    })

    it('discard() seeds the fork from the renderable transcript (subagent inner frames dropped)', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'go investigate')
      // Subagent frames arrive between the main user prompt and the anchor
      // assistant message — merged view order [user, s1, asst-1].
      h0.emit({ type: 'assistant', uuid: 's1', parent_tool_use_id: 'tu_task', message: { role: 'assistant', content: [{ type: 'text', text: 'subagent thinking' }] } })
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      // Wait for the turn to land (lastTurnAt) and the anchor sidecar write
      // (discard validates the anchor against the sidecar).
      const smAny = sm as unknown as { turnAnchorStore: { load: (id: string) => Promise<Array<{ assistantUuid: string }>> | null } }
      for (let i = 0; i < 60 && (sm.get(info.id).lastTurnAt === undefined || (((await smAny.turnAnchorStore.load(info.id)) ?? []).length === 0)); i++) await tick()

      const y = await sm.discard(info.id, 'asst-1')

      // The seed is X's RENDERABLE transcript up to the anchor — the same set
      // the seq store serves — so the subagent inner frame is not carried into
      // Y (it is dropped by the shared isRenderableSdkMessage gate, exactly
      // what a restart of X shows). Main rows keep their chronological order.
      const sY = sessionOf(sm, y.id)
      expect(uuids(sY.subagentHistory)).toEqual([])
      const mainUuids = uuids(sY.history)
      expect(mainUuids).toEqual([expect.any(String), 'asst-1', 'res-1'])
    })

    it('messageCount counts both rings', async () => {
      const info = await sm.create({})
      mockHandles[0].emit({ type: 'assistant', uuid: 'm1', parent_tool_use_id: null, message: { content: 'x' } })
      mockHandles[0].emit({ type: 'assistant', uuid: 's1', parent_tool_use_id: 'tu_t', message: { content: 'x' } })
      mockHandles[0].emit({ type: 'assistant', uuid: 's2', parent_tool_use_id: 'tu_t', message: { content: 'x' } })
      await tick()
      expect(sm.get(info.id).messageCount).toBe(3)
    })

    it('passes forwardSubagentText (resolved from config default) to the SDK Options', async () => {
      await sm.create({})
      // Compare against defaultConfig, not literal true: the test process
      // shares the machine's real ~/.claude-react-web/config.json, and the
      // wiring under test is config → manager → provider → sdkOptions.
      expect(mockHandles.at(-1)!.options.forwardSubagentText).toBe(defaultConfig.forwardSubagentText)
    })

    it('forwards an explicit forwardSubagentText: false override', async () => {
      const smOff = new SessionManager({ store, forwardSubagentText: false })
      await smOff.create({})
      expect(mockHandles.at(-1)!.options.forwardSubagentText).toBe(false)
      await smOff.shutdown()
    })
  })

  describe('user dialogs (onUserDialog / supportedDialogKinds)', () => {
    const sessionOf = (manager: SessionManager, id: string) => {
      const internals = manager as unknown as {
        sessions: Map<string, { dialogPending: Map<string, unknown> }>
      }
      const s = internals.sessions.get(id)
      if (!s) throw new Error(`session ${id} not live`)
      return s
    }

    it('spawns with the atomic onUserDialog + supportedDialogKinds pair', async () => {
      await sm.create({})
      const opts = mockHandles.at(-1)!.options as {
        onUserDialog?: unknown
        supportedDialogKinds?: string[]
      }
      expect(typeof opts.onUserDialog).toBe('function')
      expect(opts.supportedDialogKinds).toEqual(['refusal_fallback_prompt'])
    })

    it('parks a known-kind dialog via the SDK callback and resolves it via decideDialog', async () => {
      const info = await sm.create({})
      const opts = mockHandles.at(-1)!.options as {
        onUserDialog?: (
          req: { dialogKind: string; payload: Record<string, unknown> },
          ctx: { signal: AbortSignal },
        ) => Promise<{ behavior: string; result?: unknown }>
      }
      const promise = opts.onUserDialog!(
        {
          dialogKind: 'refusal_fallback_prompt',
          payload: {
            originalModel: 'model-a',
            fallbackModel: 'model-b',
            guidanceText: 'refused',
            retractedMessageUuids: ['u1', 'u2'],
          },
        },
        { signal: new AbortController().signal },
      )
      const s = sessionOf(sm, info.id)
      expect(s.dialogPending.size).toBe(1)
      const id = [...s.dialogPending.keys()][0]!
      sm.decideDialog(info.id, id, { behavior: 'completed', result: 'retry_fallback' })
      await expect(promise).resolves.toEqual({ behavior: 'completed', result: 'retry_fallback' })
      expect(s.dialogPending.size).toBe(0)
    })

    it('auto-cancels unknown dialog kinds without parking', async () => {
      const info = await sm.create({})
      const opts = mockHandles.at(-1)!.options as {
        onUserDialog?: (
          req: { dialogKind: string; payload: Record<string, unknown> },
          ctx: { signal: AbortSignal },
        ) => Promise<{ behavior: string; result?: unknown }>
      }
      const result = await opts.onUserDialog!(
        { dialogKind: 'future_kind', payload: {} },
        { signal: new AbortController().signal },
      )
      expect(result).toEqual({ behavior: 'cancelled' })
      expect(sessionOf(sm, info.id).dialogPending.size).toBe(0)
    })
  })

  it('clear() removes the pre-clear session from the sidebar and returns a fresh session under a new id', async () => {
    const info = await sm.create({})
    expect(mockHandles).toHaveLength(1)
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    await tick()
    expect(sm.getHistory(info.id)!).toHaveLength(1)

    const next = await sm.clear(info.id)

    // Y is a brand-new session with a DIFFERENT id; old handle destroyed,
    // fresh one created. Fresh conversation: no `resume`, and the SDK
    // session_id is pinned to Y's id (not X's).
    expect(next.id).not.toBe(info.id)
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBeUndefined()
    expect(mockHandles[1].options.sessionId).toBe(next.id)
    // X is removed from the sidebar/store (not left dormant) — but the
    // transcript file survives on disk for resume (see the next test).
    expect(sm.list().find((s) => s.id === info.id)).toBeUndefined()
    expect(store.get(info.id)).toBeUndefined()
    // We never push a `/clear` slash command into either Query's input
    // queue (the headless binary rejects it; the unload+spawn IS the clear).
    for (const h of mockHandles) {
      const sawClear = h.consumed.some(
        (m) => (m as { message?: { content?: unknown } }).message?.content === '/clear',
      )
      expect(sawClear).toBe(false)
    }
  })

  it("clear() does not carry X's title onto the fresh session Y", async () => {
    const info = await sm.create({ title: 'My Title' })
    expect(info.title).toBe('My Title')

    const next = await sm.clear(info.id)

    // Y is a fresh conversation — it must NOT inherit X's title. The client
    // falls back to the id-prefix display and auto-titles from the first
    // post-clear message.
    expect(next.id).not.toBe(info.id)
    expect(next.title).toBeUndefined()
    // And Y's persisted meta carries no title either.
    expect(store.get(next.id)?.title).toBeUndefined()
  })

  it('clear() removes X from the store but keeps it resumable via the on-disk transcript; Y is empty', async () => {
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    await tick()
    expect(sm.getHistory(info.id)!).toHaveLength(1)

    const next = await sm.clear(info.id)

    // X is no longer live (unloaded) and removed from the store/sidebar, but
    // the transcript file survives on disk — resume(X) re-adopts it via
    // adoptDiskSession and recovers the pre-clear conversation.
    expect(sm.getHistory(info.id)).toBeNull()
    expect(store.get(info.id)).toBeUndefined()
    expect(sm.list().find((s) => s.id === info.id)).toBeUndefined()
    // Y is a fresh empty session (no history seeded).
    expect(sm.getHistory(next.id)!).toHaveLength(0)
    // P1 is still recoverable: resume(X) re-adopts the on-disk transcript
    // (store.get is undefined, so resume falls through to adoptDiskSession —
    // explicit intent, as the resume picker would issue it).
    const resumed = await sm.resume(info.id, { allowAdopt: true })
    expect(resumed.id).toBe(info.id)
    expect(store.get(info.id)).toBeDefined()
  })

  it('rejects a permanent clear while an ordinary clear is already in flight', async () => {
    const info = await sm.create({})
    const live = (sm as unknown as { sessions: Map<string, { clearing: boolean }> }).sessions.get(info.id)!
    live.clearing = true
    try {
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toMatchObject({ status: 409 })
    } finally {
      live.clearing = false
    }
  })

  it('clear({ deleteTranscript: true }) removes the old transcript and starts an empty replacement', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      const next = await sm.clear(info.id, { deleteTranscript: true })

      expect(next.id).not.toBe(info.id)
      expect(sm.getHistory(next.id)!).toHaveLength(0)
      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(sessionDir)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
      expect(store.get(next.id)).toBeDefined()
      await expect(sm.resume(info.id, { allowAdopt: true })).rejects.toThrow(/not found|deleted|cannot be resumed/i)
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent-clear failure exposes the same replacement and retries deletion without another spawn', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockImplementationOnce(async () => {
      const replacement = mockHandles[1].options.sessionId as string
      await sm.rename(replacement, 'Latest replacement')
      throw new Error('transcript directory locked')
    })
    const sub = sm.subscribeGlobal()
    const iter = sub.iterable[Symbol.asyncIterator]()
    try {
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow('transcript directory locked')

      expect(mockHandles).toHaveLength(2)
      const replacement = mockHandles[1].options.sessionId as string
      expect(store.get(info.id)).toBeDefined()
      expect(store.get(replacement)).toBeDefined()
      expect(existsSync(mainPath)).toBe(true)
      const events: Array<{ kind: string; id?: string; replacesSource?: boolean; session?: { id: string; title?: string } }> = []
      for (let i = 0; i < 4; i++) {
        const event = await Promise.race([
          iter.next().then((result) => result.done ? null : result.value),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 25)),
        ])
        if (event) events.push(event)
      }
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'created',
        session: expect.objectContaining({ id: replacement, title: 'Latest replacement' }),
        replacesSource: true,
      }))
      expect(events).not.toContainEqual(expect.objectContaining({ kind: 'removed', id: info.id }))

      rmSpy.mockRestore()
      await sm.delete(info.id, { deleteTranscript: true })
      expect(mockHandles).toHaveLength(2)
      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(sessionDir)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
      expect(store.get(replacement)).toBeDefined()
    } finally {
      rmSpy.mockRestore()
      sub.unsubscribe()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('repeating permanent clear after an early failure reuses its replacement', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const smPrivate = sm as unknown as { pendingTitleWrites: Map<string, Promise<void>> }
    let rejectTitleWrite!: (err: Error) => void
    const titleWrite = new Promise<void>((_resolve, reject) => { rejectTitleWrite = reject })
    smPrivate.pendingTitleWrites.set(info.id, titleWrite)
    // clear reaches the barrier after spawning Y; keep the rejection observed
    // during that synchronous setup window as well as by the barrier itself.
    void titleWrite.catch(() => {})
    try {
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      const first = sm.clear(info.id, { deleteTranscript: true })
      rejectTitleWrite(new Error('title write failed'))
      await expect(first).rejects.toThrow('title write failed')
      const replacement = mockHandles[1].options.sessionId as string
      expect(sm.get(info.id).terminated).toBe(false)
      smPrivate.pendingTitleWrites.delete(info.id)

      const next = await sm.clear(info.id, { deleteTranscript: true })

      expect(next.id).toBe(replacement)
      expect(mockHandles).toHaveLength(2)
      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(sessionDir)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
      expect(store.get(replacement)).toBeDefined()
    } finally {
      rejectTitleWrite(new Error('cleanup'))
      smPrivate.pendingTitleWrites.delete(info.id)
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('repeating permanent clear after an unload failure also reuses its replacement', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockRejectedValueOnce(new Error('transcript directory locked'))
    try {
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow('transcript directory locked')
      const replacement = mockHandles[1].options.sessionId as string
      expect(sm.getHistory(info.id)).toBeNull()
      rmSpy.mockRestore()

      const next = await sm.clear(info.id, { deleteTranscript: true })

      expect(next.id).toBe(replacement)
      expect(mockHandles).toHaveLength(2)
      expect(existsSync(mainPath)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('queued permanent clears resolve the replacement after acquiring the source lock', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const smPrivate = sm as unknown as {
      opLock: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> }
      pendingTitleWrites: Map<string, Promise<void>>
    }
    let releaseLock!: () => void
    const lockGate = new Promise<void>((resolve) => { releaseLock = resolve })
    const titleFailure = Promise.reject(new Error('title write failed'))
    void titleFailure.catch(() => {})
    smPrivate.pendingTitleWrites.set(info.id, titleFailure)
    const holder = smPrivate.opLock.run(info.id, () => lockGate)
    try {
      writeTranscriptArtifacts(dir, info.id)
      const first = sm.clear(info.id, { deleteTranscript: true })
      const second = sm.clear(info.id, { deleteTranscript: true })
      releaseLock()
      await holder
      await Promise.allSettled([first, second])

      expect(mockHandles).toHaveLength(2)
    } finally {
      releaseLock()
      smPrivate.pendingTitleWrites.delete(info.id)
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent-clear retry does not return a replacement deleted during the wait', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const smPrivate = sm as unknown as { pendingTitleWrites: Map<string, Promise<void>> }
    const titleFailure = Promise.reject(new Error('title write failed'))
    void titleFailure.catch(() => {})
    smPrivate.pendingTitleWrites.set(info.id, titleFailure)
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow('title write failed')
      const replacement = mockHandles[1].options.sessionId as string
      smPrivate.pendingTitleWrites.delete(info.id)
      const rmSpy = vi.spyOn(nodeFs, 'rm').mockImplementationOnce(async () => {
        await sm.delete(replacement)
      })
      try {
        await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow(/not found|ended/i)
        expect(store.get(info.id)).toBeUndefined()
        expect(store.get(replacement)).toBeUndefined()
      } finally {
        rmSpy.mockRestore()
      }
    } finally {
      smPrivate.pendingTitleWrites.delete(info.id)
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('initial permanent clear does not return a replacement deleted during the wait', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockImplementationOnce(async () => {
      await sm.delete(mockHandles[1].options.sessionId as string)
    })
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow(/not found|ended/i)
      expect(store.get(info.id)).toBeUndefined()
      expect(mockHandles).toHaveLength(2)
    } finally {
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent clear rejects a dormant replacement instead of spawning a duplicate', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const smPrivate = sm as unknown as { pendingTitleWrites: Map<string, Promise<void>> }
    const titleFailure = Promise.reject(new Error('title write failed'))
    void titleFailure.catch(() => {})
    smPrivate.pendingTitleWrites.set(info.id, titleFailure)
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow('title write failed')
      const replacement = mockHandles[1].options.sessionId as string
      smPrivate.pendingTitleWrites.delete(info.id)
      await sm.sleep(replacement)

      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toMatchObject({ status: 409 })
      expect(mockHandles).toHaveLength(2)
      expect(store.get(replacement)).toBeDefined()
    } finally {
      smPrivate.pendingTitleWrites.delete(info.id)
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent-clear retry checks replacement health before deleting the source', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const smPrivate = sm as unknown as {
      pendingTitleWrites: Map<string, Promise<void>>
      sessions: Map<string, { terminated: boolean }>
    }
    const titleFailure = Promise.reject(new Error('title write failed'))
    void titleFailure.catch(() => {})
    smPrivate.pendingTitleWrites.set(info.id, titleFailure)
    try {
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow('title write failed')
      const replacement = mockHandles[1].options.sessionId as string
      smPrivate.pendingTitleWrites.delete(info.id)
      smPrivate.sessions.get(replacement)!.terminated = true

      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow(/ended|terminated/i)
      expect(existsSync(mainPath)).toBe(true)
      expect(store.get(info.id)).toBeDefined()
    } finally {
      smPrivate.pendingTitleWrites.delete(info.id)
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('resume() after /clear maps the transcript SHORT model id back to the configured FULL id', async () => {
    // Regression for "executing /clear reports a model error": the CLI writes
    // the SHORT model id (deepseek-v4-flash) into the on-disk transcript's
    // assistant frames, but the gateway only accepts the configured FULL id
    // (deepseek/deepseek-v4-flash). Chain that bit us:
    //   1. X runs with the full id; /clear removes X from the store.
    //   2. Resume(X) → adoptDiskSession (store.get is undefined) → no
    //      meta.model → resume falls back to firstAssistantModel(seed),
    //      which reads the SHORT id out of the transcript.
    //   3. The SHORT id is persisted as X's model and cloned into the NEXT
    //      /clear's fresh session → "API Error: 400 Unsupported model".
    // Resume must resolve the SHORT id back to the configured FULL id.
    const FULL = 'anthropic/claude-sonnet-4-20250514'
    const SHORT = 'claude-sonnet-4-20250514'

    const info = await sm.create({ cwd: TEST_CWD, model: FULL })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.clear(info.id)
    expect(store.get(info.id)).toBeUndefined() // X left the store

    // The on-disk transcript records the SHORT model id in assistant frames.
    const readPage = vi.spyOn(
      sm as unknown as { readProviderHistoryPage: (provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => Promise<unknown> },
      'readProviderHistoryPage',
    ).mockResolvedValue({
      messages: [{ type: 'assistant', message: { model: SHORT, content: 'hi' } }],
      totalCount: 1,
      startIndex: 0,
      hasMore: false,
    })

    const resumed = await sm.resume(info.id, { allowAdopt: true })
    readPage.mockRestore()

    expect(resumed.id).toBe(info.id)
    // The resumed Query must be spawned with the FULL configured id, not the
    // SHORT transcript id the gateway rejects.
    expect(mockHandles[mockHandles.length - 1].options.model).toBe(FULL)
    // Persisted meta must carry the FULL id so the next /clear inherits it.
    expect(store.get(info.id)?.model).toBe(FULL)
  })

  it('resume() caps a claude seed page at historyCap — the subagent budget is native-only', async () => {
    // The wider seed page exists to stop sidechain lines crowding main-thread
    // messages out of a NATIVE log's page tail. A claude page has no
    // sidechain lines, so widening it only changes where the page starts —
    // and a CLI-adopted session with no persisted model resolves its resume
    // model from the page's FIRST assistant frame, so a page that reaches
    // back before a mid-session model switch resumes on the older model.
    const capped = new SessionManager({ store, historyCap: 7, subagentHistoryCap: 3 })
    try {
      const info = await capped.create({ cwd: TEST_CWD })
      capped.send(info.id, 'hi')
      mockHandles[mockHandles.length - 1].emit({ type: 'result', session_id: info.id })
      await tick()
      await capped.unload(info.id)

      const readPage = vi.spyOn(
        capped as unknown as { readProviderHistoryPage: (provider: unknown, id: string, opts: { limit: number }) => Promise<unknown> },
        'readProviderHistoryPage',
      ).mockResolvedValue({ messages: [], totalCount: 0, startIndex: 0, hasMore: false })

      try {
        await capped.resume(info.id)

        // Assert while the spy is still installed: mockRestore() clears the
        // recorded calls.
        const limits = readPage.mock.calls
          .filter(([, id]) => id === info.id)
          .map(([, , opts]) => opts.limit)
        expect(limits.length).toBeGreaterThan(0)
        // 7, not 7 + 3: the native budget must not leak into the claude arm.
        expect(limits.every((limit) => limit === 7)).toBe(true)
        expect(readPage).toHaveBeenCalledWith('claude', info.id, { limit: 7 })
      } finally {
        readPage.mockRestore()
      }
    } finally {
      await capped.shutdown()
    }
  })

  it('resume() heals a persisted SHORT model id back to the configured FULL id', async () => {
    // A session whose persisted meta already carries the SHORT id (e.g. the
    // corrupted 7142f1c8 entry) must be healed to the FULL id on resume — the
    // fix must not only stop NEW corruption, it must repair existing entries.
    const FULL = 'anthropic/claude-sonnet-4-20250514'
    const SHORT = 'claude-sonnet-4-20250514'

    const info = await sm.create({ cwd: TEST_CWD, model: SHORT })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.unload(info.id)
    expect(store.get(info.id)?.model).toBe(SHORT) // corrupted, persisted as-is

    await sm.resume(info.id)
    expect(mockHandles[mockHandles.length - 1].options.model).toBe(FULL)
    expect(store.get(info.id)?.model).toBe(FULL)
  })

  it('clear() does not broadcast session-cleared (Y has no pre-clear content to hide)', async () => {
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    await tick()

    const spy = vi.spyOn(sm, 'broadcastSessionCleared')
    await sm.clear(info.id)
    // clear() must not emit session-cleared; the only remaining producer is
    // the SDK's own in-band `cleared` control event (forwarded in ws.ts),
    // which the mock never fires.
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('clear() carries per-session UI prefs and first-party pins onto Y', async () => {
    // Y has a NEW id, so spawn's persisted-meta fallback can't see X's
    // values — clear() must pass them as the explicit `prefs` arg or every
    // override silently reverts to the global default (and writeStore()
    // then clobbers the on-disk value).
    const info = await sm.create({})
    await sm.setPrefs(info.id, {
      showPinnedUserMessage: false,
      autoRecap: false,
      toolGroupCards: false,
      autoExpandRunningGroups: false,
    })
    await sm.setFirstPartyTool(info.id, 'git-tools', false)

    const next = await sm.clear(info.id)

    expect(next.showPinnedUserMessage).toBe(false)
    expect(next.autoRecap).toBe(false)
    expect(next.toolGroupCards).toBe(false)
    expect(next.autoExpandRunningGroups).toBe(false)
    expect(next.firstPartyTools?.['git-tools']).toBe(false)
    // Persisted too, so the next resume/fork of Y keeps them.
    const meta = store.get(next.id)
    expect(meta?.autoExpandRunningGroups).toBe(false)
    expect(meta?.toolGroupCards).toBe(false)
    expect(meta?.firstPartyTools?.['git-tools']).toBe(false)
  })

  it('clear() carries the plugin subset onto Y (a narrowed subset must not widen)', async () => {
    // `undefined` = all enabled, `[]` = none — a dropped subset silently
    // widens the session to every globally-enabled plugin.
    const info = await sm.create({ enabledPlugins: [] } as Parameters<SessionManager['create']>[0])
    expect(info.enabledPlugins).toEqual([])

    const next = await sm.clear(info.id)
    expect(next.enabledPlugins).toEqual([])
    expect(store.get(next.id)?.enabledPlugins).toEqual([])
  })

  it('clear() of an all-default session passes no prefs arg (fallback stays live)', async () => {
    // An empty prefs OBJECT would shadow spawn's `prefs?.field ?? meta?.field`
    // fallback for a future same-id caller; all-undefined must collapse.
    const info = await sm.create({})
    const spawnSpy = vi.spyOn(
      sm as unknown as { spawn: (...args: unknown[]) => unknown },
      'spawn',
    )
    await sm.clear(info.id)
    // args: [id, opts, env, seed, skillOverride, prefs, ...]
    const prefsArg = spawnSpy.mock.calls[0]![5]
    expect(prefsArg).toBeUndefined()
    spawnSpy.mockRestore()
  })

  it('clear() resets stale working state from the interrupted turn', async () => {
    const info = await sm.create({})
    await sm.send(info.id, 'busy')
    expect(sm.get(info.id).working).toBe(true)

    const next = await sm.clear(info.id)

    // X is removed from the sidebar (not dormant); Y is a fresh idle session.
    expect(sm.list().find((s) => s.id === info.id)).toBeUndefined()
    expect(sm.get(next.id).working).toBe(false)
    expect(sm.get(next.id).phase).toBe('idle')
  })

  it('clear() drops hook run records on the fresh session', async () => {
    const info = await sm.create({})
    // Seed two hook runs before the clear.
    sm.recordHookRun(info.id, {
      kind: 'completed',
      run: {
        id: 'h1', hookId: 'h1', hookName: 'audit', event: 'Stop', status: 'success',
        startedAt: Date.now(), updatedAt: Date.now(),
      },
    })
    sm.recordHookRun(info.id, {
      kind: 'completed',
      run: {
        id: 'h2', hookId: 'h2', hookName: 'lint', event: 'PostToolUse', status: 'error',
        startedAt: Date.now(), updatedAt: Date.now(),
      },
    })
    expect(sm.subscribeHookRuns(info.id)!.snapshot).toHaveLength(2)

    const next = await sm.clear(info.id)

    // Hook history lived on X (now unloaded); Y starts with an empty log.
    expect(sm.subscribeHookRuns(next.id)!.snapshot).toHaveLength(0)
  })

  it('clear() preserves the session skill override on the fresh session', async () => {
    // Regression: clear() must forward X.skillOverride to spawn() (5th arg,
    // same as fork()) or Y silently falls back to the global — possibly
    // permissive — policy, losing a pinned restrictive override.
    const info = await sm.create({})
    await sm.setSkillOverride(info.id, { kind: 'disabled' })
    expect(sm.get(info.id).skillOverride).toEqual({ kind: 'disabled' })

    const next = await sm.clear(info.id)

    // Y inherits the pinned override; the SDK also sees it applied via the
    // spawn-time skill policy (applySkillPolicyToOptions), not just the flag
    // layer. mockHandles[1] is Y's handle.
    expect(sm.get(next.id).skillOverride).toEqual({ kind: 'disabled' })
    // 'disabled' projects to an empty Options.skills (every skill forced off).
    expect(mockHandles[1].options.skills).toEqual([])
  })

  it('clear() leaves X runnable when spawn() of Y throws (no orphaned tab)', async () => {
    // Regression: clear() used to unload X BEFORE spawning Y, so a spawn
    // throw orphaned the tab (X gone, Y never registered). Now Y is spawned
    // first; on throw X stays live and runnable, clearing is reset.
    const info = await sm.create({})
    // Stub the first spawn() call (Y) to throw synchronously. spawn is private
    // but the internal this.spawn dispatches through the instance method, so a
    // spy intercepts it. X must survive untouched.
    const spawnSpy = vi
      .spyOn(sm as unknown as { spawn: (...a: unknown[]) => unknown }, 'spawn')
      .mockImplementationOnce(() => {
        throw new Error('spawn boom')
      })
    await expect(sm.clear(info.id)).rejects.toThrow('spawn boom')
    spawnSpy.mockRestore()
    // X is still live, still runnable, no longer mid-clear.
    const x = sm.get(info.id)
    expect(x.id).toBe(info.id)
    expect((x as { clearing?: boolean }).clearing).toBeFalsy()
    // No fresh session was registered.
    expect(mockHandles).toHaveLength(1)
    // A new turn still works on X.
    await sm.send(info.id, 'still here')
    expect(sm.get(info.id).working).toBe(true)
  })

  it('clear() does not leave lastTurnAt on the fresh session (no spurious "No messages yet" recap)', async () => {
    // Regression: the recap auto-hook gates on `lastTurnAt`. If clear()
    // left lastTurnAt set on the fresh Y while Y's history ring is empty,
    // the hook would fire requestGenerate on empty history and pop up
    // "No messages yet." Y must start with lastTurnAt undefined.
    const info = await sm.create({})
    // Complete a real turn so X.lastTurnAt is stamped + history non-empty.
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    expect(sm.get(info.id).lastTurnAt).toBeDefined()

    const next = await sm.clear(info.id)

    // Y is fresh: lastTurnAt MUST be undefined, and no recap synthesized.
    expect(sm.get(next.id).lastTurnAt).toBeUndefined()
    expect(sm.get(next.id).recap).toBeUndefined()
  })

  it('clear() on a Side Chat still produces a Side Chat Y (parentId inherited); X is removed', async () => {
    // Side Chats can't be /clear'd from the UI (their composer bypasses
    // local-command processing), so this path is defensive — but clear()
    // still handles parentId sessions: Y inherits parentId + the Side Chat
    // boundary prompt, and X is removed from the store just like a regular
    // session (transcript kept for resume).
    const parent = await sm.create({ cwd: TEST_CWD })
    const side = await sm.createSideChat(parent.id)
    expect(side.parentId).toBe(parent.id)

    const next = await sm.clear(side.id)

    // Y is a fresh session under a new id, still a Side Chat (parentId carried).
    expect(next.id).not.toBe(side.id)
    expect(next.parentId).toBe(parent.id)
    // X is removed from the store (unified with regular sessions).
    expect(store.get(side.id)).toBeUndefined()
    expect(sm.list().find((s) => s.id === side.id)).toBeUndefined()
  })

  it('clear(id, { seedText }) seeds Y with a compact boundary + synthetic summary', async () => {
    const info = await sm.create({})
    // Assistant frame + result closes the turn: a bare assistant emit leaves
    // pendingTurns=1 (the doClear seeded-clear guard would rightly 409 on a
    // 'working' session), while the real /handoff path only ever reaches the
    // seeded clear from an idle session.
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    expect(sm.getHistory(info.id)!.length).toBeGreaterThanOrEqual(1)

    const next = await sm.clear(info.id, { seedText: 'HAND-OFF SUMMARY', handoff: true })

    // Y's ring holds exactly [boundary, summary] — nothing else.
    const history = sm.getHistory(next.id)!
    expect(history).toHaveLength(2)
    // [0] is the client-facing divider (never sent to the SDK). trigger is
    // 'manual' + the app-level `handoff` flag — a user-invoked /handoff; the
    // flag lets the client render the divider with its own identity instead
    // of the CLI-compact copy.
    const boundary = history[0] as { type: string; subtype: string; handoff?: boolean; compact_metadata: { trigger: string } }
    expect(boundary.type).toBe('system')
    expect(boundary.subtype).toBe('compact_boundary')
    expect(boundary.compact_metadata.trigger).toBe('manual')
    expect(boundary.handoff).toBe(true)
    // [1] is the user-role summary carrying the hand-off text.
    const seed = history[1] as { type: string; message: { content: string }; isSynthetic: boolean; isCompactSummary?: boolean; shouldQuery: boolean }
    expect(seed.type).toBe('user')
    expect(seed.message.content).toBe('HAND-OFF SUMMARY')
    expect(seed.isSynthetic).toBe(true)
    expect(seed.isCompactSummary).toBe(true)
    expect(seed.shouldQuery).toBe(false)
    // The seed must not bump Y into a turn.
    expect(sm.get(next.id).working).toBe(false)
    expect(sm.get(next.id).phase).toBe('idle')
    // The SDK received the seed through the input pushable (raw push) exactly
    // once, and with shouldQuery:false so it never triggers an assistant turn.
    const seedConsumed = mockHandles[1].consumed.find(
      (m) => (m as { isSynthetic?: boolean }).isSynthetic === true,
    )
    expect(seedConsumed).toBeDefined()
    expect((seedConsumed as { shouldQuery: boolean }).shouldQuery).toBe(false)
    expect(mockHandles[1].consumed.filter((m) => (m as { isSynthetic?: boolean }).isSynthetic === true)).toHaveLength(1)
  })

  it('clear(id, { seedText }) without handoff keeps the pre-handoff boundary shape (idle-compact plugin path)', async () => {
    // seedCompactSummary also serves SessionManager.compact()'s OTHER caller —
    // the idle-compact plugin's host API, an AUTOMATIC compaction. Its card
    // must keep the pre-/handoff shape: trigger 'auto', no app-level handoff
    // flag — otherwise an automatic compaction renders as a user-invoked
    // "Handoff" card.
    const info = await sm.create({})
    const next = await sm.clear(info.id, { seedText: 'AUTO SUMMARY' })
    const boundary = (sm.getHistory(next.id)!)[0] as { handoff?: boolean; compact_metadata: { trigger: string } }
    expect(boundary.compact_metadata.trigger).toBe('auto')
    expect(boundary.handoff).toBeUndefined()
  })

  it('compact() re-guards the phase after the summarize await (activity raced the window)', async () => {
    // The send gate (requireSendable) rejects user input during the handoff
    // summarize window, but CLI-driven activity can still flip the phase
    // mid-await — an unaccounted main-thread assistant frame stamps the
    // session working. Without the post-await re-check doClear would drain
    // that turn and lose it in the X→Y swap; the 409 turns the race into a
    // loud retryable error and X survives. summarizeForCompact is held open
    // (mockImplementationOnce overrides beforeEach's immediate
    // mockResolvedValue) so the frame genuinely lands mid-summarize.
    let release!: (v: string) => void
    vi.mocked(summarizeForCompact).mockImplementationOnce(
      () => new Promise<string>((resolve) => { release = resolve }),
    )
    const info = await sm.create({})

    const pending = sm.compact(info.id, { handoff: true })
    await vi.waitFor(() => expect(summarizeForCompact).toHaveBeenCalledTimes(1))
    // CLI-driven continuation lands WHILE the summarize is still in flight.
    mockHandles[0].emit({ type: 'assistant', uuid: 'raced', message: { content: 'raced the window' } })
    await tick()
    release('SUMMARY')

    await expect(pending).rejects.toMatchObject({ status: 409 })
    // X was NOT cleared: the raced activity stays in the session, undrained.
    expect(sm.get(info.id)).toBeDefined()
    expect(store.get(info.id)).toBeDefined()
  })

  it('clear(id, { seedText }) does not leak the seed into Y persisted metadata', async () => {
    // R3: the boundary + summary are in-memory artifacts of the live ring —
    // never persisted into the store meta (they aren't in the CLI-owned
    // jsonl either). After a restart the divider is absent from the UI but the
    // summary text remains inside the SDK's transcript. Guard against the
    // seed being persisted as a meta field here.
    const info = await sm.create({})
    await tick()
    const next = await sm.clear(info.id, { seedText: 'HAND-OFF SUMMARY' })
    const meta = store.get(next.id)
    expect(meta).toBeDefined()
    expect(JSON.stringify(meta)).not.toContain('HAND-OFF SUMMARY')
  })

  it("compact() keeps X's title on the continuation session Y (plain /clear drops it)", async () => {
    const info = await sm.create({ title: 'My Title' })
    expect(info.title).toBe('My Title')

    const next = await sm.compact(info.id)

    // Compact is a CONTINUATION of the same conversation, so Y keeps X's
    // title: the seeded summary suppresses the client's isFirstUserTurn
    // auto-title, so a compacted Y must stay labelled. (The plain /clear
    // path — no seedText — drops the title; covered by the test above.)
    expect(next.id).not.toBe(info.id)
    expect(next.title).toBe('My Title')
    expect(store.get(next.id)?.title).toBe('My Title')
  })

  it('compact() refuses unknown / working / terminated sessions', async () => {
    // Unknown → 404.
    await expect(sm.compact('ghost')).rejects.toMatchObject({ status: 404 })

    // Working → 409.
    const info = await sm.create({})
    await sm.send(info.id, 'busy')
    expect(sm.get(info.id).phase).toBe('working')
    await expect(sm.compact(info.id)).rejects.toMatchObject({ status: 409 })

    // Let the turn complete.
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    expect(sm.get(info.id).phase).toBe('idle')

    // Terminated → 410.
    mockHandles[0].finish()
    await tick()
    expect(sm.get(info.id).terminated).toBe(true)
    await expect(sm.compact(info.id)).rejects.toMatchObject({ status: 410 })
  })

  it('compact() refuses a slept (dormant) session with 404 (unloaded from the live map)', async () => {
    // unload() removes dormant sessions from the live map, so compact()'s
    // require() throws 404 before the phase guard. The 412 branch in compact()
    // is defensive parity with RecapManager for a hypothetical in-map-but-not-
    // running session — not reachable through the public API today.
    const info = await sm.create({})
    await sm.sleep(info.id)
    // unload removed it from the live map (listActivity only sees live
    // sessions); get() still resolves it from the store as a dormant meta.
    expect(sm.listActivity().find((a) => a.sessionId === info.id)).toBeUndefined()
    await expect(sm.compact(info.id)).rejects.toMatchObject({ status: 404 })
  })

  it('compact() summarises an idle session and swaps to a fresh seeded session', async () => {
    vi.mocked(summarizeForCompact).mockResolvedValueOnce('HAND-OFF')
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    // A main-thread assistant frame while no turn is accounted now stamps the
    // session working (CLI-driven continuation detection); a real turn ALWAYS
    // ends with a result frame, so emit one to make the stream realistic and
    // the session idle again.
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    expect(sm.getHistory(info.id)!).toHaveLength(2)

    const next = await sm.compact(info.id)

    expect(vi.mocked(summarizeForCompact)).toHaveBeenCalledTimes(1)
    // X is removed (not left dormant), Y is fresh under a new id.
    expect(next.id).not.toBe(info.id)
    expect(sm.list().find((s) => s.id === info.id)).toBeUndefined()
    expect(mockHandles).toHaveLength(2)
    // Y is seeded with the boundary + hand-off summary, and is idle.
    const history = sm.getHistory(next.id)!
    expect(history).toHaveLength(2)
    expect((history[0] as { subtype: string }).subtype).toBe('compact_boundary')
    const seed = history[1] as { message: { content: string }; shouldQuery: boolean }
    expect(seed.message.content).toBe('HAND-OFF')
    expect(seed.shouldQuery).toBe(false)
    expect(sm.get(next.id).phase).toBe('idle')
  })

  it('compact({handoff}) gives the summariser the long interactive deadline', async () => {
    // The /handoff client POST waits past the default HTTP timeout for this
    // leg, so a long conversation on a slow aux model gets minutes — not the
    // auxiliary caller's 30s default.
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    try {
      vi.mocked(summarizeForCompact).mockResolvedValueOnce('HAND-OFF')
      const info = await sm.create({})
      mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
      mockHandles[0].emit({ type: 'result', session_id: info.id })
      await tick()
      await sm.compact(info.id, { handoff: true })
      expect(timeoutSpy.mock.calls.some(([, ms]) => ms === COMPACT_SUMMARY_TIMEOUT_MS)).toBe(true)
      expect(vi.mocked(summarizeForCompact).mock.calls[0][2]?.signal).toBeInstanceOf(AbortSignal)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('the handoff deadline timer aborts the summarize with a 504', async () => {
    // Pins the timer CALLBACK's behavior (abort reason → 504), not just its
    // scheduling: the mock wires the signal the way the real fetch does.
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    try {
      vi.mocked(summarizeForCompact).mockImplementationOnce((_msgs, _target, o) =>
        new Promise<string>((_, reject) => {
          o?.signal?.addEventListener('abort', () => reject(o.signal!.reason))
        }),
      )
      const info = await sm.create({})
      mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
      mockHandles[0].emit({ type: 'result', session_id: info.id })
      await tick()
      const pending = sm.compact(info.id, { handoff: true })
      await vi.waitFor(() => expect(summarizeForCompact).toHaveBeenCalledTimes(1))
      const deadlineCall = timeoutSpy.mock.calls.find(([, ms]) => ms === COMPACT_SUMMARY_TIMEOUT_MS)
      expect(deadlineCall).toBeDefined()
      // Fire the deadline callback now instead of waiting ten minutes.
      ;(deadlineCall![0] as () => void)()
      await expect(pending).rejects.toMatchObject({
        status: 504,
        message: 'handoff summary timed out after 10 minutes',
      })
      expect(sm.get(info.id).phase).toBe('idle')
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('compact({handoff}) marks the session working during summarize and rejects sends', async () => {
    // The busy marker closes the race window: input arriving mid-summarize
    // 409s early instead of being drained (or 409ing the seeded clear after
    // the full aux round-trip).
    let releaseSummary!: (summary: string) => void
    vi.mocked(summarizeForCompact).mockImplementationOnce(
      () => new Promise<string>((resolve) => { releaseSummary = resolve }),
    )
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()

    const pending = sm.compact(info.id, { handoff: true })
    await vi.waitFor(() => expect(summarizeForCompact).toHaveBeenCalledTimes(1))
    expect(sm.get(info.id).phase).toBe('working')
    await expect(sm.send(info.id, 'race')).rejects.toMatchObject({ status: 409 })

    releaseSummary('HAND-OFF')
    const next = await pending
    expect(next.id).not.toBe(info.id)
    expect(sm.get(next.id).phase).toBe('idle')
  })

  it('cancelHandoff aborts the summarize; the handoff rejects 409 and X survives', async () => {
    // The mock wires the caller signal the way the real fetch does: an abort
    // rejects with the signal's reason (the 409 the cancel endpoint carries).
    vi.mocked(summarizeForCompact).mockImplementationOnce((_msgs, _target, o) =>
      new Promise<string>((_, reject) => {
        o?.signal?.addEventListener('abort', () => reject(o.signal!.reason))
      }),
    )
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()

    const pending = sm.compact(info.id, { handoff: true })
    await vi.waitFor(() => expect(summarizeForCompact).toHaveBeenCalledTimes(1))
    expect(sm.cancelHandoff(info.id)).toBe(true)
    await expect(pending).rejects.toMatchObject({ status: 409, message: 'handoff cancelled' })

    // X is untouched: still live, idle, history intact, marker released.
    expect(sm.get(info.id).phase).toBe('idle')
    expect(sm.getHistory(info.id)!).toHaveLength(2)
    expect(sm.cancelHandoff(info.id)).toBe(false)
    await expect(sm.send(info.id, 'after cancel')).resolves.toMatchObject({
      message: { content: 'after cancel' },
    })
  })

  it('cancelHandoff is a no-op outside the handoff summarize window', async () => {
    const info = await sm.create({})
    // Nothing in flight.
    expect(sm.cancelHandoff(info.id)).toBe(false)
    // Plugin-style compact (no handoff flag) is not cancellable through it.
    let releaseSummary!: (summary: string) => void
    vi.mocked(summarizeForCompact).mockImplementationOnce(
      () => new Promise<string>((resolve) => { releaseSummary = resolve }),
    )
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    const pending = sm.compact(info.id)
    await vi.waitFor(() => expect(summarizeForCompact).toHaveBeenCalledTimes(1))
    expect(sm.cancelHandoff(info.id)).toBe(false)
    releaseSummary('HAND-OFF')
    const next = await pending
    // Past summarize (the clear/spawn tail finished): still a no-op.
    expect(sm.cancelHandoff(next.id)).toBe(false)
  })

  it('a failed handoff summarize releases the busy marker', async () => {
    vi.mocked(summarizeForCompact).mockRejectedValueOnce(new Error('aux unavailable'))
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await expect(sm.compact(info.id, { handoff: true })).rejects.toThrow('aux unavailable')
    expect(sm.get(info.id).phase).toBe('idle')
    await expect(sm.send(info.id, 'still sendable')).resolves.toMatchObject({
      message: { content: 'still sendable' },
    })
  })

  it('compact() without handoff (idle-compact plugin) keeps the aux default deadline', async () => {
    // The plugin's host RPC caps at 60s (CALL_HOST_TIMEOUT_MS); the long
    // interactive deadline must not leak into the automatic path.
    vi.mocked(summarizeForCompact).mockResolvedValueOnce('HAND-OFF')
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.compact(info.id)
    expect(vi.mocked(summarizeForCompact).mock.calls[0][2]?.signal).toBeUndefined()
  })

  it('compact() projects durable skill bodies after their raw user anchors without changing UI history', async () => {
    const info = await sm.create({})
    await sm.send(info.id, '/demo do this')
    const rawUuid = (sm.getHistory(info.id)![0] as { uuid: string }).uuid
    mockHandles[0].emit({
      type: 'user', uuid: 'subagent-frame', parent_tool_use_id: 'agent-1',
      message: { role: 'user', content: [{ type: 'text', text: 'SUBAGENT CONTEXT' }] },
    })
    mockHandles[0].emit({ type: 'result', uuid: 'turn-result', session_id: info.id })
    await tick()

    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getSkillCompactionEntries = () => [
      { afterUserUuid: rawUuid, body: 'DURABLE SKILL BODY' },
      { afterUserUuid: 'not-in-the-compaction-window', body: 'ORPHAN BODY' },
    ]
    const transcriptSpy = vi.spyOn(
      sm as unknown as { recordTranscriptFor: (sessionId: string, message: SDKMessage) => void },
      'recordTranscriptFor',
    )
    transcriptSpy.mockClear()
    const subscriber = sm.subscribe(info.id)
    const broadcasts: SDKMessage[] = []
    void (async () => { for await (const frame of subscriber.iterable) broadcasts.push(frame as SDKMessage) })()
    let releaseSummary!: (summary: string) => void
    vi.mocked(summarizeForCompact).mockImplementationOnce(
      () => new Promise<string>((resolve) => { releaseSummary = resolve }),
    )
    const pendingCompact = sm.compact(info.id)
    await vi.waitFor(() => expect(vi.mocked(summarizeForCompact)).toHaveBeenCalledTimes(1))
    await tick()

    try {
      const input = vi.mocked(summarizeForCompact).mock.calls[0][0]
      expect(input).toHaveLength(4)
      expect(input[0]).toMatchObject({ uuid: rawUuid, parent_tool_use_id: null })
      expect(input[1]).toMatchObject({
        type: 'user', parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: 'DURABLE SKILL BODY' }] },
      })
      expect(input[2]).toMatchObject({ uuid: 'subagent-frame', parent_tool_use_id: 'agent-1' })
      expect(input[3]).toMatchObject({ uuid: 'turn-result', type: 'result' })
      expect(JSON.stringify(input)).not.toContain('ORPHAN BODY')

      // The projection must stop at the summarizer input: neither real ring,
      // the live subscriber, nor transcript recording may see the hidden body.
      expect.soft(live.history).toHaveLength(2)
      expect.soft(live.subagentHistory).toHaveLength(1)
      expect.soft(JSON.stringify(live.history)).not.toContain('DURABLE SKILL BODY')
      expect.soft(JSON.stringify(live.subagentHistory)).not.toContain('DURABLE SKILL BODY')
      expect.soft(broadcasts).toEqual([])
      expect.soft(transcriptSpy).not.toHaveBeenCalled()

      releaseSummary('MOCK SUMMARY')
      await pendingCompact
    } finally {
      releaseSummary('MOCK SUMMARY')
      subscriber.unsubscribe()
      transcriptSpy.mockRestore()
    }
    expect(sm.getHistory(info.id)).toBeNull()
  })

  it('native auto-compact uses the same skill projection and keeps it out of the retained UI history', async () => {
    const info = await sm.create({})
    await sm.send(info.id, '/demo do this')
    const rawUuid = (sm.getHistory(info.id)![0] as { uuid: string }).uuid
    mockHandles[0].emit({
      type: 'user', uuid: 'auto-subagent-frame', parent_tool_use_id: 'agent-1',
      message: { role: 'user', content: [{ type: 'text', text: 'AUTO SUBAGENT CONTEXT' }] },
    })
    mockHandles[0].emit({ type: 'result', uuid: 'auto-turn-result', session_id: info.id })
    await tick()

    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getSkillCompactionEntries = () => [{ afterUserUuid: rawUuid, body: 'AUTO SKILL BODY' }]
    const compactInPlace = vi.fn(async () => {})
    live.handle.compactInPlace = compactInPlace
    live.lastContextUsage = {
      totalTokens: 90, maxTokens: 100, rawMaxTokens: 100, percentage: 90, model: 'test-model',
    }

    const transcriptSpy = vi.spyOn(
      sm as unknown as { recordTranscriptFor: (sessionId: string, message: SDKMessage) => void },
      'recordTranscriptFor',
    )
    transcriptSpy.mockClear()
    const subscriber = sm.subscribe(info.id)
    const broadcasts: SDKMessage[] = []
    void (async () => { for await (const frame of subscriber.iterable) broadcasts.push(frame as SDKMessage) })()
    let releaseSummary!: (summary: string) => void
    vi.mocked(summarizeForCompact).mockImplementationOnce(
      () => new Promise<string>((resolve) => { releaseSummary = resolve }),
    )
    const pendingCompact = (sm as unknown as { maybeAutoCompact(session: Session): Promise<void> })
      .maybeAutoCompact(live)
    await vi.waitFor(() => expect(vi.mocked(summarizeForCompact)).toHaveBeenCalledTimes(1))
    await tick()

    try {
      const input = vi.mocked(summarizeForCompact).mock.calls[0][0]
      expect(input).toHaveLength(4)
      expect(input[0]).toMatchObject({ uuid: rawUuid })
      expect(input[1]).toMatchObject({
        type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'AUTO SKILL BODY' }] },
      })
      expect(input[2]).toMatchObject({ uuid: 'auto-subagent-frame', parent_tool_use_id: 'agent-1' })
      expect(input[3]).toMatchObject({ uuid: 'auto-turn-result', type: 'result' })

      // Inspect before the provider call: projection must not append the hidden
      // body to the rings or broadcast it (the rings are retained by compact).
      expect.soft(live.history).toHaveLength(2)
      expect.soft(live.subagentHistory).toHaveLength(1)
      expect.soft(JSON.stringify(live.history)).not.toContain('AUTO SKILL BODY')
      expect.soft(JSON.stringify(live.subagentHistory)).not.toContain('AUTO SKILL BODY')
      expect.soft(broadcasts).toEqual([])
      expect.soft(transcriptSpy).not.toHaveBeenCalled()
      expect.soft(compactInPlace).not.toHaveBeenCalled()

      releaseSummary('MOCK SUMMARY')
      await pendingCompact
    } finally {
      releaseSummary('MOCK SUMMARY')
      subscriber.unsubscribe()
      transcriptSpy.mockRestore()
    }

    expect(compactInPlace).toHaveBeenCalledWith('MOCK SUMMARY', {
      uuid: expect.any(String), timestamp: expect.any(String), summaryUuid: expect.any(String), trigger: 'auto',
    })
    // Append, not replacement: the original turn (and the subagent frame)
    // survive above the marker, and the hidden skill body stays out of the
    // retained UI history (getHistory is the merged main+subagent view).
    const retainedHistory = sm.getHistory(info.id)!
    expect(retainedHistory).toHaveLength(5)
    expect((retainedHistory[0] as { uuid: string }).uuid).toBe(rawUuid)
    expect(JSON.stringify(retainedHistory)).not.toContain('AUTO SKILL BODY')
  })

  describe('native auto-compact pressure and pre-dispatch checks', () => {
    const liveSession = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const callAutoCompact = (
      session: Session,
      pressure?: {
        totalTokens: number
        maxTokens: number
        model: string
        autoCompactThreshold?: number
      } | null,
    ) => (sm as unknown as {
      maybeAutoCompact(
        session: Session,
        pressure?: {
          totalTokens: number
          maxTokens: number
          model: string
          autoCompactThreshold?: number
        } | null,
      ): Promise<void>
    }).maybeAutoCompact(session, pressure)
    const cachedUsage = (overrides: Partial<Session['lastContextUsage']> = {}) => ({
      totalTokens: 90,
      maxTokens: 100,
      rawMaxTokens: 100,
      percentage: 90,
      model: 'test-model',
      ...overrides,
    })

    it('skips compact when the provider confirms threshold zero', async () => {
      const info = await sm.create({})
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      live.lastContextUsage = cachedUsage({ autoCompactThreshold: 0 })

      await callAutoCompact(live)

      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
      expect(summarizeForCompact).not.toHaveBeenCalled()
    })

    it('skips compact when the transcript holder is degraded (fence lifts only via Retry)', async () => {
      const info = await sm.create({})
      await sm.getTranscriptWindow(info.id) // create the holder
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      live.lastContextUsage = cachedUsage({ autoCompactThreshold: 100 })
      ;(sm as unknown as { transcriptStores: Map<string, { degraded: boolean }> })
        .transcriptStores.get(info.id)!.degraded = true
      // Pressure that WOULD fire (90/100 over a 50 threshold) — the degraded
      // fence must block the in-place compact (which deletes sidecars).
      await callAutoCompact(live, { totalTokens: 90, maxTokens: 100, model: 'test-model', autoCompactThreshold: 50 })
      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
    })

    it('native compact appends to the KEPT sidecar — no reset batch, no journal, generation unchanged', async () => {
      const info = await sm.create({ cwd: dir })
      await sm.send(info.id, 'seed turn')
      const h = mockHandles.at(-1)!
      h.emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
      h.emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const prevGen = sm.transcriptHead(info.id)!.generation
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      await callAutoCompact(live, { totalTokens: 90, maxTokens: 100, model: 'test-model', autoCompactThreshold: 50 })
      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      // The seq sidecar is KEPT and appended (no deletion, no reset batch):
      // the boundary + summary seq-assign onto the same space as the seed turn.
      const sidecarFile = join(dir, 'transcripts', `${info.id}.ndjson`)
      // The sidecar append is fire-and-forget (a serial promise queue onto a
      // file handle), so under parallel test load the seed turn's file may
      // not have landed by the time compact resolves — wait for existence
      // the same way the row-count check below waits for the rows.
      expect(await waitFor(() => existsSync(sidecarFile))).toBe(true)
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, info.id).load()).filter((r) => typeof r.seq === 'number').length === 5,
      )).toBe(true)
      const rows = await new TranscriptSidecar(dir, info.id).load()
      expect(rows.some((r) => r.batchType === 'reset')).toBe(false)
      // Generation unchanged; no journal prepared — compact is an append, not
      // a reset producer (legacy compact-reset journals are recovery-only).
      expect(sm.transcriptHead(info.id)!.generation).toBe(prevGen)
      const journal = (sm as unknown as { journalFor(id: string): ResetJournal }).journalFor(info.id)
      await journal.ready
      expect(journal.latest).toBeNull()
      expect(journal.clearEpoch).toBe(0)
    })

    it('no session-cleared after compact — append keeps the client transcript floor', async () => {
      const info = await sm.create({ cwd: dir })
      await sm.send(info.id, 'seed turn')
      const h = mockHandles.at(-1)!
      h.emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
      h.emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const prevGen = sm.transcriptHead(info.id)!.generation
      const frames: Array<{ kind?: string; clearedGeneration?: number }> = []
      const sub = sm.subscribeSessionCleared(info.id)
      void (async () => { for await (const f of sub!.iterable) frames.push(f as { kind?: string; clearedGeneration?: number }) })()
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      await callAutoCompact(live, { totalTokens: 90, maxTokens: 100, model: 'test-model', autoCompactThreshold: 50 })
      await tick()
      // No universe reset: the client keeps its transcript (no cleared floor),
      // and the marker frames arrive as ordinary live appends.
      expect(frames).toEqual([])
      expect(sm.transcriptHead(info.id)!.generation).toBe(prevGen)
      sub!.unsubscribe()
    })

    it('C2: committed journal + MISSING reset batch (failed batch write) — restart writes the batch, no pre-compact republish', async () => {
      const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: TEST_CWD })
        mockHandles.at(-1)!.emit({ type: 'assistant', uuid: 'OLD', parent_tool_use_id: null, message: { id: 'mOLD', role: 'assistant', content: [{ type: 'text', text: 'pre-compact' }] } })
        expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
        // Journal COMMITTED at gen 1 but the sidecar has NO reset batch (the
        // batch write failed after the journal commit persisted).
        const journal = (sm as unknown as { journalFor(id: string): ResetJournal }).journalFor(info.id)
        await journal.prepare({ generation: 1, reason: 'compact', seedBoundaryUuid: 'b' })
        await journal.commit(1)
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, [
          JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'b', compact_metadata: { trigger: 'auto', pre_tokens: 10 } }),
          JSON.stringify({ type: 'user', uuid: 's', isCompactSummary: true, message: { role: 'user', content: 'summary' } }),
        ].join('\n') + '\n')
        await sm.shutdown()
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(info.id)
          expect(win.generation).toBe(1)
          const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
          expect(uuids).not.toContain('OLD')
          expect(uuids).toContain('b')
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    })

    it('I5: prepared journal + NO provider floor — restart undoes, keeps the old projection', async () => {
      const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: TEST_CWD })
        mockHandles.at(-1)!.emit({ type: 'assistant', uuid: 'OLD', parent_tool_use_id: null, message: { id: 'mOLD', role: 'assistant', content: [{ type: 'text', text: 'kept' }] } })
        expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
        const journal = (sm as unknown as { journalFor(id: string): ResetJournal }).journalFor(info.id)
        await journal.prepare({ generation: 1, reason: 'compact', seedBoundaryUuid: 'b' })
        // Provider did NOT compact: no boundary 'b' in the log.
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, JSON.stringify({ type: 'assistant', uuid: 'OLD', message: { id: 'mOLD', role: 'assistant', content: [{ type: 'text', text: 'kept' }] } }) + '\n')
        await sm.shutdown()
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(info.id)
          expect(win.generation).toBe(0)
          expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toContain('OLD')
          const j2 = (sm2 as unknown as { journalFor(id: string): ResetJournal }).journalFor(info.id)
          await j2.ready
          expect(j2.latest).toBeNull()
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    })

    it('I5: happy-path compact survives a reload — fresh manager projects the RETAINED history + marker from the kept sidecar', async () => {
      const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: dir })
        const sent = await sm.send(info.id, 'seed turn')
        const h = mockHandles.at(-1)!
        h.emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
        h.emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
        expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
        const live = liveSession(info.id)
        live.handle.compactInPlace = vi.fn(async () => {})
        await callAutoCompact(live, { totalTokens: 90, maxTokens: 100, model: 'test-model', autoCompactThreshold: 50 })
        const genAfter = sm.transcriptHead(info.id)!.generation
        // The real native compactInPlace appends its marker to the provider
        // log WITHOUT dropping the prior history; the mock no-op does not, so
        // simulate that evidence here: the full retained transcript + marker.
        const boundaryUuid = (live.history.find((m) => m.type === 'system' && m.subtype === 'compact_boundary') as { uuid: string }).uuid
        const summaryUuid = (live.history.find((m) => (m as { isCompactSummary?: boolean }).isCompactSummary === true) as { uuid: string }).uuid
        const jsonlPath = join(dir, 'projects', encodeCwd(dir), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, [
          JSON.stringify({ type: 'user', uuid: sent.uuid, parent_tool_use_id: null, message: { role: 'user', content: 'seed turn' } }),
          JSON.stringify({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
          JSON.stringify({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id }),
          JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: boundaryUuid, compact_metadata: { trigger: 'auto', pre_tokens: 90 } }),
          JSON.stringify({ type: 'user', uuid: summaryUuid, isCompactSummary: true, message: { role: 'user', content: 'MOCK SUMMARY' } }),
        ].join('\n') + '\n')
        await sm.shutdown()
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(info.id)
          expect(win.generation).toBe(genAfter)
          const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
          // Retained universe: the pre-compact seed turn AND the marker pair,
          // each exactly once (the summary identity dedupes live vs disk).
          expect(uuids).toContain(sent.uuid)
          expect(uuids).toContain('a1')
          expect(uuids).toContain('r1')
          expect(uuids.filter((u) => u === boundaryUuid)).toHaveLength(1)
          expect(uuids.filter((u) => u === summaryUuid)).toHaveLength(1)
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    })

    it('compact append leaves clearEpoch + lastFullResetGeneration untouched (no reset epoch)', async () => {
      const info = await sm.create({ cwd: dir })
      await sm.send(info.id, 'seed turn')
      const h = mockHandles.at(-1)!
      h.emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
      h.emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const prevGen = sm.transcriptHead(info.id)!.generation
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      await callAutoCompact(live, { totalTokens: 90, maxTokens: 100, model: 'test-model', autoCompactThreshold: 50 })
      expect(sm.transcriptHead(info.id)!.generation).toBe(prevGen)
      const epochs = sm.transcriptEpochs(info.id)
      expect(epochs.clearEpoch).toBe(0)
      expect(epochs.lastFullResetGeneration).toBeUndefined()
      expect(epochs.rebaseEpoch).toBe(0)
    })

    it('crash after provider compact before reset commit: restart completes reset, no pre-clear republish', async () => {
      const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: TEST_CWD })
        mockHandles.at(-1)!.emit({ type: 'assistant', uuid: 'OLD', parent_tool_use_id: null, message: { id: 'mOLD', role: 'assistant', content: [{ type: 'text', text: 'pre-compact' }] } })
        expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
        // Simulate the crash window: journal PREPARED (gen 1), provider log
        // compacted (boundary 'b' present), but NO reset batch in the sidecar.
        const journal = (sm as unknown as { journalFor(id: string): ResetJournal }).journalFor(info.id)
        await journal.prepare({ generation: 1, reason: 'compact', seedBoundaryUuid: 'b' })
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, [
          JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'b', compact_metadata: { trigger: 'auto', pre_tokens: 10 } }),
          JSON.stringify({ type: 'user', uuid: 's', isCompactSummary: true, message: { role: 'user', content: 'summary' } }),
        ].join('\n') + '\n')
        await sm.shutdown()
        // Restart: a fresh manager must complete the interrupted reset.
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(info.id)
          expect(win.generation).toBe(1)
          const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
          expect(uuids).not.toContain('OLD') // pre-compact content not republished
          expect(uuids).toContain('b')
          const j2 = (sm2 as unknown as { journalFor(id: string): ResetJournal }).journalFor(info.id)
          await j2.ready
          expect(j2.latest?.state).toBe('committed')
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    })

    it('uses a positive provider threshold before the ratio fallback', async () => {
      const info = await sm.create({})
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      // Ratio would fire at 80, but the provider's 100 threshold has not fired.
      live.lastContextUsage = cachedUsage({ autoCompactThreshold: 100 })

      await callAutoCompact(live)

      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
    })

    it('consumes the provider threshold without a pin prefix', async () => {
      const info = await sm.create({ settings: { autoCompactWindow: 80 } } as unknown as Parameters<typeof sm.create>[0])
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      // Provider reports 100; totalTokens 90 < 100 → no compaction, even though the
      // spawn pin is 80 (the manager no longer treats the pin as a threshold).
      live.lastContextUsage = cachedUsage({ autoCompactThreshold: 100 })

      await callAutoCompact(live)

      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
    })

    it('uses the ratio fallback only when the threshold is absent', async () => {
      const info = await sm.create({})
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      live.lastContextUsage = cachedUsage()

      await callAutoCompact(live)

      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
    })

    it('accepts raw over-window pressure instead of narrowing it through the cached UI snapshot', async () => {
      const info = await sm.create({})
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      live.lastContextUsage = cachedUsage({
        totalTokens: 300_000,
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
        percentage: 30,
        model: 'large',
        autoCompactThreshold: 800_000,
      })

      await callAutoCompact(live, {
        totalTokens: 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      })

      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      const boundary = live.history.find((message) =>
        message.type === 'system' && message.subtype === 'compact_boundary')
      expect(boundary).toMatchObject({ compact_metadata: { pre_tokens: 300_000 } })
    })

    async function nativeSendFixture(model = 'large') {
      captureNativeRequests(sm)
      const info = await sm.create({ provider: 'native', cwd: TEST_CWD, model })
      const live = liveSession(info.id)
      const enqueue = vi.spyOn(live.handle, 'enqueueUserMessage')
      return { info, live, enqueue }
    }

    it('compacts against current raw usage before an idle native send enqueues', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      live.lastContextUsage = cachedUsage({
        totalTokens: 100_000,
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
        percentage: 10,
        model: 'large',
        autoCompactThreshold: 800_000,
      })
      live.handle.getContextUsage = vi.fn(async () => ({
        totalTokens: 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      }))
      live.handle.compactInPlace = vi.fn(async () => {})

      await sm.send(info.id, 'down-switch')

      expect(live.handle.getContextUsage).toHaveBeenCalledTimes(1)
      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(vi.mocked(live.handle.compactInPlace).mock.invocationCallOrder[0])
        .toBeLessThan(enqueue.mock.invocationCallOrder[0])
    })

    it('runs the same precheck for sendContent and honors threshold zero', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      live.handle.getContextUsage = vi.fn(async () => ({
        totalTokens: 300_000,
        maxTokens: 16_000,
        model: 'small',
        autoCompactThreshold: 0,
      }))
      live.handle.compactInPlace = vi.fn(async () => {})

      await sm.sendContent(info.id, [{ type: 'text', text: 'no viable proactive threshold' }])

      expect(live.handle.getContextUsage).toHaveBeenCalledTimes(1)
      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
      expect(enqueue).toHaveBeenCalledTimes(1)
    })

    it.each(['working', 'queued'] as const)('does not start a usage precheck while %s', async (phase) => {
      const { info, live } = await nativeSendFixture()
      live.handle.getContextUsage = vi.fn(async () => ({
        totalTokens: 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      }))
      live.handle.compactInPlace = vi.fn(async () => {})
      if (phase === 'working') live.pendingTurns = 1
      else Object.defineProperty(live.handle, 'queueDepth', { configurable: true, value: 1 })

      await sm.send(info.id, phase)

      expect(live.handle.getContextUsage).not.toHaveBeenCalled()
      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
    })

    it('logs a summary failure and still enqueues the user message', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      live.handle.getContextUsage = vi.fn(async () => ({
        totalTokens: 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      }))
      live.handle.compactInPlace = vi.fn(async () => {})
      vi.mocked(summarizeForCompact).mockRejectedValueOnce(new Error('summary unavailable'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await expect(sm.send(info.id, 'still send')).resolves.toMatchObject({
          message: { content: 'still send' },
        })

        expect(enqueue).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls.some((args) =>
          args.join(' ').includes('auto-compact before send failed') &&
          args.join(' ').includes('summary unavailable'))).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })

    it('keeps the send-blocking auto-compact on the aux 30s default (no caller deadline)', async () => {
      // A user's send awaits this fail-open path; the long user-invoked
      // compact deadline must not leak into it and stall sends for minutes.
      const { info, live } = await nativeSendFixture()
      live.handle.getContextUsage = vi.fn(async () => ({
        totalTokens: 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      }))
      live.handle.compactInPlace = vi.fn(async () => {})

      await sm.send(info.id, 'trigger')

      expect(vi.mocked(summarizeForCompact).mock.calls[0][2]?.signal).toBeUndefined()
    })

    it('surfaces usage-control errors instead of treating them as compact failures', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      live.handle.getContextUsage = vi.fn(async () => { throw new Error('usage control unavailable') })
      live.handle.compactInPlace = vi.fn(async () => {})

      await expect(sm.send(info.id, 'must not dispatch')).rejects.toMatchObject({
        status: 502,
        message: 'context usage failed: usage control unavailable',
      })
      expect(enqueue).not.toHaveBeenCalled()
      expect(live.handle.compactInPlace).not.toHaveBeenCalled()
    })

    it('joins an in-flight post-turn compact before enqueue without summarizing twice', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      let compacted = false
      live.lastContextUsage = cachedUsage({
        totalTokens: 300_000,
        maxTokens: 200_000,
        rawMaxTokens: 200_000,
        percentage: 150,
        model: 'small',
        autoCompactThreshold: 160_000,
      })
      live.handle.getContextUsage = vi.fn(async () => ({
        totalTokens: compacted ? 0 : 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      }))
      live.handle.compactInPlace = vi.fn(async () => { compacted = true })
      let releaseSummary!: (summary: string) => void
      vi.mocked(summarizeForCompact).mockImplementationOnce(
        () => new Promise<string>((resolve) => { releaseSummary = resolve }),
      )
      const postTurn = callAutoCompact(live)
      await vi.waitFor(() => expect(summarizeForCompact).toHaveBeenCalledTimes(1))

      const pendingSend = sm.send(info.id, 'wait for compact')
      await tick()
      try {
        expect(enqueue).not.toHaveBeenCalled()
        expect(live.handle.getContextUsage).not.toHaveBeenCalled()
      } finally {
        releaseSummary('JOINED SUMMARY')
        await postTurn
        await pendingSend
      }

      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      expect(live.handle.getContextUsage).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(vi.mocked(live.handle.compactInPlace).mock.invocationCallOrder[0])
        .toBeLessThan(enqueue.mock.invocationCallOrder[0])
    })

    it('refetches usage when a post-turn compact starts and finishes during the usage await', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      let compacted = false
      live.lastContextUsage = cachedUsage({
        totalTokens: 300_000,
        maxTokens: 200_000,
        rawMaxTokens: 200_000,
        percentage: 150,
        model: 'small',
        autoCompactThreshold: 160_000,
      })
      let resolveFirstUsage!: (value: unknown) => void
      live.handle.getContextUsage = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstUsage = resolve }))
        .mockImplementation(async () => ({
          totalTokens: compacted ? 0 : 300_000,
          maxTokens: 200_000,
          model: 'small',
          autoCompactThreshold: 160_000,
        }))
      live.handle.compactInPlace = vi.fn(async () => { compacted = true })

      const pendingSend = sm.send(info.id, 'fresh pressure only')
      await vi.waitFor(() => expect(live.handle.getContextUsage).toHaveBeenCalledTimes(1))
      await callAutoCompact(live)
      expect(compacted).toBe(true)
      resolveFirstUsage({
        totalTokens: 300_000,
        maxTokens: 200_000,
        model: 'small',
        autoCompactThreshold: 160_000,
      })
      await pendingSend

      expect(live.handle.getContextUsage).toHaveBeenCalledTimes(2)
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(vi.mocked(live.handle.compactInPlace).mock.invocationCallOrder[0])
        .toBeLessThan(enqueue.mock.invocationCallOrder[0])
    })

    it('rechecks send currency after the usage await', async () => {
      const { info, live, enqueue } = await nativeSendFixture()
      let resolveUsage!: (value: unknown) => void
      live.handle.getContextUsage = vi.fn(() => new Promise((resolve) => { resolveUsage = resolve }))
      const pending = sm.send(info.id, 'cancel me')
      await vi.waitFor(() => expect(live.handle.getContextUsage).toHaveBeenCalledTimes(1))

      ;(sm as unknown as { cancelPendingSend(id: string, reason: 'interrupt'): void })
        .cancelPendingSend(info.id, 'interrupt')
      resolveUsage({
        totalTokens: 1,
        maxTokens: 200_000,
        model: 'large',
        autoCompactThreshold: 160_000,
      })

      await expect(pending).rejects.toMatchObject({ status: 409 })
      expect(enqueue).not.toHaveBeenCalled()
    })
  })

  describe('native auto-compact append semantics (retain-history)', () => {
    const liveSession = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const callAutoCompact = (
      session: Session,
      pressure?: {
        totalTokens: number
        maxTokens: number
        model: string
        autoCompactThreshold?: number
      } | null,
    ) => (sm as unknown as {
      maybeAutoCompact(
        session: Session,
        pressure?: {
          totalTokens: number
          maxTokens: number
          model: string
          autoCompactThreshold?: number
        } | null,
      ): Promise<void>
    }).maybeAutoCompact(session, pressure)
    const overThreshold = { totalTokens: 90, maxTokens: 100, model: 'test-model', autoCompactThreshold: 50 }
    const isBoundary = (m: SDKMessage) => m.type === 'system' && m.subtype === 'compact_boundary'
    const isSummary = (m: SDKMessage) => (m as { isCompactSummary?: boolean }).isCompactSummary === true

    /** One completed seed turn on a mock-handle session with a compactInPlace
     *  mock attached — the same driving pattern as the pressure suite. */
    async function seededSession() {
      const info = await sm.create({ cwd: dir })
      const sent = await sm.send(info.id, 'seed turn')
      const h = mockHandles.at(-1)!
      h.emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
      h.emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const live = liveSession(info.id)
      live.handle.compactInPlace = vi.fn(async () => {})
      return { info, live, promptUuid: sent.uuid }
    }

    it('native auto-compact appends marker, retains ring, no session-cleared / generation bump', async () => {
      const { info, live, promptUuid } = await seededSession()
      const before = live.history.length
      const genBefore = sm.transcriptHead(info.id)!.generation
      const clearedFrames: unknown[] = []
      const sub = sm.subscribeSessionCleared(info.id)
      void (async () => { for await (const f of sub!.iterable) clearedFrames.push(f) })()

      await callAutoCompact(live, overThreshold)

      // Ring retained + appended: the pre-compact turn survives above the marker.
      expect(live.history.length).toBe(before + 2)
      const uuids = live.history.map((m) => (m as { uuid?: string }).uuid)
      expect(uuids).toContain(promptUuid)
      expect(uuids).toContain('a1')
      expect(uuids).toContain('r1')
      expect(live.history.some(isBoundary)).toBe(true)
      expect(live.history.some(isSummary)).toBe(true)
      // No universe reset: generation unchanged, boundary + summary seq-assigned
      // onto the SAME space, no reset batch in the kept sidecar.
      expect(sm.transcriptHead(info.id)!.generation).toBe(genBefore)
      expect(sm.transcriptHead(info.id)!.headSeq).toBe(before + 2)
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, info.id).load()).filter((r) => typeof r.seq === 'number').length === before + 2,
      )).toBe(true)
      const rows = await new TranscriptSidecar(dir, info.id).load()
      expect(rows.some((r) => r.batchType === 'reset')).toBe(false)
      await tick()
      expect(clearedFrames).toEqual([])
      sub!.unsubscribe()
    })

    it('live summary frame uuid == persisted summaryUuid (no duplicate on restart)', async () => {
      captureNativeRequests(sm)
      const info = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      const live = liveSession(info.id)
      live.lastContextUsage = {
        totalTokens: 90, maxTokens: 100, rawMaxTokens: 100, percentage: 90, model: 'test-model',
      }

      await callAutoCompact(live)

      const liveSummary = live.history.find(isSummary) as { uuid: string } | undefined
      const liveBoundary = live.history.find(isBoundary) as { uuid: string } | undefined
      expect(liveSummary).toBeDefined()
      expect(liveBoundary).toBeDefined()
      const log = (nativeCoreOf(live.handle) as unknown as { log: NativeSessionLog }).log
      const compact = neutralEventsOf(log).find(
        (e): e is Extract<NativeSessionEvent, { type: 'session/compact' }> => e.type === 'session/compact',
      )
      expect(compact).toBeDefined()
      expect(compact!.data.retainHistory).toBe(true)
      // D8: the live summary frame and the disk-synthesized summary share one
      // identity; the boundary keeps the event uuid (distinct from the summary).
      expect(liveSummary!.uuid).toBe(compact!.data.summaryUuid)
      expect(liveBoundary!.uuid).toBe(compact!.data.uuid)
      expect(liveSummary!.uuid).not.toBe(liveBoundary!.uuid)
    })

    it('second compact summarizes only the post-last-boundary span (D6)', async () => {
      const { info, live, promptUuid } = await seededSession()
      await callAutoCompact(live, overThreshold)
      const firstSummary = live.history.find(isSummary)!
      const firstBoundary = live.history.find(isBoundary)!

      // A post-compact turn lands AFTER the marker.
      const sent2 = await sm.send(info.id, 'post turn')
      const h = mockHandles.at(-1)!
      h.emit({ type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'post reply' }] } })
      h.emit({ type: 'result', subtype: 'success', uuid: 'r2', session_id: info.id })
      expect(await waitFor(() => live.history.some((m) => (m as { uuid?: string }).uuid === 'r2'))).toBe(true)

      vi.mocked(summarizeForCompact).mockClear()
      vi.mocked(summarizeForCompact).mockResolvedValueOnce('SECOND SUMMARY')
      await callAutoCompact(live, overThreshold)

      // The summarizer sees exactly the model's post-compact span: the previous
      // summary (part of the model context) + the new turn — never the retained
      // pre-compact history nor the boundary itself.
      const input = vi.mocked(summarizeForCompact).mock.calls[0][0]
      expect(input.map((m) => (m as { uuid?: string }).uuid)).toEqual([
        (firstSummary as { uuid: string }).uuid, sent2.uuid, 'a2', 'r2',
      ])
      const inputUuids = input.map((m) => (m as { uuid?: string }).uuid)
      expect(inputUuids).not.toContain(promptUuid)
      expect(inputUuids).not.toContain('a1')
      expect(inputUuids).not.toContain('r1')
      expect(inputUuids).not.toContain((firstBoundary as { uuid: string }).uuid)
      expect(live.history.some(isBoundary)).toBe(true) // ring still retains everything
      expect(live.history.length).toBe(10) // 3 seed + 2 marker1 + 3 post turn + 2 marker2
    })

    it('compact summary input survives ring eviction of the boundary (authoritative model history)', async () => {
      captureNativeRequests(sm)
      const info = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      const live = liveSession(info.id)
      const phaseOf = (s: Session) => (sm as unknown as { phaseOf(s: Session): string }).phaseOf(s)
      const resultCount = () => live.history.filter((m) => (m as { type?: string }).type === 'result').length
      const waitSettled = async (results: number) =>
        expect(await waitFor(() => resultCount() >= results && phaseOf(live) === 'idle')).toBe(true)

      // A real pre-compact turn, then the first compact floors it out.
      await sm.send(info.id, 'pre turn')
      await waitSettled(1)
      await callAutoCompact(live, overThreshold)
      expect(live.history.some(isBoundary)).toBe(true)
      expect(live.history.some(isSummary)).toBe(true)

      // An early post-compact turn lands in BOTH the ring and the durable log.
      const earlySent = await sm.send(info.id, 'early post turn')
      await waitSettled(2)

      // Flood the ring past its cap so the boundary, the previous summary and
      // the early post-compact turn are all evicted from the capped ring. The
      // durable log (the authoritative model history) still holds them.
      const cap = (sm as unknown as { historyCap: number }).historyCap
      for (let i = 0; i < cap + 20; i++) {
        const flood = {
          type: 'assistant', uuid: `flood-${i}`, session_id: info.id, parent_tool_use_id: null,
          message: { role: 'assistant', content: [{ type: 'text', text: `flood filler ${i}` }] },
        } as unknown as SDKMessage
        stampReceivedAt(flood)
        pushBounded(live.history, flood, cap)
      }
      expect(live.history.some(isBoundary)).toBe(false)
      expect(live.history.some(isSummary)).toBe(false)
      expect(live.history.some((m) => (m as { uuid?: string }).uuid === earlySent.uuid)).toBe(false)

      // The second compact must still summarize the previous summary + the
      // early post-compact turn (taken from getCompactionInput, not the ring).
      vi.mocked(summarizeForCompact).mockClear()
      vi.mocked(summarizeForCompact).mockResolvedValueOnce('SECOND SUMMARY')
      await callAutoCompact(live, overThreshold)
      const input = vi.mocked(summarizeForCompact).mock.calls[0][0]
      const serialized = JSON.stringify(input)
      expect(serialized).toContain('MOCK SUMMARY') // prior summary survives eviction
      expect(serialized).toContain('early post turn') // early post-compact turn survives
      expect(serialized).not.toContain('pre turn') // compact floor still excludes pre-compact
      expect(serialized).not.toContain('flood filler') // ring-only flood is never model-visible
      expect(input.filter(isSummary)).toHaveLength(1) // exactly the floor summary identity
    })

    it('runInPlaceCompact prefers getCompactionInput over ring-slice', async () => {
      const { info, live } = await seededSession()
      const authoritative = [{
        type: 'user', uuid: 'authoritative-span', session_id: info.id, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: 'AUTHORITATIVE SPAN' }] },
      }] as unknown as SDKMessage[]
      live.handle.getCompactionInput = () => authoritative
      vi.mocked(summarizeForCompact).mockClear()

      await callAutoCompact(live, overThreshold)

      // The exact authoritative array reaches the summarizer verbatim — not the
      // ring slice (which holds the seed turn).
      expect(vi.mocked(summarizeForCompact).mock.calls[0][0]).toBe(authoritative)
      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
    })

    it('native compact summary excludes subagent internals, keeps results', async () => {
      const info = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      const live = liveSession(info.id)
      const core = nativeCoreOf(live.handle) as unknown as { log: NativeSessionLog }
      const time = Date.now()
      const agentCall = brandString<'ToolCallId'>('toolu_agent')
      // Authoritative log fixture: a main-thread delegation, its Agent result,
      // and sidechain internals (non-null parent) the model never sees.
      core.log.append({
        type: 'user/message', time, parentToolUseId: null,
        data: { role: 'user', id: brandString<'MessageId'>('u-delegate'), content: [{ type: 'text', text: 'delegate to the agent' }], source: { kind: 'user' } },
      })
      core.log.append({
        type: 'assistant/message', time, parentToolUseId: null,
        data: { message: createAssistantMessage({ content: [{ type: 'tool-call', id: agentCall, name: 'Agent', arguments: '{"prompt":"do"}' }], source: { provider: 'anthropic', model: 'test-model' } }), stream: [] },
      })
      core.log.append({
        type: 'tool/result', time, parentToolUseId: null,
        data: { message: createToolResultMessage({ callId: agentCall, content: [{ type: 'text', text: 'subagent result report' }], isError: false }) },
      })
      core.log.append({
        type: 'assistant/message', time, parentToolUseId: 'toolu_agent',
        data: { message: createAssistantMessage({ content: [{ type: 'text', text: 'subagent-internal-chatter' }], source: { provider: 'anthropic', model: 'test-model' } }), stream: [] },
      })
      // Mirror the frames into the rings so the capped-ring fallback WOULD see
      // the sidechain chatter (the merged view includes subagentHistory).
      const ringFrame = (uuid: string, parent: string | null, content: unknown[], role: 'user' | 'assistant'): SDKMessage => {
        const m = { type: role, uuid, session_id: info.id, parent_tool_use_id: parent, message: { role, content } } as unknown as SDKMessage
        stampReceivedAt(m)
        return m
      }
      live.history.push(
        ringFrame('u-delegate', null, [{ type: 'text', text: 'delegate to the agent' }], 'user'),
        ringFrame('a-agent', null, [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'do' } }], 'assistant'),
        ringFrame('u-agent-result', null, [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'subagent result report' }], 'user'),
      )
      live.subagentHistory.push(
        ringFrame('a-side', 'toolu_agent', [{ type: 'text', text: 'subagent-internal-chatter' }], 'assistant'),
      )
      vi.mocked(summarizeForCompact).mockClear()

      await callAutoCompact(live, overThreshold)

      const serialized = JSON.stringify(vi.mocked(summarizeForCompact).mock.calls[0][0])
      expect(serialized).toContain('delegate to the agent')
      expect(serialized).toContain('subagent result report') // main-history Agent result kept
      expect(serialized).not.toContain('subagent-internal-chatter') // sidechain internals excluded
    })

    it('handoff summary input unchanged by D6 floor (shared helper untouched)', async () => {
      const { info, live, promptUuid } = await seededSession()
      await callAutoCompact(live, overThreshold)
      const ringUuids = live.history.map((m) => (m as { uuid?: string }).uuid)

      vi.mocked(summarizeForCompact).mockClear()
      vi.mocked(summarizeForCompact).mockResolvedValueOnce('HAND-OFF')
      await sm.compact(info.id, { handoff: true })

      // /handoff summarizes the FULL merged ring — pre-compact history included.
      const input = vi.mocked(summarizeForCompact).mock.calls[0][0]
      expect(input.map((m) => (m as { uuid?: string }).uuid)).toEqual(ringUuids)
      expect(input.map((m) => (m as { uuid?: string }).uuid)).toContain(promptUuid)
    })

    it('no spurious re-compaction on stale usage after compact', async () => {
      const { info, live } = await seededSession()
      await callAutoCompact(live, overThreshold)
      expect(live.lastContextUsage).toBeUndefined()

      // A turn settles WITHOUT a fresh usage payload (no usage on the result):
      // the post-turn trigger reads the cleared cache, not the pre-compact high.
      await sm.send(info.id, 'stale turn')
      mockHandles.at(-1)!.emit({ type: 'result', subtype: 'success', uuid: 'r-stale', session_id: info.id, num_turns: 1, result: 'done' })
      await tick()
      await tick()
      await callAutoCompact(live) // the post-turn trigger's exact call shape

      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      expect(live.autoCompacting).toBe(false)
    })
  })

  it('compact() keeps Claude summarizer input byte-for-byte unchanged without the optional provider method', async () => {
    const info = await sm.create({})
    await sm.send(info.id, 'ordinary turn')
    mockHandles[0].emit({ type: 'result', uuid: 'claude-result', session_id: info.id })
    await tick()
    const before = sm.getHistory(info.id)!
    const serialized = JSON.stringify(before)

    await sm.compact(info.id)

    expect(JSON.stringify(vi.mocked(summarizeForCompact).mock.calls[0][0])).toBe(serialized)
  })

  it('compact() falls back to a plain clear when the summary is empty', async () => {
    vi.mocked(summarizeForCompact).mockResolvedValueOnce('')
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    // Turn ran to completion — see the unaccounted-turn stamp note above.
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()

    const next = await sm.compact(info.id)

    // No boundary / summary seeded — Y is a plain empty session.
    expect(sm.getHistory(next.id)!).toHaveLength(0)
    expect(vi.mocked(summarizeForCompact)).toHaveBeenCalledTimes(1)
  })

  it('compact(id, { handoff: true }) refuses instead of silently wiping when the summary is empty', async () => {
    vi.mocked(summarizeForCompact).mockResolvedValueOnce('')
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    const historyBefore = sm.getHistory(info.id)

    // /handoff's contract is "summarize AND continue in a fresh session".
    // An empty summary must not silently degrade into a bare /clear — the
    // user would get a wipe with no boundary and no summary card.
    await expect(sm.compact(info.id, { handoff: true })).rejects.toThrow(/nothing to summarize/i)
    // X survives intact — no swap happened.
    expect(sm.get(info.id)).toBeDefined()
    expect(sm.getHistory(info.id)).toEqual(historyBefore)
  })

  it('two concurrent compacts never double-spawn a fresh session', async () => {
    vi.mocked(summarizeForCompact).mockResolvedValue('HAND-OFF')
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    // Turn ran to completion — see the unaccounted-turn stamp note above.
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()

    const results = await Promise.allSettled([sm.compact(info.id), sm.compact(info.id)])
    // The `s.clearing` guard in clear() lets exactly ONE clear spawn Y; the
    // loser either sees clearing=true and returns X's (stale) info, or lands
    // after X was unloaded and rejects. Either way, no second subprocess.
    expect(mockHandles).toHaveLength(2) // X + exactly one Y
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
    // Exactly one live session remains (the fresh Y), seeded.
    const live = sm.list().filter((s) => s.running)
    expect(live).toHaveLength(1)
    expect(sm.getHistory(live[0].id)!).toHaveLength(2)
  })

  it.each(['missing', 'digest', 'utf8'] as const)('compact preserves X when selected attachment hydration fails: %s', async (failure) => {
    const info = await sm.create({})
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getAttachmentOccurrences = () => [{
      messageUuid: 'u1', blockPath: [0],
      attachment: { id: failure } as never,
    }]
    const historyBefore = sm.getHistory(info.id)
    vi.mocked(buildCompactAttachmentContent).mockRejectedValueOnce(new Error(`${failure} attachment`))

    await expect(sm.compact(info.id)).rejects.toThrow(`${failure} attachment`)

    expect(sm.get(info.id)).toBeDefined()
    expect(sm.getHistory(info.id)).toEqual(historyBefore)
    expect(mockHandles).toHaveLength(1)
  })

  it('does not turn a blank attachment summary into a plain clear', async () => {
    const info = await sm.create({})
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getAttachmentOccurrences = () => [{
      messageUuid: 'u1', blockPath: [0], attachment: { id: 'notes' } as never,
    }]
    vi.mocked(buildCompactAttachmentContent).mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Upload id: notes' }],
      hasAttachments: true,
      hasNativeMedia: false,
    })
    vi.mocked(summarizeForCompact).mockResolvedValueOnce('')

    await expect(sm.compact(info.id)).rejects.toThrow(/empty/i)
    expect(sm.get(info.id)).toBeDefined()
    expect(mockHandles).toHaveLength(1)
  })

  it('defers Y publication until its durable catalog+summary seed completes', async () => {
    const info = await sm.create({ model: 'effective-model' })
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    const catalog = [{ id: 'catalog-entry', name: 'notes.txt' }] as never[]
    live.handle.getAttachmentCatalog = vi.fn(() => catalog)
    live.handle.getAttachmentOccurrences = () => [{
      messageUuid: 'u1', blockPath: [0], attachment: catalog[0],
    }]
    vi.mocked(buildCompactAttachmentContent).mockResolvedValueOnce({
      content: [{ type: 'document', source: { type: 'base64', data: 'aGVsbG8=' } }],
      hasAttachments: true,
      hasNativeMedia: true,
    })
    let releaseSeed!: () => void
    const seedMock = vi.fn((_summary: string, _opts: unknown) => new Promise<void>((resolve) => { releaseSeed = resolve }))
    const proto = ClaudeSessionHandle.prototype as unknown as Record<string, unknown>
    const previousSeed = Object.getOwnPropertyDescriptor(ClaudeSessionHandle.prototype, 'seedCompactSummary')
    proto.seedCompactSummary = seedMock
    const globalSpy = vi.spyOn(sm as unknown as { broadcastGlobal(event: unknown): void }, 'broadcastGlobal')
    try {
      const pending = sm.compact(info.id, { handoff: true })
      await vi.waitFor(() => expect(seedMock).toHaveBeenCalledTimes(1))

      expect(sm.list().map((session) => session.id)).toEqual([info.id])
      expect(globalSpy.mock.calls.some(([event]) =>
        (event as { kind?: string }).kind === 'created')).toBe(false)
      expect(vi.mocked(summarizeForCompact).mock.calls[0][2]).toMatchObject({
        effectiveModel: 'effective-model',
        hasNativeMedia: true,
      })
      expect(seedMock.mock.calls[0][1]).toMatchObject({ attachments: catalog })

      releaseSeed()
      const next = await pending
      expect(sm.list().map((session) => session.id)).toContain(next.id)
      expect(globalSpy.mock.calls.some(([event]) =>
        (event as { kind?: string }).kind === 'created'
        && (event as { session?: { id?: string } }).session?.id === next.id)).toBe(true)
      expect(live.handle.getAttachmentCatalog).toHaveBeenCalledTimes(1)
    } finally {
      releaseSeed?.()
      globalSpy.mockRestore()
      if (previousSeed) Object.defineProperty(ClaudeSessionHandle.prototype, 'seedCompactSummary', previousSeed)
      else delete proto.seedCompactSummary
    }
  })

  it('destroys an unpublished Y and preserves X when the durable seed flush fails', async () => {
    const info = await sm.create({})
    const historyBefore = sm.getHistory(info.id)
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getAttachmentCatalog = vi.fn(() => [{ id: 'catalog-entry' }] as never[])
    const seedMock = vi.fn(async () => { throw new Error('seed flush failed') })
    const proto = ClaudeSessionHandle.prototype as unknown as Record<string, unknown>
    const previousSeed = Object.getOwnPropertyDescriptor(ClaudeSessionHandle.prototype, 'seedCompactSummary')
    proto.seedCompactSummary = seedMock
    const globalSpy = vi.spyOn(sm as unknown as { broadcastGlobal(event: unknown): void }, 'broadcastGlobal')
    const clearedSpy = vi.spyOn(sm, 'broadcastSessionCleared')
    try {
      await expect(sm.compact(info.id, { handoff: true })).rejects.toThrow('seed flush failed')

      expect(mockHandles).toHaveLength(2)
      const ghostId = mockHandles[1].options.sessionId as string
      expect(mockHandles[1].close).toHaveBeenCalled()
      expect(sm.list().map((session) => session.id)).toEqual([info.id])
      expect(store.get(ghostId)).toBeUndefined()
      expect(sm.get(info.id)).toBeDefined()
      expect(sm.getHistory(info.id)).toEqual(historyBefore)
      expect(globalSpy.mock.calls.some(([event]) =>
        (event as { kind?: string }).kind === 'created'
        && (event as { session?: { id?: string } }).session?.id === ghostId)).toBe(false)
      expect(clearedSpy).not.toHaveBeenCalled()
    } finally {
      globalSpy.mockRestore()
      clearedSpy.mockRestore()
      if (previousSeed) Object.defineProperty(ClaudeSessionHandle.prototype, 'seedCompactSummary', previousSeed)
      else delete proto.seedCompactSummary
    }
  })

  it('keeps Y hidden when both durable seeding and Y.destroy fail', async () => {
    const info = await sm.create({})
    const historyBefore = sm.getHistory(info.id)
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getAttachmentCatalog = vi.fn(() => [{ id: 'catalog-entry' }] as never[])
    const seedMock = vi.fn(async () => { throw new Error('seed flush failed') })
    const proto = ClaudeSessionHandle.prototype as unknown as Record<string, unknown>
    const previousSeed = Object.getOwnPropertyDescriptor(ClaudeSessionHandle.prototype, 'seedCompactSummary')
    proto.seedCompactSummary = seedMock
    const destroySpy = vi.spyOn(ClaudeSessionHandle.prototype, 'destroy')
      .mockRejectedValue(new Error('Y destroy failed'))
    const globalSub = sm.subscribeGlobal()
    const globalEvents: Array<{ kind: string; session?: { id: string }; id?: string; sessionId?: string }> = []
    void (async () => {
      for await (const event of globalSub.iterable) globalEvents.push(event as typeof globalEvents[number])
    })()
    const clearedSpy = vi.spyOn(sm, 'broadcastSessionCleared')
    let ghostId: string | undefined
    try {
      await expect(sm.compact(info.id, { handoff: true })).rejects.toThrow('seed flush failed')
      ghostId = mockHandles[1].options.sessionId as string
      const sessions = (sm as unknown as { sessions: Map<string, Session> }).sessions
      // Destruction rejected before unload could remove Y: this is the exact
      // state in which dropping suppression would expose a live ghost.
      expect(sessions.has(ghostId)).toBe(true)

      // A later persist must remain suppressed too, not only the initial list.
      ;(sm as unknown as { persist(session: Session): void }).persist(sessions.get(ghostId)!)
      await tick()

      expect(sm.list().map((session) => session.id)).toEqual([info.id])
      expect(store.get(ghostId)).toBeUndefined()
      expect(sm.get(info.id)).toBeDefined()
      expect(sm.getHistory(info.id)).toEqual(historyBefore)
      expect(globalEvents.filter((event) => {
        const eventId = event.session?.id ?? event.sessionId ?? event.id
        return eventId === ghostId && ['created', 'update', 'removed'].includes(event.kind)
      })).toEqual([])
      expect(clearedSpy).not.toHaveBeenCalled()
    } finally {
      clearedSpy.mockRestore()
      globalSub.unsubscribe()
      destroySpy.mockRestore()
      if (previousSeed) Object.defineProperty(ClaudeSessionHandle.prototype, 'seedCompactSummary', previousSeed)
      else delete proto.seedCompactSummary
      if (ghostId) {
        await sm.unload(ghostId, { removeFromStore: true, awaitDestroy: true }).catch(() => {})
        ;(sm as unknown as { deferredPublications: Map<string, unknown> }).deferredPublications.delete(ghostId)
      }
    }
  })

  it('auto-compact hydrates attachments without copying a duplicate catalog', async () => {
    const info = await sm.create({})
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    live.handle.getAttachmentOccurrences = () => [{
      messageUuid: 'u1', blockPath: [0], attachment: { id: 'notes' } as never,
    }]
    live.handle.getAttachmentCatalog = vi.fn(() => [{ id: 'notes' }] as never[])
    live.handle.compactInPlace = vi.fn(async () => {})
    live.lastContextUsage = {
      totalTokens: 90, maxTokens: 100, rawMaxTokens: 100, percentage: 90, model: 'test-model',
    }
    vi.mocked(buildCompactAttachmentContent).mockResolvedValueOnce({
      content: [{ type: 'text', text: 'hydrated notes' }],
      hasAttachments: true,
      hasNativeMedia: false,
    })

    await (sm as unknown as { maybeAutoCompact(session: Session): Promise<void> }).maybeAutoCompact(live)

    expect(live.handle.compactInPlace).toHaveBeenCalledWith('MOCK SUMMARY', {
      uuid: expect.any(String), timestamp: expect.any(String), summaryUuid: expect.any(String), trigger: 'auto',
    })
    expect(live.handle.getAttachmentCatalog).not.toHaveBeenCalled()
    expect(buildCompactAttachmentContent).toHaveBeenCalledTimes(1)
  })

  it('listActivity() emits coarse activity snapshots for live sessions', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    const activity = sm.listActivity()
    expect(activity).toHaveLength(1)
    expect(activity[0]).toMatchObject({
      sessionId: info.id,
      provider: 'claude',
      cwd: TEST_CWD,
      model: 'test-model',
      running: true,
      terminated: false,
      pendingTurns: 0,
      pendingPermissions: 0,
      historyLength: 0,
    })
    expect(activity[0].lastActivityAt).toBeGreaterThan(0)

    // After a send, the snapshot reports the in-flight turn + workingSince.
    await sm.send(info.id, 'hi')
    const working = sm.listActivity()[0]
    expect(working.pendingTurns).toBe(1)
    expect(working.workingSince).toBeGreaterThan(0)
  })

  it('getCachedContextUsage() reads the pump-cached snapshot, or null', async () => {
    const info = await sm.create({})
    expect(sm.getCachedContextUsage(info.id)).toBeNull()
    expect(sm.getCachedContextUsage('ghost')).toBeNull()

    // A `result` with a valid usage payload populates the cache.
    mockHandles[0].emit({
      type: 'result',
      session_id: info.id,
      usage: {
        input_tokens: 90_000,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        iterations: [
          { type: 'message', input_tokens: 90_000, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 500 },
        ],
      },
      modelUsage: { 'claude-sonnet-4-5': { contextWindow: 200_000, maxOutputTokens: 64_000 } },
    })
    await tick()

    const usage = sm.getCachedContextUsage(info.id)
    expect(usage).not.toBeNull()
    expect(usage!.totalTokens).toBe(90_000)
    expect(usage!.maxTokens).toBe(200_000)
    expect(usage!.percentage).toBeCloseTo(45)
    expect(usage!.model).toBe('claude-sonnet-4-5')
    // 200000 − min(64000, 20000) − 13000 = 167000.
    expect(usage!.autoCompactThreshold).toBe(167_000)
  })

  it('subscribeContextUsage() hands a fresh subscriber the last cached snapshot', async () => {
    // A tab that attaches BETWEEN turns (reconnect / new panel / refresh)
    // should see the Context bar value immediately rather than waiting for
    // the next `result`. The pump caches every result's usage on the
    // session; subscribeContextUsage returns it as `snapshot`.
    const info = await sm.create({})
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({
      type: 'result',
      usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 5000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    await tick()

    const sub = sm.subscribeContextUsage(info.id)
    expect(sub).not.toBeNull()
    expect(sub!.snapshot).toMatchObject({ totalTokens: 6200, maxTokens: 200000, model: 'claude-opus-4-7' })
    sub!.unsubscribe()
  })

  it('subscribeContextUsage() snapshot is undefined before any result lands', async () => {
    const info = await sm.create({})
    const sub = sm.subscribeContextUsage(info.id)
    expect(sub).not.toBeNull()
    expect(sub!.snapshot).toBeUndefined()
    sub!.unsubscribe()
  })

  it('send() invalidates a stale prompt-suggestion snapshot', async () => {
    const info = await sm.create({})
    // A previous turn produced a predicted next-prompt.
    mockHandles[0].emit({ type: 'prompt_suggestion', suggestion: 'stale prediction' })
    await tick()

    // A tab attaching between turns would receive that as its snapshot.
    const before = sm.subscribePromptSuggestion(info.id)
    expect(before).not.toBeNull()
    expect(before!.snapshot).toBe('stale prediction')
    before?.unsubscribe()

    // Starting a NEW user turn invalidates the old prediction. If the SDK
    // suppresses a fresh suggestion for this turn (plan mode / error / first
    // turn), a later resubscribe must NOT resurrect the stale value.
    await sm.send(info.id, 'a brand new turn')

    const after = sm.subscribePromptSuggestion(info.id)
    expect(after).not.toBeNull()
    expect(after!.snapshot).toBeUndefined()
    after?.unsubscribe()
  })

  it('persists metadata on create and on send', async () => {
    const info = await sm.create({ title: 'hello', cwd: '/x' })
    await store.flush()
    expect(store.get(info.id)).toMatchObject({ id: info.id, title: 'hello' })

    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await store.flush()
    expect(store.get(info.id)?.lastTurnAt).toBeDefined()
  })

  it('list() merges live sessions with dormant persisted ones', async () => {
    const live = await sm.create({ title: 'live-one' })
    // Fake a dormant entry by upserting directly into the store.
    store.upsert({
      id: 'dormant-id',
      createdAt: 1,
      lastActivityAt: 2,
      messageCount: 5,
      terminated: false,
      title: 'dormant-one',
    })

    const list = sm.list()
    expect(list).toHaveLength(2)
    const liveInfo = list.find((s) => s.id === live.id)!
    const dormantInfo = list.find((s) => s.id === 'dormant-id')!
    expect(liveInfo.running).toBe(true)
    expect(dormantInfo.running).toBe(false)
    expect(dormantInfo.messageCount).toBe(5)
  })

  it('delete() closes the Query and removes from the persistence index', async () => {
    const info = await sm.create({})
    await sm.send(info.id, 'q')
    expect(sm.get(info.id).working).toBe(true)

    await sm.delete(info.id)
    await store.flush()
    expect(store.get(info.id)).toBeUndefined()
    expect(() => sm.get(info.id)).toThrow(/not found/)
    // unload() → handle.destroy() must close the underlying SDK Query so the
    // CLI subprocess / MCP transports / pending control requests are released.
    const handle = mockHandles.find((h) => h.options.sessionId === info.id || h.options.resume === info.id)
    expect(handle?.close).toHaveBeenCalled()
  })

  it('delete() keeps the SDK transcript artifacts by default', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      await sm.delete(info.id)
      expect(existsSync(mainPath)).toBe(true)
      expect(existsSync(sessionDir)).toBe(true)
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('ordinary re-adoption waits for the old CLI to exit before respawning', async () => {
    const info = await sm.create({})
    let releaseExit!: (info: ProcessExitInfo) => void
    const exit = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exit)
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      writeTranscriptArtifacts(dir, info.id)
      await sm.delete(info.id)
      const resumed = sm.resume(info.id, { allowAdopt: true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const handlesBeforeExit = mockHandles.length
      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await resumed
      expect(handlesBeforeExit).toBe(1)
      expect(mockHandles).toHaveLength(2)
    } finally {
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      exitSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('retains completed ordinary-delete tombstones without evicting old ids', () => {
    const smPrivate = sm as unknown as {
      finishOrdinaryDelete: (id: string) => void
      ordinaryDeletedSessionIds: Set<string>
      deletedSessionIds: Set<string>
      permanentDeleteCounts: Map<string, number>
    }
    for (let i = 0; i < 1025; i++) {
      const id = `deleted-${i}`
      smPrivate.deletedSessionIds.add(id)
      smPrivate.permanentDeleteCounts.set(id, 1)
      smPrivate.finishOrdinaryDelete(id)
    }
    expect(smPrivate.ordinaryDeletedSessionIds.size).toBe(1025)
    expect(smPrivate.ordinaryDeletedSessionIds.has('deleted-0')).toBe(true)
    expect(smPrivate.ordinaryDeletedSessionIds.has('deleted-1024')).toBe(true)
    expect(smPrivate.deletedSessionIds.size).toBe(0)
  })

  it('ordinary delete still allows re-adopting the preserved transcript', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      writeTranscriptArtifacts(dir, info.id)
      await sm.delete(info.id)
      const resumed = await sm.resume(info.id, { allowAdopt: true })
      expect(resumed.running).toBe(true)
      expect(store.get(info.id)).toBeDefined()
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('rejects traversal-like session ids before removing any artifacts', async () => {
    const neighborDir = join(dir, 'snapshots', 'odb', 'neighbor')
    mkdirSync(neighborDir, { recursive: true })
    const rmSpy = vi.spyOn(nodeFs, 'rm')
    try {
      await expect(sm.delete('..', { deleteTranscript: true })).rejects.toThrow(/invalid session id/i)
      expect(existsSync(neighborDir)).toBe(true)
      expect(rmSpy).not.toHaveBeenCalled()
    } finally {
      rmSpy.mockRestore()
    }
  })

  it('delete({ deleteTranscript: true }) removes the SDK transcript artifacts', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      await sm.delete(info.id, { deleteTranscript: true })
      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(sessionDir)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('does not write a transcript title after deletion starts', async () => {
    const info = await sm.create({})
    const smPrivate = sm as unknown as { deletedSessionIds: Set<string> }
    smPrivate.deletedSessionIds.add(info.id)
    mockRenameSession.mockClear()
    await sm.rename(info.id, 'Too late')
    expect(mockRenameSession).not.toHaveBeenCalled()
  })

  it('permanent delete drains an in-flight transcript title write first', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    let releaseRename!: () => void
    const renameGate = new Promise<void>((resolve) => { releaseRename = resolve })
    mockRenameSession.mockImplementationOnce(() => renameGate)
    try {
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      await sm.rename(info.id, 'New title')
      let settled = false
      const deletion = sm.delete(info.id, { deleteTranscript: true }).then(() => { settled = true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const settledBeforeRename = settled
      releaseRename()
      await deletion
      expect(settledBeforeRename).toBe(false)
      expect(existsSync(mainPath)).toBe(false)
    } finally {
      releaseRename()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent delete aborts when a transcript title write never settles', async () => {
    // Shorten the production title-write settle wait (15s) — the test gates
    // the rename forever and only asserts the timeout REJECTS, not its value.
    ;(sm as unknown as { permanentDeleteWaitMs: number }).permanentDeleteWaitMs = 20
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    let releaseRename!: () => void
    const renameGate = new Promise<void>((resolve) => { releaseRename = resolve })
    mockRenameSession.mockImplementationOnce(() => renameGate)
    let deletion: Promise<void> | undefined
    try {
      writeTranscriptArtifacts(dir, info.id)
      await sm.rename(info.id, 'Stalled title')
      deletion = sm.delete(info.id, { deleteTranscript: true })
      await expect(deletion).rejects.toThrow(/timed out/i)
    } finally {
      releaseRename()
      if (deletion) await deletion.catch(() => {})
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent delete accepts ENOENT when the main transcript vanished after lookup', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const unlinkSpy = vi.spyOn(nodeFs, 'unlink').mockRejectedValueOnce(
      Object.assign(new Error('already removed'), { code: 'ENOENT' }),
    )
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.delete(info.id, { deleteTranscript: true })).resolves.toBeUndefined()
      expect(unlinkSpy).toHaveBeenCalled()
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      unlinkSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent delete awaits an asynchronous provider destroy', async () => {
    let releaseDestroy!: () => void
    const teardown = new Promise<void>((resolve) => { releaseDestroy = resolve })
    const originalDestroy = ClaudeSessionHandle.prototype.destroy
    const destroySpy = vi.spyOn(ClaudeSessionHandle.prototype, 'destroy').mockImplementation(function (this: ClaudeSessionHandle) {
      originalDestroy.call(this)
      return teardown
    })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(
      Promise.resolve({ sessionId: 'done', code: null, signal: null, killed: false }),
    )
    try {
      const info = await sm.create({})
      let settled = false
      const deletion = sm.delete(info.id, { deleteTranscript: true }).then(() => { settled = true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const settledBeforeTeardown = settled
      releaseDestroy()
      await deletion
      expect(settledBeforeTeardown).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseDestroy()
      destroySpy.mockRestore()
      exitSpy.mockRestore()
    }
  })

  it('shutdown awaits the real CLI process exit before resolving (bounded quiescence)', async () => {
    // The mocked SDK's pump drains immediately, so today's shutdown (pump
    // await only) resolves while the CLI's real exit is still pending — this
    // test pins the new contract: shutdown also waits on closingHandles'
    // real-exit promises before resolving.
    let releaseExit!: () => void
    const exitGate = new Promise<ProcessExitInfo>((resolve) => {
      releaseExit = () => resolve({ sessionId: 'shutdown-exit', code: 0, signal: null, killed: false })
    })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exitGate)
    try {
      await sm.create({})
      let settled = false
      const stopping = sm.shutdown().then(() => { settled = true })
      await new Promise((r) => setTimeout(r, 80))
      expect(settled).toBe(false)
      releaseExit()
      await stopping
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('permanent delete tolerates an undefined provider exit payload', async () => {
    const handle = {
      processExited: Promise.resolve(),
      destroy: vi.fn(),
    } as unknown as ProviderSessionHandle
    const smPrivate = sm as unknown as {
      destroyProviderHandle: (id: string, handle: ProviderSessionHandle) => Promise<void>
    }
    await smPrivate.destroyProviderHandle('missing', handle)

    await expect(sm.delete('missing', { deleteTranscript: true })).resolves.toBeUndefined()
  })

  it('a failed concurrent permanent delete keeps the other request tombstoned', async () => {
    const info = await sm.create({})
    // The second delete queues on the op lock held by the wedged first one;
    // the production 20s cap would be waited out in full. 0 = overtake
    // immediately (the same escape-hatch semantics the op-lock suite uses).
    ;(sm as unknown as { deleteLockMaxWaitMs: number }).deleteLockMaxWaitMs = 0
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const rmSpy = vi.spyOn(nodeFs, 'rm')
      .mockImplementationOnce(() => firstGate)
      .mockImplementationOnce(async () => { throw new Error('second delete failed') })
    try {
      writeTranscriptArtifacts(dir, info.id)
      const first = sm.delete(info.id, { deleteTranscript: true })
      await waitFor(() => rmSpy.mock.calls.length > 0)
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('second delete failed')

      const smPrivate = sm as unknown as {
        spawn: (id: string, opts: Options) => unknown
        snapshots: { dryRun: (id: string, messageId: string) => Promise<unknown> }
      }
      expect(() => smPrivate.spawn(info.id, { resume: info.id })).toThrow(/deleted/i)
      releaseFirst()
      await first
      await expect(smPrivate.snapshots.dryRun(info.id, 'missing')).rejects.toThrow(/deleted/i)
    } finally {
      releaseFirst()
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('a failed delete cannot roll back another request completed permanent deletion', async () => {
    const info = await sm.create({})
    // The second delete queues on the op lock held by the wedged first one;
    // overtake immediately instead of waiting out the 20s production cap.
    ;(sm as unknown as { deleteLockMaxWaitMs: number }).deleteLockMaxWaitMs = 0
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    let rejectFirst!: (err: Error) => void
    const firstGate = new Promise<void>((_resolve, reject) => { rejectFirst = reject })
    const rmSpy = vi.spyOn(nodeFs, 'rm')
      .mockImplementationOnce(() => firstGate)
      .mockResolvedValue(undefined)
    try {
      writeTranscriptArtifacts(dir, info.id)
      const first = sm.delete(info.id, { deleteTranscript: true })
      await waitFor(() => rmSpy.mock.calls.length > 0)
      await sm.delete(info.id, { deleteTranscript: true })
      expect(store.get(info.id)).toBeUndefined()

      rejectFirst(new Error('late failure'))
      await expect(first).rejects.toThrow('late failure')
      expect(store.get(info.id)).toBeUndefined()
      const smPrivate = sm as unknown as { spawn: (id: string, opts: Options) => unknown }
      expect(() => smPrivate.spawn(info.id, { resume: info.id })).toThrow(/deleted/i)
    } finally {
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('an ordinary delete does not release other in-flight permanent deletes', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      spawn: (id: string, opts: Options) => unknown
    }
    smPrivate.deleteLockMaxWaitMs = 0
    let releaseFirst!: () => void
    let rejectSecond!: (err: Error) => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const secondGate = new Promise<void>((_resolve, reject) => { rejectSecond = reject })
    const originalRm = nodeFs.rm
    const rmSpy = vi.spyOn(nodeFs, 'rm')
      .mockImplementation(originalRm)
      .mockImplementationOnce(() => firstGate)
      .mockImplementationOnce(() => secondGate)
    let first: Promise<void> | undefined
    let second: Promise<void> | undefined
    try {
      writeTranscriptArtifacts(dir, info.id)
      first = sm.delete(info.id, { deleteTranscript: true })
      await waitFor(() => rmSpy.mock.calls.length === 1)
      second = sm.delete(info.id, { deleteTranscript: true })
      await waitFor(() => rmSpy.mock.calls.length === 2)
      await sm.delete(info.id)

      rejectSecond(new Error('second permanent delete failed'))
      await expect(second).rejects.toThrow('second permanent delete failed')
      expect(() => smPrivate.spawn(info.id, { resume: info.id })).toThrow(/deleted/i)

      releaseFirst()
      await first
    } finally {
      releaseFirst()
      rejectSecond(new Error('cleanup'))
      if (second) await second.catch(() => {})
      if (first) await first.catch(() => {})
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('a late disk adoption cannot reinsert permanently deleted metadata', async () => {
    const info = await sm.create({})
    // delete() queues on the op lock held by the gated in-flight resume;
    // overtake immediately instead of waiting out the 20s production cap.
    ;(sm as unknown as { deleteLockMaxWaitMs: number }).deleteLockMaxWaitMs = 0
    await sm.sleep(info.id)
    store.remove(info.id)
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    let releaseInfo!: (value: unknown) => void
    const infoGate = new Promise<unknown>((resolve) => { releaseInfo = resolve })
    let probeStarted = false
    mockGetSessionInfo.mockImplementationOnce(() => {
      probeStarted = true
      return infoGate
    })
    try {
      writeTranscriptArtifacts(dir, info.id)
      const resume = sm.resume(info.id, { allowAdopt: true })
      await waitFor(() => probeStarted)
      expect(probeStarted).toBe(true)
      await sm.delete(info.id, { deleteTranscript: true })
      releaseInfo({ sessionId: info.id, createdAt: 1, lastModified: 2, cwd: '/tmp/project' })
      await expect(resume).rejects.toThrow(/deleted|not found|ended/i)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })


  it('an ordinary delete releases its tombstone when unload fails', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const destroySpy = vi.spyOn(ClaudeSessionHandle.prototype, 'destroy').mockImplementationOnce(() => {
      throw new Error('destroy failed')
    })
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.delete(info.id)).rejects.toThrow('destroy failed')
      await sm.delete(info.id)
      const resumed = await sm.resume(info.id, { allowAdopt: true })
      expect(resumed.running).toBe(true)
    } finally {
      destroySpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent delete clears its tombstone when unload throws', async () => {
    const info = await sm.create({})
    const destroySpy = vi.spyOn(ClaudeSessionHandle.prototype, 'destroy').mockImplementationOnce(() => {
      throw new Error('destroy failed')
    })
    try {
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('destroy failed')
      const smPrivate = sm as unknown as { spawn: (id: string, opts: Options) => unknown }
      expect(smPrivate.spawn(info.id, { resume: info.id })).toMatchObject({ id: info.id, running: true })
    } finally {
      destroySpy.mockRestore()
    }
  })

  it('permanent delete waits for the real CLI process exit before removing transcripts', async () => {
    let releaseExit!: (info: ProcessExitInfo) => void
    const exited = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exited)
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const info = await sm.create({})
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      let settled = false
      const deletion = sm.delete(info.id, { deleteTranscript: true }).then(() => { settled = true })
      await new Promise((resolve) => setTimeout(resolve, 50))

      const settledBeforeExit = settled
      const mainExistedBeforeExit = existsSync(mainPath)
      const storeExistedBeforeExit = store.get(info.id) !== undefined
      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await deletion

      expect(settledBeforeExit).toBe(false)
      expect(mainExistedBeforeExit).toBe(true)
      expect(storeExistedBeforeExit).toBe(true)
      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(sessionDir)).toBe(false)
    } finally {
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      exitSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('sleep propagates a synchronous provider destroy failure', async () => {
    const info = await sm.create({})
    const destroySpy = vi.spyOn(ClaudeSessionHandle.prototype, 'destroy').mockImplementationOnce(() => {
      throw new Error('destroy failed')
    })
    try {
      await expect(sm.sleep(info.id)).rejects.toThrow('destroy failed')
    } finally {
      destroySpy.mockRestore()
    }
  })

  it('sleep closes the old transcript sidecar without deleting its durable rows', async () => {
    const info = await sm.create({})
    await sm.send(info.id, 'persist me')
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
    await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
    const closeSpy = vi.spyOn(TranscriptSidecar.prototype, 'close')
    try {
      await sm.sleep(info.id)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(existsSync(join(dir, 'transcripts', `${info.id}.ndjson`))).toBe(true)
    } finally {
      closeSpy.mockRestore()
    }
  })

  it('permanent delete still waits for process exit after the session was slept', async () => {
    let releaseExit!: (info: ProcessExitInfo) => void
    const exited = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exited)
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const info = await sm.create({})
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      await sm.sleep(info.id)

      let settled = false
      const deletion = sm.delete(info.id, { deleteTranscript: true }).then(() => { settled = true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const settledBeforeExit = settled
      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await deletion

      expect(settledBeforeExit).toBe(false)
      expect(existsSync(mainPath)).toBe(false)
    } finally {
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      exitSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent delete waits for both the old and replacement CLI after a same-id resume', async () => {
    const exitPromises = new Map<ClaudeSessionHandle, Promise<ProcessExitInfo>>()
    const releases: Array<(info: ProcessExitInfo) => void> = []
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockImplementation(function (this: ClaudeSessionHandle) {
      let promise = exitPromises.get(this)
      if (!promise) {
        promise = new Promise<ProcessExitInfo>((resolve) => { releases.push(resolve) })
        exitPromises.set(this, promise)
      }
      return promise
    })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const info = await sm.create({})
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      await sm.sleep(info.id)
      await sm.resume(info.id)

      let settled = false
      const deletion = sm.delete(info.id, { deleteTranscript: true }).then(() => { settled = true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const settledBeforeEitherExit = settled
      releases[1]({ sessionId: info.id, code: null, signal: null, killed: false })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const settledAfterReplacementExit = settled
      releases[0]({ sessionId: info.id, code: null, signal: null, killed: false })
      await deletion

      expect(settledBeforeEitherExit).toBe(false)
      expect(settledAfterReplacementExit).toBe(false)
      expect(existsSync(mainPath)).toBe(false)
    } finally {
      for (const release of releases) release({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      exitSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent delete reports a real CLI wait timeout explicitly', async () => {
    // Shorten the production CLI-exit settle wait (15s) — the mocked
    // processRealExit never settles; the test only asserts the explicit
    // "did not exit" rethrow, not the deadline's value.
    ;(sm as unknown as { permanentDeleteWaitMs: number }).permanentDeleteWaitMs = 20
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(
      new Promise<ProcessExitInfo>(() => {}),
    )
    try {
      const info = await sm.create({})
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow(/CLI process.*did not exit/i)
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('permanent delete rejects the process monitor safety-timeout completion', async () => {
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(
      Promise.resolve({ sessionId: 'wedged', code: null, signal: null, killed: false, exitSafetyTimeout: true } as ProcessExitInfo),
    )
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const info = await sm.create({})
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      const sub = sm.subscribeGlobal()
      const iter = sub.iterable[Symbol.asyncIterator]()
      try {
        await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow(/did not exit/i)
        const event = await Promise.race([
          iter.next().then((result) => result.done ? null : result.value),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 25)),
        ])
        expect(event).toMatchObject({ kind: 'update', session: { id: info.id, running: false, terminated: true } })
      } finally {
        sub.unsubscribe()
      }
      expect(existsSync(mainPath)).toBe(true)
      expect(store.get(info.id)).toBeDefined()
    } finally {
      exitSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('a real process exit after a wait failure restores resumable metadata', async () => {
    const info = await sm.create({})
    let releaseExit!: (info: ProcessExitInfo) => void
    const exit = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exit)
    const smPrivate = sm as unknown as {
      resumeAfterProcessExit: Set<string>
      deletedSessionIds: Set<string>
      closingHandles: Map<string, Set<Promise<unknown>>>
    }
    try {
      await sm.unload(info.id, { terminated: true, reason: 'deleted' })
      smPrivate.resumeAfterProcessExit.add(info.id)
      smPrivate.deletedSessionIds.add(info.id)
      expect(store.get(info.id)?.terminated).toBe(true)

      // An early retry failure must preserve the original wait-for-exit marker.
      const readdirSpy = vi.spyOn(nodeFs, 'readdir').mockRejectedValueOnce(
        Object.assign(new Error('transcript lookup denied'), { code: 'EACCES' }),
      )
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('transcript lookup denied')
      readdirSpy.mockRestore()
      expect(smPrivate.resumeAfterProcessExit.has(info.id)).toBe(true)

      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await waitFor(() => !smPrivate.closingHandles.has(info.id))
      const resumed = await sm.resume(info.id)
      expect(resumed.running).toBe(true)
      expect(store.get(info.id)?.terminated).toBe(false)
      expect(store.get(info.id)?.terminatedReason).toBeUndefined()
    } finally {
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      exitSpy.mockRestore()
    }
  })

  it('a slow resume cannot respawn after permanent delete overtakes it', async () => {
    const info = await sm.create({})
    await sm.sleep(info.id)
    let releaseResume!: () => void
    const gate = new Promise<void>((resolve) => { releaseResume = resolve })
    let resumeReachedFinalStep = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      ensureTranscriptReconciled: (id: string) => Promise<void>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const resumeSpy = vi.spyOn(smPrivate, 'ensureTranscriptReconciled').mockImplementation(() => {
      resumeReachedFinalStep = true
      return gate
    })
    try {
      const resume = sm.resume(info.id)
      await waitFor(() => resumeReachedFinalStep)
      expect(resumeReachedFinalStep).toBe(true)
      await sm.delete(info.id, { deleteTranscript: true })
      releaseResume()
      await expect(resume).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      expect(store.get(info.id)).toBeUndefined()
      expect(existsSync(join(dir, 'transcripts', `${info.id}.ndjson`))).toBe(false)
    } finally {
      releaseResume()
      resumeSpy.mockRestore()
    }
  })

  it('a slow resume cannot respawn after an ordinary delete and real process exit', async () => {
    const info = await sm.create({})
    let releaseResume!: () => void
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve })
    let releaseExit!: (info: ProcessExitInfo) => void
    const exit = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exit)
    await sm.sleep(info.id)
    let reachedFinalStep = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      ensureTranscriptReconciled: (id: string) => Promise<void>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const resumeSpy = vi.spyOn(smPrivate, 'ensureTranscriptReconciled').mockImplementation(() => {
      reachedFinalStep = true
      return resumeGate
    })
    try {
      const resume = sm.resume(info.id)
      await waitFor(() => reachedFinalStep)
      await sm.delete(info.id)
      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      releaseResume()
      await expect(resume).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseResume()
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      resumeSpy.mockRestore()
      exitSpy.mockRestore()
    }
  })

  it('an ordinary delete supersedes an earlier resume-after-process-exit failure', async () => {
    const info = await sm.create({})
    let releaseExit!: (info: ProcessExitInfo) => void
    const exit = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exit)
    const smPrivate = sm as unknown as {
      resumeAfterProcessExit: Set<string>
      closingHandles: Map<string, Set<Promise<unknown>>>
      spawn: (id: string, opts: Options) => unknown
    }
    smPrivate.resumeAfterProcessExit.add(info.id)
    try {
      await sm.delete(info.id)
      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await waitFor(() => !smPrivate.closingHandles.has(info.id))
      expect(() => smPrivate.spawn(info.id, { resume: info.id })).toThrow(/deleted/i)
    } finally {
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      exitSpy.mockRestore()
    }
  })

  it('a slow restart cannot respawn after permanent delete overtakes it', async () => {
    const info = await sm.create({})
    let releaseRestart!: () => void
    const gate = new Promise<Options>((resolve) => { releaseRestart = () => resolve({} as Options) })
    let restartReachedOptions = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      buildResumeOpts: (session: Session) => Promise<Options>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const restartSpy = vi.spyOn(smPrivate, 'buildResumeOpts').mockImplementation(() => {
      restartReachedOptions = true
      return gate
    })
    try {
      const restart = sm.restart(info.id)
      await waitFor(() => restartReachedOptions)
      expect(restartReachedOptions).toBe(true)
      await sm.delete(info.id, { deleteTranscript: true })
      releaseRestart()
      await expect(restart).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseRestart()
      restartSpy.mockRestore()
    }
  })

  it('restart cannot respawn when delete lands during async destroy', async () => {
    const info = await sm.create({})
    let releaseDestroy!: () => void
    const gate = new Promise<void>((resolve) => { releaseDestroy = resolve })
    let destroyStarted = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      destroyProviderHandle: (id: string, handle: ProviderSessionHandle, reason?: string) => Promise<void>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const originalDestroy = smPrivate.destroyProviderHandle.bind(sm)
    let call = 0
    const destroySpy = vi.spyOn(smPrivate, 'destroyProviderHandle').mockImplementation((id, handle, reason) => {
      if (call++ === 0) {
        destroyStarted = true
        return gate
      }
      return originalDestroy(id, handle, reason)
    })
    try {
      const restart = sm.restart(info.id)
      await waitFor(() => destroyStarted)
      expect(destroyStarted).toBe(true)
      await sm.delete(info.id, { deleteTranscript: true })
      releaseDestroy()
      await expect(restart).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseDestroy()
      destroySpy.mockRestore()
    }
  })

  it('restart cannot respawn after an ordinary delete during async destroy', async () => {
    const info = await sm.create({})
    let releaseDestroy!: () => void
    const gate = new Promise<void>((resolve) => { releaseDestroy = resolve })
    let destroyStarted = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      destroyProviderHandle: (id: string, handle: ProviderSessionHandle, reason?: string) => Promise<void>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const originalDestroy = smPrivate.destroyProviderHandle.bind(sm)
    let call = 0
    const destroySpy = vi.spyOn(smPrivate, 'destroyProviderHandle').mockImplementation((id, handle, reason) => {
      if (call++ === 0) {
        destroyStarted = true
        return gate
      }
      return originalDestroy(id, handle, reason)
    })
    try {
      const restart = sm.restart(info.id)
      await waitFor(() => destroyStarted)
      expect(destroyStarted).toBe(true)
      await sm.delete(info.id)
      releaseDestroy()
      await expect(restart).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseDestroy()
      destroySpy.mockRestore()
    }
  })

  it('a resume cannot spawn while permanent delete is still awaiting the old CLI', async () => {
    const info = await sm.create({})
    let releaseResume!: () => void
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve })
    let releaseExit!: (info: ProcessExitInfo) => void
    const exit = new Promise<ProcessExitInfo>((resolve) => { releaseExit = resolve })
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get').mockReturnValue(exit)
    await sm.sleep(info.id)
    let reachedFinalStep = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      ensureTranscriptReconciled: (id: string) => Promise<void>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const resumeSpy = vi.spyOn(smPrivate, 'ensureTranscriptReconciled').mockImplementation(() => {
      reachedFinalStep = true
      return resumeGate
    })
    try {
      const resume = sm.resume(info.id)
      await waitFor(() => reachedFinalStep)
      let deleted = false
      const deletion = sm.delete(info.id, { deleteTranscript: true }).then(() => { deleted = true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(deleted).toBe(false)
      releaseResume()
      await expect(resume).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      releaseExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await deletion
    } finally {
      releaseResume()
      releaseExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      resumeSpy.mockRestore()
      exitSpy.mockRestore()
    }
  })

  it('a turn-less resume cannot fresh-respawn after permanent delete', async () => {
    const info = await sm.create({})
    await sm.sleep(info.id)
    let releaseOptions!: () => void
    const optionsGate = new Promise<void>((resolve) => { releaseOptions = resolve })
    let reachedFreshOptions = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      respawnFresh: (id: string, meta: unknown) => Promise<unknown>
      hasSdkTranscript: (meta: unknown) => Promise<boolean>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const originalRespawnFresh = smPrivate.respawnFresh.bind(sm)
    const freshSpy = vi.spyOn(smPrivate, 'respawnFresh').mockImplementation((id, meta) => {
      reachedFreshOptions = true
      return optionsGate.then(() => originalRespawnFresh(id, meta))
    })
    const transcriptSpy = vi.spyOn(smPrivate, 'hasSdkTranscript').mockResolvedValue(false)
    try {
      const resume = sm.resume(info.id)
      await waitFor(() => reachedFreshOptions)
      expect(reachedFreshOptions).toBe(true)
      await sm.delete(info.id, { deleteTranscript: true })
      releaseOptions()
      await expect(resume).rejects.toThrow(/deleted|ended/i)
      expect(mockHandles).toHaveLength(1)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseOptions()
      freshSpy.mockRestore()
      transcriptSpy.mockRestore()
    }
  })

  it('a late missing-transcript probe cannot reinsert deleted metadata', async () => {
    const info = await sm.create({})
    await sm.sleep(info.id)
    store.patch(info.id, { lastTurnAt: Date.now() })
    let releaseProbe!: () => void
    const probeGate = new Promise<boolean>((resolve) => { releaseProbe = () => resolve(false) })
    let probeStarted = false
    const smPrivate = sm as unknown as {
      deleteLockMaxWaitMs: number
      hasSdkTranscript: (meta: unknown) => Promise<boolean>
    }
    smPrivate.deleteLockMaxWaitMs = 0
    const transcriptSpy = vi.spyOn(smPrivate, 'hasSdkTranscript').mockImplementation(() => {
      probeStarted = true
      return probeGate
    })
    try {
      const resume = sm.resume(info.id)
      await waitFor(() => probeStarted)
      expect(probeStarted).toBe(true)
      await sm.delete(info.id, { deleteTranscript: true })
      releaseProbe()
      await expect(resume).rejects.toThrow(/transcript|deleted|ended/i)
      expect(store.get(info.id)).toBeUndefined()
      expect(mockHandles).toHaveLength(1)
    } finally {
      releaseProbe()
      transcriptSpy.mockRestore()
    }
  })

  it('a failed permanent delete preserves app sidecars and restores snapshot operations', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockRejectedValueOnce(new Error('transcript removal failed'))
    try {
      writeTranscriptArtifacts(dir, info.id)
      const promptUuidFile = join(dir, 'prompt-uuids', `${info.id}.json`)
      mkdirSync(join(dir, 'prompt-uuids'), { recursive: true })
      writeFileSync(promptUuidFile, '[]')
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('transcript removal failed')
      expect(existsSync(promptUuidFile)).toBe(true)
      await expect(sm.rewindFiles(info.id, 'missing', { dryRun: true })).resolves.toMatchObject({ canRewind: false })

      const smPrivate = sm as unknown as { snapshotStore: SnapshotStore }
      await smPrivate.snapshotStore.save(info.id, {
        version: 1,
        gitDir: 'shadow',
        worktree: dir,
        scope: '',
        byMessage: {},
        patches: [],
      })
      expect(await smPrivate.snapshotStore.load(info.id)).toMatchObject({ version: 1, gitDir: 'shadow' })
    } finally {
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('a sidecar failure after transcript deletion broadcasts the terminated state', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const originalUnlink = nodeFs.unlink
    const unlinkSpy = vi.spyOn(nodeFs, 'unlink')
      .mockImplementation(originalUnlink)
      .mockImplementationOnce(originalUnlink)
      .mockRejectedValueOnce(new Error('sidecar unlink failed'))
    const sub = sm.subscribeGlobal()
    const iter = sub.iterable[Symbol.asyncIterator]()
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('sidecar unlink failed')
      const event = await Promise.race([
        iter.next().then((result) => result.done ? null : result.value),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
      ])
      expect(event).toMatchObject({ kind: 'update', session: { id: info.id, terminated: true } })
      expect(event).not.toMatchObject({ kind: 'removed' })
    } finally {
      sub.unsubscribe()
      unlinkSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('permanent-delete failure updates clients and a retry still waits for process exit', async () => {
    let releaseRetryExit!: (info: ProcessExitInfo) => void
    const retryExited = new Promise<ProcessExitInfo>((resolve) => { releaseRetryExit = resolve })
    let retryMode = false
    const exitSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'processRealExit', 'get')
      .mockImplementation(() => retryMode
        ? retryExited
        : Promise.resolve({ sessionId: 'first', code: null, signal: null, killed: false }))
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockRejectedValueOnce(new Error('transcript directory locked'))
    const sub = sm.subscribeGlobal()
    const iter = sub.iterable[Symbol.asyncIterator]()
    try {
      const { mainPath, sessionDir } = writeTranscriptArtifacts(dir, info.id)
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('transcript directory locked')
      expect(store.get(info.id)).toBeDefined()
      expect(store.get(info.id)?.terminated).toBe(false)
      let restoredEvent: { kind: string; session: { terminated?: boolean } } | null = null
      for (let i = 0; i < 3 && !restoredEvent; i++) {
        const candidate = await Promise.race([
          iter.next().then((result) => result.done ? null : result.value),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 25)),
        ])
        if (candidate?.kind === 'update' && candidate.session.terminated === false) restoredEvent = candidate
      }
      expect(restoredEvent).toMatchObject({ kind: 'update', session: { id: info.id, running: false, terminated: false } })

      retryMode = true
      const retry = sm.delete(info.id, { deleteTranscript: true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      releaseRetryExit({ sessionId: info.id, code: null, signal: null, killed: false })
      await retry

      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(sessionDir)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
    } finally {
      releaseRetryExit({ sessionId: 'cleanup', code: null, signal: null, killed: false })
      sub.unsubscribe()
      exitSpy.mockRestore()
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('a failed permanent upgrade after ordinary delete re-adopts the retained transcript', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm')
    try {
      const { mainPath } = writeTranscriptArtifacts(dir, info.id)
      // Complete the real ordinary-delete path first; the permanent upgrade's
      // rollback must be able to re-adopt past its bounded tombstone.
      await sm.delete(info.id)
      await (sm as unknown as { snapshotStore: SnapshotStore }).snapshotStore.remove(info.id)
      rmSpy.mockClear()
      expect(store.get(info.id)).toBeUndefined()
      expect(existsSync(mainPath)).toBe(true)
      rmSpy.mockImplementationOnce(async () => { throw new Error('transcript directory locked') })

      const sub = sm.subscribeGlobal()
      const iter = sub.iterable[Symbol.asyncIterator]()
      try {
        await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('transcript directory locked')
        expect(store.get(info.id)).toBeDefined()
        expect(store.get(info.id)?.terminated).toBe(false)
        const event = await Promise.race([
          iter.next().then((result) => result.done ? null : result.value),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 25)),
        ])
        expect(event).toMatchObject({ kind: 'created', session: { id: info.id, terminated: false } })
      } finally {
        sub.unsubscribe()
      }
      const resumed = await sm.resume(info.id)
      expect(resumed.running).toBe(true)
    } finally {
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('rollback emits created when the index entry vanished during deletion', async () => {
    const info = await sm.create({})
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockImplementationOnce(async () => {
      store.remove(info.id)
      throw new Error('transcript directory locked')
    })
    const sub = sm.subscribeGlobal()
    const iter = sub.iterable[Symbol.asyncIterator]()
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.delete(info.id, { deleteTranscript: true })).rejects.toThrow('transcript directory locked')
      let restoredEvent: { kind: string; session: { terminated?: boolean } } | null = null
      for (let i = 0; i < 3 && !restoredEvent; i++) {
        const candidate = await Promise.race([
          iter.next().then((result) => result.done ? null : result.value),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 25)),
        ])
        if (candidate?.kind === 'created' && candidate.session.terminated === false) restoredEvent = candidate
      }
      expect(restoredEvent).toMatchObject({ kind: 'created', session: { id: info.id, terminated: false } })
    } finally {
      sub.unsubscribe()
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('delete() resolves pending permissions as deny so SDK awaiters never hang', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string; suggestions?: unknown },
    ) => Promise<{ behavior: string; message?: string }>
    expect(canUseTool).toBeTypeOf('function')
    const ctrl = new AbortController()
    const permissionPromise = canUseTool(
      'Bash',
      { command: 'ls' },
      { signal: ctrl.signal, toolUseID: 'tu-1', suggestions: [] },
    )

    // Give the manager a microtask to park the pending request.
    await tick()
    expect(sm.listPending(info.id)).toHaveLength(1)

    await sm.delete(info.id)
    const resolved = await permissionPromise
    expect(resolved.behavior).toBe('deny')
  })

  it('sleep() unloads an idle session to dormant (reversible, transcript kept)', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    // A freshly-created session with no in-flight turn is idle.
    expect(sm.get(info.id).phase).toBe('idle')
    expect(sm.get(info.id).slept).toBeFalsy()

    const slept = await sm.sleep(info.id)

    // No longer live, but persisted as non-terminated (dormant).
    expect(slept.running).toBe(false)
    expect(slept.phase).toBe('dormant')
    expect(slept.terminated).toBe(false)
    // sleep() marks the session deliberately-slept so auto-resume paths skip it.
    expect(slept.slept).toBe(true)
    const meta = store.get(info.id)
    expect(meta).toBeDefined()
    expect(meta!.terminated).toBe(false)
    expect(meta!.slept).toBe(true)
    expect(meta!.cwd).toBe(TEST_CWD)
    expect(meta!.model).toBe('m1')

    // resume() brings it back: a new Query with resume=id is spawned, and
    // clears the slept flag (the session is live again).
    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(resumed.running).toBe(true)
    expect(resumed.slept).toBe(false)
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBe(info.id)
  })

  it('sleep() rejects a working session with 409 (idle guard)', async () => {
    const info = await sm.create({})
    await sm.send(info.id, 'in-flight')
    expect(sm.get(info.id).working).toBe(true)

    await expect(sm.sleep(info.id)).rejects.toThrow(/working/)
    // The session is untouched — still live and running.
    expect(sm.get(info.id).running).toBe(true)
    expect(mockHandles).toHaveLength(1)
  })

  it('sleep() on an already-dormant session throws (not live)', async () => {
    const info = await sm.create({})
    await sm.sleep(info.id)
    // A second sleep hits requireLive → require → 404 (not in the live map).
    await expect(sm.sleep(info.id)).rejects.toThrow(/not found/)
  })

  it('resume() spawns a new Query with options.resume set to the original id', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)

    // Live map no longer contains it, but persistence does.
    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBe(info.id)
    expect(mockHandles[1].options.cwd).toBe(TEST_CWD)
    expect(mockHandles[1].options.model).toBe('m1')
    // Plain resume must NOT set sessionId — the SDK rejects sessionId
    // alongside resume unless forkSession is also set, and resume preserves
    // the existing session_id on its own anyway.
    expect(mockHandles[1].options.sessionId).toBeUndefined()
  })

  it('resume() is idempotent when the session is already live', async () => {
    const info = await sm.create({})
    const again = await sm.resume(info.id)
    expect(again.id).toBe(info.id)
    // No extra Query was spawned.
    expect(mockHandles).toHaveLength(1)
  })

  it('resume() refuses hard-terminated sessions (deleted / transcript_missing / crash_recovered_fork)', async () => {
    const info = await sm.create({})
    // Simulate the pump finishing naturally — queue a result then close.
    // This leaves terminated:true with terminatedReason:'query_ended' (a
    // TRANSIENT reason — covered by the next test). Overwrite it with a
    // hard-terminal reason to verify the guard still 410s those.
    mockHandles[0].emit({ type: 'result' })
    mockHandles[0].finish()
    await tick()
    await sm.unload(info.id)
    expect(store.get(info.id)?.terminated).toBe(true)

    for (const reason of ['deleted', 'transcript_missing', 'crash_recovered_fork'] as const) {
      const meta = store.get(info.id)!
      store.upsert({ ...meta, terminatedReason: reason })
      await expect(sm.resume(info.id)).rejects.toThrow(/ended/i)
    }
  })

  it('resume() allows resuming a transiently-terminated session when the transcript still exists', async () => {
    // Auto-recovery (crash ladder) may have failed and left the session
    // terminated with a transient reason (process crash / query error /
    // spawn failure), but the SDK transcript can still be intact on disk.
    // resume() must defer to the hasSdkTranscript probe rather than
    // hard-410-ing — the user's manual retry should succeed.
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    mockHandles[0].finish()
    await tick()
    await sm.unload(info.id)
    // Pump natural end → terminated:true, terminatedReason:'query_ended'.
    expect(store.get(info.id)?.terminated).toBe(true)
    expect(store.get(info.id)?.terminatedReason).toBe('query_ended')

    // Default mock → transcript exists on disk. The transient reason lets
    // resume() fall through to the probe, which authorises the spawn.
    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(resumed.terminated).toBe(false)
    // Resumed with `resume: id` (not a fresh respawn).
    expect(mockHandles[1].options.resume).toBe(info.id)
    expect(mockHandles[1].options.sessionId).toBeUndefined()
    // spawn()'s writeStore is a wholesale replace → the stale terminal
    // state is cleared from the persisted meta.
    const after = store.get(info.id)!
    expect(after.terminated).toBe(false)
    expect(after.terminatedReason).toBeUndefined()
    expect(after.error).toBeUndefined()
  })

  it('resume() allows resuming a GC-stuck terminated session when the transcript still exists', async () => {
    // The stuck-session GC force-unloads a wedged mid-turn session with
    // reason 'stuck'. The SDK transcript is intact on disk, so a manual
    // resume should re-spawn from it (a fresh CLI clears the wedge) — 'stuck'
    // belongs with the transient reasons, not the hard-terminal set.
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    mockHandles[0].finish()
    await tick()
    await sm.unload(info.id)
    store.upsert({ ...store.get(info.id)!, terminated: true, terminatedReason: 'stuck' })

    const resumed = await sm.resume(info.id)
    expect(resumed.terminated).toBe(false)
    const after = store.get(info.id)!
    expect(after.terminated).toBe(false)
    expect(after.terminatedReason).toBeUndefined()
  })

  it('resume() of a transiently-terminated session with a missing transcript falls back to transcript_missing 410', async () => {
    // Transient reason lets resume() past the guard, but the on-disk
    // transcript is gone — the hasSdkTranscript probe must catch it,
    // mark it transcript_missing, and 410 (mirroring the existing
    // !hasTranscript + lastTurnAt branch for non-terminated sessions).
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.unload(info.id)
    // Force a transient reason + a completed turn (so the probe's
    // markTranscriptMissing branch fires rather than respawnFresh).
    const meta = store.get(info.id)!
    store.upsert({ ...meta, terminated: true, terminatedReason: 'process_exited' })
    expect(store.get(info.id)?.lastTurnAt).toBeDefined()

    // Transcript missing on disk.
    mockGetSessionInfo.mockResolvedValueOnce(undefined)

    await expect(sm.resume(info.id)).rejects.toThrow(/missing|ended/i)
    // markTranscriptMissing overwrote the reason to transcript_missing.
    expect(store.get(info.id)?.terminatedReason).toBe('transcript_missing')
  })

  it('resume() 400s with "Working directory not found" when the session cwd is gone (no spawn)', async () => {
    // Node's spawn reports ENOENT for a missing cwd as well as a missing
    // binary. Without a pre-spawn probe the user is told to reinstall the
    // CLI while the real fault is a moved/deleted project directory.
    const gone = join(dir, 'moved-away')
    const info = await sm.create({ cwd: gone, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    const before = mockHandles.length

    await expect(sm.resume(info.id)).rejects.toThrow(/Working directory not found/)
    // The doomed Query must never be constructed.
    expect(mockHandles.length).toBe(before)
  })

  it('resume() unloads and re-spawns a live transiently-terminated zombie (crash while server is running)', async () => {
    // The pump's cleanup tail sets terminated=true but does NOT unload, so a
    // crashed session lingers in the live map as a dead zombie. resume() must
    // NOT short-circuit return that zombie (which would advertise
    // canRetryResume but do nothing) — it must unload the zombie and fall
    // through to the store/disk path to actually re-spawn. This is the
    // live-crash case (server still running), distinct from the post-restart
    // dormant case covered above.
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    mockHandles[0].finish()
    await tick()
    // The session is now a LIVE zombie: still in the map, terminated:true,
    // transient reason 'query_ended' (pump natural end, no autoResume in tests).
    const zombie = sm.get(info.id)
    expect(zombie.terminated).toBe(true)
    expect(zombie.terminatedReason).toBe('query_ended')
    expect(zombie.canRetryResume).toBe(true)

    // Default mock → transcript exists on disk. resume() unloads the zombie
    // and re-spawns with `resume: id` on a fresh handle.
    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(resumed.terminated).toBe(false)
    expect(resumed.running).toBe(true)
    expect(mockHandles[1].options.resume).toBe(info.id)
    // The stale terminal state is cleared in the persisted meta.
    expect(store.get(info.id)?.terminated).toBe(false)
    expect(store.get(info.id)?.terminatedReason).toBeUndefined()
  })

  it('resume() preserves lastTurnAt so a second resume after going dormant still works', async () => {
    // Regression: spawn() used to drop lastTurnAt from the persisted meta
    // on resume (it carried gitStartSha/fastMode/hooks
    // forward but not lastTurnAt). writeStore() is a wholesale replace,
    // not a merge, so the first resume clobbered the on-disk lastTurnAt
    // back to undefined. A bare resume emits system/init but NO `result`,
    // so the pump (which only stamps lastTurnAt on a real result) never
    // re-stamped it. When the session then went dormant again WITHOUT a
    // new completed turn, the NEXT resume tripped the `!meta.lastTurnAt`
    // guard and threw "the first turn never completed", marking the
    // session terminated — so a session could be resumed exactly once.
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    // Complete a real turn so lastTurnAt is stamped + persisted.
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.unload(info.id)
    expect(store.get(info.id)?.lastTurnAt).toBeDefined()

    // First resume: must NOT clobber the persisted lastTurnAt. Before the
    // fix, writeStore(session) here overwrote it with undefined.
    const r1 = await sm.resume(info.id)
    expect(r1.id).toBe(info.id)
    expect(store.get(info.id)?.lastTurnAt).toBeDefined()
    // The resurrected live session carries lastTurnAt forward too.
    expect(sm.get(info.id).lastTurnAt).toBeDefined()

    // Go dormant again WITHOUT a new completed turn (no result emitted on
    // the resumed session).
    await sm.unload(info.id)

    // Second resume: before the fix this threw HttpError(410, "the first
    // turn never completed") and marked the session terminated.
    const r2 = await sm.resume(info.id)
    expect(r2.id).toBe(info.id)
    expect(r2.terminated).toBe(false)
    expect(r2.lastTurnAt).toBeDefined()
  })

  it('resume() respawns a fresh conversation for a turn-less session (e.g. only ran ! commands)', async () => {
    // A session that never completed a model turn has no SDK transcript
    // (the SDK only writes ~/.claude/projects/<id>.jsonl after the first
    // `result`). The common real case: the user only ran local `!`
    // commands, whose output never enters the SDK input queue. Before the
    // restructure this dead-ended as terminated:'no_data' ("the first turn
    // never completed") — a permanent dead end whose only "recovery" was
    // "create a new session", abandoning the id / cwd / grouping.
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    // No send / no result → lastTurnAt undefined, and (simulated) no
    // transcript on disk.
    await sm.unload(info.id)
    mockGetSessionInfo.mockResolvedValueOnce(undefined)

    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(resumed.terminated).toBe(false)
    expect(resumed.running).toBe(true)
    // A new Query was spawned — as a FRESH conversation (no `resume:`),
    // reusing the session id (not a new UUID) and the original config.
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBeUndefined()
    expect(mockHandles[1].options.sessionId).toBe(info.id)
    expect(mockHandles[1].options.cwd).toBe(TEST_CWD)
    expect(mockHandles[1].options.model).toBe('m1')
  })

  it('resume() resumes normally when the transcript exists even if lastTurnAt was lost', async () => {
    // Regression for the pre-fix lastTurnAt-clobber bug's residual: a real
    // conversation whose persisted lastTurnAt got wiped to undefined (but
    // whose SDK transcript is intact on disk) must still RESUME — not
    // dead-end as terminated:'no_data'. The disk probe (hasSdkTranscript)
    // is ground truth; lastTurnAt is only a fallible proxy, so the guard
    // keys off the probe.
    const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.unload(info.id)
    expect(store.get(info.id)?.lastTurnAt).toBeDefined()

    // Simulate the clobber: wipe lastTurnAt from the persisted meta, exactly
    // as the pre-fix spawn()-drops-lastTurnAt bug did on the first resume.
    const clobbered = store.get(info.id)!
    store.upsert({ ...clobbered, lastTurnAt: undefined })
    // Default mock → transcript exists on disk (ground truth says resumable).

    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(resumed.terminated).toBe(false)
    // Resumed (resume: id), NOT respawned fresh.
    expect(mockHandles[1].options.resume).toBe(info.id)
    expect(mockHandles[1].options.sessionId).toBeUndefined()
  })

  it('setModel() updates the session and forwards to the Query', async () => {
    const info = await sm.create({ model: 'old' })
    await sm.setModel(info.id, 'new-model')
    expect(mockHandles[0].setModel).toHaveBeenCalledWith('new-model')
    expect(sm.get(info.id).model).toBe('new-model')
  })

  it('setModel() retries once when the CLI cannot confirm the model', async () => {
    const info = await sm.create({ model: 'gw/old' })
    mockHandles[0].setModel.mockRejectedValueOnce(
      new Error('Couldn\'t confirm model "gw/new" with the API. Try again, or run /model to see available models.'),
    )
    await sm.setModel(info.id, 'gw/new')
    expect(mockHandles[0].setModel).toHaveBeenCalledTimes(2)
    expect(sm.get(info.id).model).toBe('gw/new')
  })

  it('setModel() does not retry a policy refusal', async () => {
    const info = await sm.create({ model: 'gw/old' })
    // The CLI's verdict on the REQUEST (entitlement), not a transient probe
    // failure — a second attempt would only repeat it, so this must surface
    // on the first try.
    mockHandles[0].setModel.mockRejectedValue(
      new Error('set_model: model "gw/new" is not allowed on this account'),
    )
    await expect(sm.setModel(info.id, 'gw/new')).rejects.toThrow(/is not allowed/)
    expect(mockHandles[0].setModel).toHaveBeenCalledTimes(1)
    expect(sm.get(info.id).model).toBe('gw/old')
  })

  it('setModel() surfaces the CLI failure when the retry is refused too', async () => {
    const info = await sm.create({ model: 'gw/old' })
    mockHandles[0].setModel.mockRejectedValue(
      new Error('Couldn\'t confirm model "gw/new" with the API. Try again, or run /model to see available models.'),
    )
    await expect(sm.setModel(info.id, 'gw/new')).rejects.toThrow(/Couldn't confirm model "gw\/new"/)
    // Exactly one retry — not a ladder, and not zero.
    expect(mockHandles[0].setModel).toHaveBeenCalledTimes(2)
    expect(sm.get(info.id).model).toBe('gw/old')
  })

  it('setFastMode() records the intent and forwards applyFlagSettings({ fastMode }) to the Query', async () => {
    const info = await sm.create({})
    expect(info.fastMode).toBeUndefined()
    const updated = await sm.setFastMode(info.id, true)
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({ fastMode: true })
    expect(updated.fastMode).toBe(true)
    expect(sm.get(info.id).fastMode).toBe(true)
    await sm.setFastMode(info.id, false)
    expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ fastMode: false })
    expect(sm.get(info.id).fastMode).toBe(false)
  })

  it('setFastMode() persists the intent so it survives resume', async () => {
    const info = await sm.create({})
    await sm.setFastMode(info.id, true)
    await store.flush()
    expect(store.get(info.id)?.fastMode).toBe(true)
  })

  it('setEffortLevel() records the level and forwards applyFlagSettings({ effortLevel })', async () => {
    const info = await sm.create({})
    expect(info.effortLevel).toBeUndefined()
    const updated = await sm.setEffortLevel(info.id, 'low')
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'low' })
    expect(updated.effortLevel).toBe('low')
    expect(sm.get(info.id).effortLevel).toBe('low')
  })

  it("setEffortLevel() forwards 'max' (Settings typedef omits it, but the API accepts it)", async () => {
    const info = await sm.create({})
    const updated = await sm.setEffortLevel(info.id, 'max')
    expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'max' })
    expect(updated.effortLevel).toBe('max')
  })

  it('setEffortLevel() persists the level so it survives resume', async () => {
    const info = await sm.create({})
    await sm.setEffortLevel(info.id, 'xhigh')
    await store.flush()
    expect(store.get(info.id)?.effortLevel).toBe('xhigh')
  })

  // --- authoritative auto-compact facts (the CLI's own threshold) ---------
  //
  // The THRESHOLD the ContextBar renders was a local replica of a CLI-internal
  // formula with no way to tell it had drifted. getContextUsage() is the one
  // place the SDK reports the real numbers, so every call to it is harvested
  // and folded into the live snapshot (the CLI's answer wins).

  /** Reach the live Session to seed / inspect the cached usage + facts. */
  const usageStateOf = (id: string) =>
    (sm as unknown as {
      sessions: Map<string, {
        lastContextUsage?: Record<string, unknown>
        lastSdkAutoCompact?: { model: string; threshold?: number }
      }>
    }).sessions.get(id)!

  const seedSnapshot = (id: string) => {
    usageStateOf(id).lastContextUsage = {
      totalTokens: 50000,
      maxTokens: 200000,
      rawMaxTokens: 200000,
      percentage: 25,
      model: 'claude-opus-4-7',
      autoCompactThreshold: 167000,
      maxOutputTokens: 32000,
    }
  }

  it('contextUsage() harvests the CLI threshold and folds it into the live snapshot', async () => {
    const info = await sm.create({})
    seedSnapshot(info.id)
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      model: 'claude-opus-4-7',
      rawMaxTokens: 200000,
      autoCompactThreshold: 164500,
      isAutoCompactEnabled: true,
      categories: [],
    })

    await sm.contextUsage(info.id)

    expect(usageStateOf(info.id).lastSdkAutoCompact).toMatchObject({
      model: 'claude-opus-4-7',
      threshold: 164500,
    })
    // The bar switches off the derived 167000 without waiting for a turn.
    expect(sm.getCachedContextUsage(info.id)?.autoCompactThreshold).toBe(164500)
  })

  it('contextUsage() returns the harvested raw response with autoCompactEnabled mapped', async () => {
    const info = await sm.create({})
    const raw = { model: 'm', autoCompactThreshold: 1000, isAutoCompactEnabled: true, categories: [] }
    mockHandles[0].getContextUsage.mockResolvedValueOnce(raw)
    // The raw SDK field is `isAutoCompactEnabled`; we also surface it under our
    // ContextUsage key so the first paint of the orb popover knows. Everything
    // else in the payload rides through untouched.
    await expect(sm.contextUsage(info.id)).resolves.toEqual({
      ...raw,
      autoCompactEnabled: true,
    })
  })

  it('contextUsage() maps autoCompactEnabled even when the response has no model', async () => {
    // parseSdkAutoCompactFacts is model-gated (facts need a model to be
    // trustworthy) — but the boolean is still the CLI's answer and the
    // detailed-payload readers must see it either way.
    const info = await sm.create({})
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 10,
      maxTokens: 100,
      isAutoCompactEnabled: false,
      categories: [],
    })
    const usage = await sm.contextUsage(info.id) as { autoCompactEnabled?: boolean }
    expect(usage.autoCompactEnabled).toBe(false)
  })

  it('contextUsage() tolerates a response with no auto-compact fields', async () => {
    const info = await sm.create({})
    seedSnapshot(info.id)
    mockHandles[0].getContextUsage.mockResolvedValueOnce({ categories: [] })

    await sm.contextUsage(info.id)

    expect(usageStateOf(info.id).lastSdkAutoCompact).toBeUndefined()
    expect(sm.getCachedContextUsage(info.id)?.autoCompactThreshold).toBe(167000)
  })

  it('setModel() drops facts computed for the previous model', async () => {
    const info = await sm.create({})
    seedSnapshot(info.id)
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      model: 'claude-opus-4-7',
      autoCompactThreshold: 164500,
      isAutoCompactEnabled: true,
      categories: [],
    })
    await sm.contextUsage(info.id)
    expect(usageStateOf(info.id).lastSdkAutoCompact).toBeDefined()

    await sm.setModel(info.id, 'claude-haiku-4-7')

    expect(usageStateOf(info.id).lastSdkAutoCompact).toBeUndefined()
  })

  // --- turn-end context-usage reconciliation -------------------------------
  //
  // On aggregate-reporting backends (SDK 0.3.278 + e.g. mify proxies) a
  // result's top-level `usage` is the turn's BILLING SUM across all API calls,
  // so the pump's empty-iterations fallback used to inflate the bar by the
  // call count — a real session cached 995,023/1M = 99.5% while the CLI's own
  // accounting said 16%. The derivation now REFUSES that wire entirely, and
  // every non-empty result that fails to yield a snapshot fires one background
  // getContextUsage() probe whose answer (the CLI's own lens) feeds the bar.

  /** An aggregate-reporting result: usage sums a ~35-call turn, iterations
   *  empty → liteContextUsageFromResult refuses the wire (returns null), so
   *  the pump fires the reconcile dep for it. */
  const emitAggregateResult = () => {
    mockHandles[0].emit({
      type: 'result',
      session_id: 'unused',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      uuid: 'r-agg',
      usage: {
        input_tokens: 81551,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 913472,
        iterations: [],
      },
      modelUsage: { 'zhipuai/glm-5.3-flash': { contextWindow: 1000000, maxOutputTokens: 32000 } },
    })
  }

  /** Seed the polluted aggregate snapshot the pump would have cached before
   *  the derive gate existed — the state every reconcile test starts from. */
  const seedAggregateSnapshot = (id: string) => {
    usageStateOf(id).lastContextUsage = {
      totalTokens: 995023,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      percentage: 99.5023,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      maxOutputTokens: 32000,
    }
  }

  it('a result fires a background reconcile probe that corrects the cached snapshot', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)
    emitAggregateResult()
    await tick()
    // Precondition: the derive gate refused the aggregate, so the polluted
    // seed is untouched.
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(995023)

    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      categories: [],
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      percentage: 16,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      isAutoCompactEnabled: true,
      apiUsage: null,
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()

    // The probe asked for the cheap summary (no per-category token-count calls).
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledWith({ detail: 'summary' })
    const usage = sm.getCachedContextUsage(info.id)
    expect(usage!.totalTokens).toBe(155641)
    expect(usage!.maxTokens).toBe(1000000)
    expect(usage!.percentage).toBeCloseTo((155641 / 1000000) * 100, 5)
    expect(usage!.model).toBe('zhipuai/glm-5.3-flash')
    expect(usage!.autoCompactThreshold).toBe(967000)
    // maxOutputTokens carries forward (model limit, not a billing sum); the
    // per-call buckets do NOT — `last`'s are billing sums on this wire and
    // the summary response reported no apiUsage.
    expect(usage!.maxOutputTokens).toBe(32000)
    expect(usage!.cacheReadTokens).toBeUndefined()
    expect(usage!.degraded).toBeUndefined()
  })

  it('a failing reconcile probe leaves the derived snapshot and clears the in-flight flag', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)

    mockHandles[0].getContextUsage.mockRejectedValueOnce(new Error('subprocess busy'))
    emitAggregateResult()
    for (let i = 0; i < 5; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(995023)

    // The flag cleared → the NEXT result's probe still fires and lands.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(155641)
  })

  it('the reconcile probe is skipped while one is already in flight', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)

    let resolveProbe: (v: unknown) => void = () => {}
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockReturnValueOnce(new Promise((res) => { resolveProbe = res }))
    emitAggregateResult()
    for (let i = 0; i < 5; i++) await tick()

    // A second result arrives while the first probe is still open — no
    // second control request piles onto the subprocess.
    emitAggregateResult()
    for (let i = 0; i < 5; i++) await tick()
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledTimes(1)

    resolveProbe({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(155641)
  })

  it('the reconcile probe runs even with a turn still pending (queued-input sessions never idle)', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)

    // Simulate the queued-input state: the pump keeps pendingTurns=1 across
    // back-to-back turns, so a pendingTurns skip would starve the correction
    // forever (the exact 73a4960a scenario).
    const s = usageStateOf(info.id) as unknown as { pendingTurns: number }
    s.pendingTurns = 1

    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    // Fire the private reconcile directly (the dep path is covered above);
    // the point is the guard: pendingTurns must NOT skip it.
    ;(sm as unknown as { reconcileContextUsage: (s: unknown) => void }).reconcileContextUsage(s)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()

    expect(mockHandles[0].getContextUsage).toHaveBeenCalledWith({ detail: 'summary' })
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(155641)
  })

  it('a threshold-less reconcile response preserves the CLI threshold the correction carried', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)

    // Probe 1 reports the CLI's OWN threshold — 800000, distinct from the
    // local formula's 967000 for a 1M/32k window.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 800000,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.autoCompactThreshold).toBe(800000)

    // Probe 2's response omits autoCompactThreshold (e.g. auto-compact
    // disabled at the CLI): the threshold fold must NOT replace the carried
    // CLI number with the local formula (967000).
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 160000,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 160000; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(160000)
    expect(sm.getCachedContextUsage(info.id)?.autoCompactThreshold).toBe(800000)
  })

  it('a stale reconcile response never overwrites a newer snapshot', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)

    // Hold a probe open against the CURRENT snapshot object…
    let resolveProbe: (v: unknown) => void = () => {}
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockReturnValueOnce(new Promise((res) => { resolveProbe = res }))
    ;(sm as unknown as { reconcileContextUsage: (s: unknown) => void })
      .reconcileContextUsage(usageStateOf(info.id))
    for (let i = 0; i < 5; i++) await tick()

    // …then the snapshot is replaced while it is in flight (a concurrent
    // updater — e.g. a resume re-seed — landing between fire and response;
    // control requests have no SDK-side timeout, so this ordering is real).
    // Give the new snapshot DIFFERENT numbers so the two are distinguishable.
    usageStateOf(info.id).lastContextUsage = {
      totalTokens: 600000,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      percentage: 60,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
    }
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(600000)

    // The stale response lands — it must NOT drag the bar backwards — and
    // its skip RE-ARMS a fresh probe against the newest snapshot (without
    // the re-arm, a burst of concurrent updates would starve corrections
    // forever). Both payloads are distinctive: a guard failure would land
    // 111111, the re-armed probe's answer lands 155641. Queue the re-arm's
    // answer BEFORE resolving — the cascade runs inside one microtask drain.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    resolveProbe({
      totalTokens: 111111,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(155641)
  })

  /** Seed shape helper for tests that mutate the snapshot object identity. */
  const seedAggregateSnapshotShape = () => ({
    totalTokens: 995023,
    maxTokens: 1000000,
    rawMaxTokens: 1000000,
    percentage: 99.5023,
    model: 'zhipuai/glm-5.3-flash',
    autoCompactThreshold: 967000,
    maxOutputTokens: 32000,
  })

  it('caps stale re-arms so a churning snapshot cannot loop control requests', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)
    // Settle + clear the spawn-time seed probe so the call counts below
    // belong to the reconcile probe alone.
    for (let i = 0; i < 10; i++) await tick()
    mockHandles[0].getContextUsage.mockClear()

    // Four held promises: the direct fire consumes the first; each stale
    // resolve re-arms once, consuming the next. After the 3rd re-arm (cap)
    // the 4th stale resolve must NOT fire a 5th probe.
    const holders: Array<(v: unknown) => void> = []
    for (let i = 0; i < 4; i++) {
      mockHandles[0].getContextUsage.mockReturnValueOnce(
        new Promise((res) => { holders.push(res) }),
      )
    }
    ;(sm as unknown as { reconcileContextUsage: (s: unknown) => void })
      .reconcileContextUsage(usageStateOf(info.id))
    for (let i = 0; i < 5; i++) await tick()
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledTimes(1)

    const resolveStale = (total: number) => {
      holders.shift()!({
        totalTokens: total,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        model: 'zhipuai/glm-5.3-flash',
        autoCompactThreshold: 967000,
        categories: [],
      })
    }

    // Each cycle: the snapshot is replaced by a concurrent updater FIRST
    // (making the held probe stale), then the probe resolves with a
    // distinctive garbage reading (111xxx) the staleness guard must skip.
    // The re-arm then targets the newest snapshot.
    const churn = (total: number) => {
      usageStateOf(info.id).lastContextUsage = { ...seedAggregateSnapshotShape(), totalTokens: total }
    }

    churn(600000)
    resolveStale(111100)
    for (let i = 0; i < 8 && mockHandles[0].getContextUsage.mock.calls.length < 2; i++) await tick()

    churn(610000)
    resolveStale(111200)
    for (let i = 0; i < 8 && mockHandles[0].getContextUsage.mock.calls.length < 3; i++) await tick()

    churn(620000)
    resolveStale(111300)
    for (let i = 0; i < 8 && mockHandles[0].getContextUsage.mock.calls.length < 4; i++) await tick()

    churn(630000)
    resolveStale(111400)
    for (let i = 0; i < 10; i++) await tick()

    // Cap hit after 3 re-arms: exactly 4 probes for the one initial fire; the
    // garbage 111400 never landed and the newest churned snapshot stands.
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledTimes(4)
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(630000)
  })

  it('an identical reconcile reading does not replace the cached snapshot (no churn)', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)
    // First correction lands (fresh numbers).
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    const before = usageStateOf(info.id).lastContextUsage

    // A second probe returning the SAME totals must not replace the object
    // (no redundant broadcast) — steady-state turns that only consumed
    // cached reads hit this every turn.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 10; i++) await tick()
    expect(usageStateOf(info.id).lastContextUsage).toBe(before)
  })

  it('a solo autoCompactEnabled flip still replaces the snapshot (not swallowed by no-churn)', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)
    // First correction lands with auto-compact ON.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      isAutoCompactEnabled: true,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.autoCompactEnabled !== true; i++) await tick()

    // Same totals / window / model / threshold — only enabled flips off.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      isAutoCompactEnabled: false,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.autoCompactEnabled !== false; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.autoCompactEnabled).toBe(false)
  })

  it('a wedged reconcile probe times out, frees the in-flight flag, and ignores the late resolve', async () => {
    const info = await sm.create({})
    seedAggregateSnapshot(info.id)

    let neverResolve: (v: unknown) => void = () => {}
    mockHandles[0].getContextUsage.mockReturnValueOnce(new Promise((res) => { neverResolve = res }))
    // Fire the reconcile directly with a tiny timeout (the default is 10s —
    // far too slow for a test; the value itself is not what's under test).
    const session = usageStateOf(info.id)
    ;(sm as unknown as { reconcileContextUsage: (s: unknown, timeoutMs?: number) => void })
      .reconcileContextUsage(session, 30)
    // Poll for the timeout to land — no fixed wall-clock sleep (flake risk
    // under loaded CI); bounded at ~3000 polls worst case. NOTE: the poll
    // must be setTimeout(0)-based — an unref'd (or even ref'd) setTimeout
    // NEVER fires while a setImmediate chain is spinning in this
    // environment (measured: 3000 immediates starve a 30ms timer), so the
    // suite's setImmediate tick() would hang here forever.
    const tickMs = () => new Promise((r) => setTimeout(r, 0))
    const flagState = () =>
      (usageStateOf(info.id) as unknown as { contextUsageProbeInFlight?: boolean }).contextUsageProbeInFlight
    for (let i = 0; i < 3000 && flagState() !== false; i++) await tickMs()

    // The timeout freed the flag instead of wedging it for the session's life.
    expect(flagState()).toBe(false)
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(995023)

    // The eventually-resolving subprocess answer must be ignored…
    neverResolve({ totalTokens: 777777, maxTokens: 1000000, model: 'zhipuai/glm-5.3-flash', categories: [] })
    for (let i = 0; i < 5; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(995023)

    // …and the next result's probe still fires and lands.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      categories: [],
    })
    emitAggregateResult()
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(155641)
  })

  // --- zero-turn context-usage seed (init handshake) ------------------------
  //
  // A brand-new session has no `result` yet, so the pump's result-derivation
  // path (and the subscribe seed, which serves the CACHE) can never paint the
  // Context bar. The manager now fires ONE background getContextUsage() probe
  // when the init handshake lands, seeding the snapshot the WS path serves.

  /** The SDK's own answer for a fresh session: system prompt + tools already
   *  occupy real tokens even at zero turns. */
  const freshSessionUsage = {
    categories: [],
    totalTokens: 62000,
    maxTokens: 200000,
    rawMaxTokens: 200000,
    percentage: 31,
    model: 'claude-sonnet-4-5',
    autoCompactThreshold: 167000,
    isAutoCompactEnabled: true,
    apiUsage: null,
  }

  const emitInit = (id: string) => {
    mockHandles[0].emit({ type: 'system', subtype: 'init', session_id: id, uuid: 'init-1', model: 'claude-sonnet-4-5' })
  }

  /** Settle the spawn-time seed probe: create() now fires it synchronously
   *  (default {} mock → refused, in-flight flag released after a microtask
   *  chain, cooldown stamp set). Every seed scenario below must start from
   *  that quiescent state, or its mock queue gets consumed by whichever
   *  probe happens to fire. The cooldown stamp is reset so scenarios that
   *  seed manually aren't rate-limited by the spawn attempt. */
  const settleSpawnProbe = async (id: string) => {
    for (let i = 0; i < 10; i++) await tick()
    ;(usageStateOf(id) as unknown as { lastContextUsageSeedAt?: number }).lastContextUsageSeedAt = 0
  }

  it('init landing fires a background seed probe that paints the zero-turn bar', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    const sub = sm.subscribeContextUsage(info.id)!
    const it = sub.iterable[Symbol.asyncIterator]()
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockResolvedValueOnce(freshSessionUsage)
    emitInit(info.id)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()

    // The probe asked for the cheap summary (no per-category token-count calls).
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledTimes(1)
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledWith({ detail: 'summary' })
    // The CLI's own numbers seeded the cache…
    const usage = sm.getCachedContextUsage(info.id)
    expect(usage!.totalTokens).toBe(62000)
    expect(usage!.maxTokens).toBe(200000)
    expect(usage!.model).toBe('claude-sonnet-4-5')
    expect(usage!.autoCompactThreshold).toBe(167000)
    expect(usage!.source).toBe('probe')
    // …and the already-attached tab received the snapshot live (bar paints).
    const pushed = (await it.next()).value as { totalTokens?: number }
    expect(pushed.totalTokens).toBe(62000)
    sub.unsubscribe()
  })

  it('a zero-total seed answer paints the window so the FIRST turn refreshes mid-turn (native)', async () => {
    // Native's getContextUsage totalTokens comes from lastUsage, which is
    // turn-end accounting — before the first turn it is always 0. The seed
    // must still paint the resolved window: the pump's mid-turn assistant
    // derivation needs a cached denominator, and without one a fresh native
    // session's bar stayed empty until its first turn-end reconcile probe.
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    const sub = sm.subscribeContextUsage(info.id)!
    const it = sub.iterable[Symbol.asyncIterator]()
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      totalTokens: 0,
      maxTokens: 1000000,
      model: 'vendor/model',
      autoCompactThreshold: 900000,
    })
    emitInit(info.id)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()
    const seeded = sm.getCachedContextUsage(info.id)
    expect(seeded!.totalTokens).toBe(0)
    expect(seeded!.maxTokens).toBe(1000000)
    expect(seeded!.autoCompactThreshold).toBe(900000)
    const pushed = (await it.next()).value as { totalTokens?: number }
    expect(pushed.totalTokens).toBe(0)

    // The first turn's opening assistant frame now refreshes the bar instead
    // of being refused for lack of a cached window.
    mockHandles[0].emit({
      type: 'assistant',
      session_id: info.id,
      uuid: 'a-1',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        model: 'vendor/model',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 20 },
      },
    })
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens === 0; i++) await tick()
    const refreshed = sm.getCachedContextUsage(info.id)
    expect(refreshed!.totalTokens).toBe(5100)
    expect(refreshed!.source).toBe('assistant')
    sub.unsubscribe()
  })

  it('a garbage seed answer leaves the cache empty and the session unharmed', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    // Default mock resolves {} — liteContextUsageFromSdkUsage refuses it.
    emitInit(info.id)
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()
  })

  it('a rejected seed probe is silent and does not wedge later usage updates', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    mockHandles[0].getContextUsage.mockRejectedValueOnce(new Error('subprocess busy'))
    emitInit(info.id)
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()

    // The first real result still lands its derivation normally.
    mockHandles[0].emit({
      type: 'result',
      session_id: info.id,
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      uuid: 'r-1',
      usage: {
        input_tokens: 90_000,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        iterations: [
          { type: 'message', input_tokens: 90_000, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 500 },
        ],
      },
      modelUsage: { 'claude-sonnet-4-5': { contextWindow: 200_000, maxOutputTokens: 64_000 } },
    })
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(90_000)
  })

  it('the seed probe is skipped while a turn is already pending (resume with queued input)', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    await sm.send(info.id, 'hi')
    mockHandles[0].getContextUsage.mockClear()
    emitInit(info.id)
    for (let i = 0; i < 10; i++) await tick()
    // Mid-turn: the seed stands down; the turn's own result will snapshot.
    expect(mockHandles[0].getContextUsage).not.toHaveBeenCalled()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()
  })

  it('a delayed seed response never overwrites a newer turn-derived snapshot', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    // Seed probe fired at init and HANGS (control responses have no SDK-side
    // timeout — the reason every probe races its own 10s timer).
    let resolveSeed: (v: unknown) => void = () => {}
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockReturnValueOnce(new Promise((res) => { resolveSeed = res }))
    emitInit(info.id)
    for (let i = 0; i < 5; i++) await tick()

    // The user sends; turn 1 completes and the pump derives a FRESH snapshot
    // from the result (90k — the pre-turn seed answer would say 62k).
    mockHandles[0].emit({
      type: 'result',
      session_id: info.id,
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      uuid: 'r-1',
      usage: {
        input_tokens: 90_000,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        iterations: [
          { type: 'message', input_tokens: 90_000, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 500 },
        ],
      },
      modelUsage: { 'claude-sonnet-4-5': { contextWindow: 200_000, maxOutputTokens: 64_000 } },
    })
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens === undefined; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(90_000)

    // The stale pre-turn seed answer lands afterwards — it must NOT drag the
    // bar backwards (the reconcile probe's lastAtFire guard, mirrored here).
    resolveSeed(freshSessionUsage)
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(90_000)
  })

  it('a seed still in flight does not block turn-1 reconcile on the aggregate wire', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    // Seed probe in flight when turn 1 completes…
    let resolveSeed: (v: unknown) => void = () => {}
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockReturnValueOnce(new Promise((res) => { resolveSeed = res }))
    emitInit(info.id)
    for (let i = 0; i < 5; i++) await tick()

    // …an aggregate-reporting result whose derivation the pump refuses — the
    // reconcile probe is the bar's ONLY corrector there.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      categories: [],
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      percentage: 16,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      isAutoCompactEnabled: true,
      apiUsage: null,
    })
    // The reconcile's own staleness re-arm (the seed's answer landing in
    // between invalidates its fire-time identity) consumes one more.
    mockHandles[0].getContextUsage.mockResolvedValueOnce({
      categories: [],
      totalTokens: 155641,
      maxTokens: 1000000,
      rawMaxTokens: 1000000,
      percentage: 16,
      model: 'zhipuai/glm-5.3-flash',
      autoCompactThreshold: 967000,
      isAutoCompactEnabled: true,
      apiUsage: null,
    })
    emitAggregateResult()
    for (let i = 0; i < 5; i++) await tick()

    resolveSeed(freshSessionUsage)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id)?.totalTokens !== 155641; i++) await tick()
    // The CLI-accurate correction for turn 1 landed (not the stale 62k seed).
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(155641)
  })

  it('a completed turn whose own snapshots all failed voids the stale seed answer', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    let resolveSeed: (v: unknown) => void = () => {}
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockReturnValueOnce(new Promise((res) => { resolveSeed = res }))
    emitInit(info.id)
    for (let i = 0; i < 5; i++) await tick()

    // Turn 1 completes on the aggregate wire: the derivation refuses it, the
    // reconcile probe fires and FAILS (a busy subprocess delaying
    // control_response — the failure class the probe timers defend against).
    mockHandles[0].getContextUsage.mockRejectedValueOnce(new Error('control timeout'))
    emitAggregateResult()
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()

    // The seed's pre-turn answer lands last. The turn DID happen — the
    // zero-turn reading must not paint itself as post-turn truth.
    resolveSeed(freshSessionUsage)
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()
  })

  it('spawning a session fires the seed probe immediately (no init-frame dependency)', async () => {
    // The mify-proxy backend can delay the pump's `system/init` frame by
    // minutes (or forever) while control requests answer in ~2s — the seed
    // must therefore fire at spawn, not wait for init.
    const info = await sm.create({})
    // The spawn-time probe is the first control call of the session's life.
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledWith({ detail: 'summary' })

    // A valid answer seeds the bar (queue one for the next probe; the spawn
    // probe consumed the default {} mock and was refused).
    await settleSpawnProbe(info.id)
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockResolvedValueOnce(freshSessionUsage)
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(62000)
  })

  it('ensureContextUsageSeed() stands down when the cache already holds a snapshot', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    mockHandles[0].getContextUsage.mockClear()
    mockHandles[0].getContextUsage.mockResolvedValueOnce(freshSessionUsage)
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).not.toBeNull()

    // A second call (another tab subscribing) must not re-probe.
    mockHandles[0].getContextUsage.mockClear()
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 5; i++) await tick()
    expect(mockHandles[0].getContextUsage).not.toHaveBeenCalled()
  })

  it('ensureContextUsageSeed() is a no-op for an unknown session', () => {
    expect(() => sm.ensureContextUsageSeed('ghost')).not.toThrow()
  })

  it('ensureContextUsageSeed() rate-limits repeated attempts while the cache stays empty', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    mockHandles[0].getContextUsage.mockClear()

    // A rejected probe leaves the cache empty…
    mockHandles[0].getContextUsage.mockRejectedValueOnce(new Error('backend down'))
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()

    // …but the attempt stamps the session: an immediate re-trigger (another
    // tab subscribing) must not pile another probe onto a backend that just
    // refused one.
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 5; i++) await tick()
    expect(mockHandles[0].getContextUsage).toHaveBeenCalledTimes(1)

    // Once the cooldown window has passed, the next subscribe retries —
    // this is the self-heal path for a backend that recovered.
    ;(usageStateOf(info.id) as unknown as { lastContextUsageSeedAt?: number }).lastContextUsageSeedAt = Date.now() - 60_000
    mockHandles[0].getContextUsage.mockResolvedValueOnce(freshSessionUsage)
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(62000)
  })

  it('a mid-turn seed attempt is skipped WITHOUT consuming the cooldown window', async () => {
    const info = await sm.create({})
    await settleSpawnProbe(info.id)
    mockHandles[0].getContextUsage.mockClear()

    // Subscribe while a turn is pending: the seed must stand down AND leave
    // the cooldown unstamped — otherwise the post-turn self-heal would wait
    // 15s for an attempt that never ran.
    await sm.send(info.id, 'hi')
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 5; i++) await tick()
    expect(mockHandles[0].getContextUsage).not.toHaveBeenCalled()

    // Turn completes on the aggregate wire; its reconcile fails too, so the
    // cache is still empty and the seed is the only remaining source.
    mockHandles[0].getContextUsage.mockRejectedValueOnce(new Error('control timeout'))
    emitAggregateResult()
    for (let i = 0; i < 10; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)).toBeNull()

    // The immediate post-turn subscribe must probe NOW, not in 15s.
    mockHandles[0].getContextUsage.mockResolvedValueOnce(freshSessionUsage)
    sm.ensureContextUsageSeed(info.id)
    for (let i = 0; i < 20 && sm.getCachedContextUsage(info.id) === null; i++) await tick()
    expect(sm.getCachedContextUsage(info.id)?.totalTokens).toBe(62000)
  })

  // --- thinking config (Options.thinking at spawn + setMaxThinkingTokens live) ---

  it("setThinking() maps adaptive → null and forwards setMaxThinkingTokens(null, undefined) — absent display keeps the current mode", async () => {
    const info = await sm.create({})
    const updated = await sm.setThinking(info.id, { type: 'adaptive' })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(null, undefined)
    expect(updated.thinking).toEqual({ type: 'adaptive' })
    expect(sm.get(info.id).thinking).toEqual({ type: 'adaptive' })
  })

  it("setThinking() maps disabled → (0, undefined)", async () => {
    const info = await sm.create({})
    await sm.setThinking(info.id, { type: 'disabled' })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(0, undefined)
  })

  it("setThinking() maps enabled N → (N, undefined)", async () => {
    const info = await sm.create({})
    const updated = await sm.setThinking(info.id, { type: 'enabled', budgetTokens: 16384 })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(16384, undefined)
    expect(updated.thinking).toEqual({ type: 'enabled', budgetTokens: 16384 })
  })

  it("setThinking() clears the display back to the API default only via the explicit clearDisplay opt", async () => {
    const info = await sm.create({})
    await sm.setThinking(info.id, { type: 'adaptive' }, { clearDisplay: true })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenLastCalledWith(null, null)
  })

  it("setThinking() forwards display as the 2nd param", async () => {
    const info = await sm.create({})
    const updated = await sm.setThinking(info.id, { type: 'adaptive', display: 'omitted' })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(null, 'omitted')
    expect(updated.thinking).toEqual({ type: 'adaptive', display: 'omitted' })

    await sm.setThinking(info.id, { type: 'enabled', budgetTokens: 8192, display: 'summarized' })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(8192, 'summarized')
    expect(sm.get(info.id).thinking).toEqual({ type: 'enabled', budgetTokens: 8192, display: 'summarized' })
  })

  it("setThinking() forwards display 'highlights' (SDK 0.3.295) as the 2nd param", async () => {
    const info = await sm.create({})
    const updated = await sm.setThinking(info.id, { type: 'adaptive', display: 'highlights' })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(null, 'highlights')
    expect(updated.thinking).toEqual({ type: 'adaptive', display: 'highlights' })
  })

  it("spawn strips display:'highlights' from Options.thinking (spawn union is summarized|omitted only) and re-applies it post-spawn", async () => {
    // Cast: 'highlights' is deliberately NOT in the SDK spawn-time
    // ThinkingConfig union — it arrives here from the persisted intent, and
    // the strip under test is what keeps the spawn options type-honest.
    await sm.create({ thinking: { type: 'enabled', budgetTokens: 8192, display: 'highlights' } as unknown as Options['thinking'] })
    // Spawn options carry the budget intent but NOT the highlights display.
    expect(mockHandles[0].options.thinking).toEqual({ type: 'enabled', budgetTokens: 8192 })
    // Post-spawn re-apply RE-STATES the spawn-time budget explicitly (the
    // same N the spawn options carry) rather than relying on null's
    // "reset to the spawn-time budget" defaulting.
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(8192, 'highlights')
  })

  it("spawn re-applies highlights with tokens null for adaptive (no budget to restate)", async () => {
    await sm.create({ thinking: { type: 'adaptive', display: 'highlights' } as unknown as Options['thinking'] })
    expect(mockHandles[0].options.thinking).toEqual({ type: 'adaptive' })
    expect(mockHandles[0].setMaxThinkingTokens).toHaveBeenCalledWith(null, 'highlights')
  })

  it('readMcpAppResource() delegates to the handle readMcpResource (MCP Apps ui:// read)', async () => {
    const info = await sm.create({})
    const r = await sm.readMcpAppResource(info.id, 'basic', 'ui://get-time/mcp-app.html') as {
      contents?: Array<{ uri?: string; mimeType?: string }>
    }
    expect(mockHandles[0].readMcpResource).toHaveBeenCalledWith('basic', 'ui://get-time/mcp-app.html')
    expect(r.contents?.[0]).toMatchObject({ uri: 'ui://get-time/mcp-app.html', mimeType: 'text/html;profile=mcp-app' })
  })

  it("spawn forwards non-highlights thinking displays verbatim (no strip, no post-spawn re-apply)", async () => {
    await sm.create({ thinking: { type: 'adaptive', display: 'summarized' } })
    expect(mockHandles[0].options.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(mockHandles[0].setMaxThinkingTokens).not.toHaveBeenCalled()
  })

  it('setCwd() relocates the workspace and clears a stale spawn_failed error', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    // Simulate the spawn_failed aftermath we are recovering from.
    const stale = store.get(info.id)!
    store.upsert({
      ...stale,
      terminated: false,
      terminatedReason: 'spawn_failed',
      error: 'Working directory not found: /gone',
    })

    const next = join(dir, 'moved', 'web')
    mkdirSync(next, { recursive: true })
    const updated = await sm.setCwd(info.id, next)

    expect(updated.cwd).toBe(next)
    expect(store.get(info.id)!.cwd).toBe(next)
    // A workspace fix is exactly how the user clears this class of failure.
    expect(store.get(info.id)!.error).toBeUndefined()
    expect(store.get(info.id)!.terminatedReason).toBeUndefined()
    // Git anchors belong to the OLD tree and must not keep grouping this
    // session with the previous repo's snapshots.
    expect(store.get(info.id)!.repoRoot).toBeUndefined()
    expect(store.get(info.id)!.gitStartSha).toBeUndefined()
  })

  it('setCwd() 409s on a running session (the live CLI keeps its spawn cwd)', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    const next = join(dir, 'moved')
    mkdirSync(next, { recursive: true })
    await expect(sm.setCwd(info.id, next)).rejects.toThrow(/sleep it first/)
    expect(store.get(info.id)!.cwd ?? sm.get(info.id).cwd).toBe(dir)
  })

  it('setCwd() relocates during the clean-exit auto-resume window (no live CLI)', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    const internals = sm as unknown as { sessions: Map<string, { exiting: boolean }> }
    // The clean-exit handler marks `exiting` before cleanupPump's autoResume
    // gets to respawn — `running` is stale-true across that window, but the
    // CLI is already gone and the pending respawn reads session.cwd fresh.
    internals.sessions.get(info.id)!.exiting = true
    const next = join(dir, 'moved')
    mkdirSync(next, { recursive: true })
    const updated = await sm.setCwd(info.id, next)
    expect(updated.cwd).toBe(next)
  })

  it('setCwd() 400s when the directory does not exist', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    return (async () => {
      await tick()
      await sm.unload(info.id)
      await expect(sm.setCwd(info.id, join(dir, 'no-such-subdir'))).rejects.toThrow(
        /Working directory not found/,
      )
      expect(store.get(info.id)!.cwd).toBe(dir)
    })()
  })

  it('setCwd() 400s on an empty cwd string', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    return (async () => {
      await tick()
      await sm.unload(info.id)
      await expect(sm.setCwd(info.id, '')).rejects.toThrow(/Working directory not found/)
    })()
  })

  it('setCwd() un-kills a transcript_missing session (relocating is the recovery)', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    // The pre-id-scoped hasTranscript bug used to mark relocated sessions
    // transcript_missing. PATCH cwd must let the id-scoped probe retry.
    store.upsert({
      ...store.get(info.id)!,
      terminated: true,
      terminatedReason: 'transcript_missing',
    })
    const next = join(dir, 'moved')
    mkdirSync(next, { recursive: true })
    const updated = await sm.setCwd(info.id, next)
    expect(updated.terminated).toBe(false)
    expect(store.get(info.id)!.terminated).toBe(false)
    expect(store.get(info.id)!.terminatedReason).toBeUndefined()
  })

  it('setCwd() 400s when the path is a file, not a directory', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    const file = join(dir, 'notes.txt')
    writeFileSync(file, 'x')
    return (async () => {
      await tick()
      await sm.unload(info.id)
      await expect(sm.setCwd(info.id, file)).rejects.toThrow(/Working directory not found/)
    })()
  })

  it('resume() after setCwd still finds the transcript (probe is id-scoped, not cwd-scoped)', async () => {
    // Regression for the relocate path: hasTranscript used to pass `dir:
    // meta.cwd`, so after PATCH cwd the probe looked in the NEW path's
    // encoded projects/ subtree, missed the jsonl under the OLD encoding,
    // and markTranscriptMissing permanently killed the session.
    const info = await sm.create({ cwd: dir, model: 'm1' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    await sm.unload(info.id)

    const next = join(dir, 'moved')
    mkdirSync(next, { recursive: true })
    await sm.setCwd(info.id, next)
    mockGetSessionInfo.mockClear()

    const resumed = await sm.resume(info.id)
    expect(resumed.id).toBe(info.id)
    expect(mockGetSessionInfo).toHaveBeenCalled()
    // Id-scoped: no `dir` argument that would scope the lookup to `next`.
    const probeArgs = mockGetSessionInfo.mock.calls[0]
    expect(probeArgs?.[1]?.dir).toBeUndefined()
    expect(store.get(info.id)?.terminatedReason).not.toBe('transcript_missing')
  })

  it('setCwd() during a resume waits for it, then 409s on the now-live session', async () => {
    // TOCTOU: doResume reads meta, awaits (transcript/history/MCP), then
    // spawn() writeStores a WHOLESALE replace from that earlier snapshot.
    // A PATCH cwd landing in the await window would be silently reverted.
    // The per-session op lock queues it behind the resume instead; once the
    // resume has spawned, the session is live and the dormant-only guard
    // refuses the relocate.
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)

    let releaseProbe!: () => void
    mockGetSessionInfo.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseProbe = () => resolve({ sessionId: info.id })
        }),
    )

    const next = join(dir, 'moved')
    mkdirSync(next, { recursive: true })

    const resuming = sm.resume(info.id)
    await tick() // doResume is now parked on the transcript probe

    let settled = false
    const relocating = sm.setCwd(info.id, next)
    void relocating.then(() => { settled = true }, () => { settled = true })
    await tick()
    // Queued behind the resume — neither applied nor refused yet.
    expect(settled).toBe(false)
    expect(store.get(info.id)!.cwd).toBe(dir)

    releaseProbe()
    await resuming
    await expect(relocating).rejects.toThrow(/sleep it first/)
    expect(store.get(info.id)!.cwd).toBe(dir)
    // Once dormant again, a relocate works.
    await sm.unload(info.id)
    expect((await sm.setCwd(info.id, next)).cwd).toBe(next)
    expect(store.get(info.id)!.cwd).toBe(next)
  })

  it('rename() during a resume waits for it, then applies to the live session', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)

    let releaseProbe!: () => void
    mockGetSessionInfo.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseProbe = () => resolve({ sessionId: info.id })
        }),
    )

    const resuming = sm.resume(info.id)
    await tick()

    let settled = false
    const renaming = sm.rename(info.id, 'Renamed mid-resume')
    void renaming.then(() => { settled = true }, () => { settled = true })
    await tick()
    expect(settled).toBe(false)
    expect(store.get(info.id)!.title).not.toBe('Renamed mid-resume')

    releaseProbe()
    await resuming
    expect((await renaming).title).toBe('Renamed mid-resume')
    // Applied AFTER the spawn's wholesale writeStore, so it isn't reverted.
    expect(sm.get(info.id).running).toBe(true)
    expect(sm.get(info.id).title).toBe('Renamed mid-resume')
    expect(store.get(info.id)!.title).toBe('Renamed mid-resume')
  })

  it('a dormant rename survives the next resume (title carry path)', async () => {
    const info = await sm.create({ cwd: dir, model: 'm1', title: 'old' })
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    await sm.rename(info.id, 'dormant title')
    const resumed = await sm.resume(info.id)
    expect(resumed.title).toBe('dormant title')
    expect(store.get(info.id)!.title).toBe('dormant title')
  })

  it('setThinking() persists display so it survives resume', async () => {
    const info = await sm.create({})
    await sm.setThinking(info.id, { type: 'adaptive', display: 'omitted' })
    await store.flush()
    expect(store.get(info.id)?.thinking).toEqual({ type: 'adaptive', display: 'omitted' })
  })

  it("setThinking() 400s on enabled-without-budget (not expressible via setMaxThinkingTokens)", async () => {
    const info = await sm.create({})
    await expect(sm.setThinking(info.id, { type: 'enabled' })).rejects.toThrow('budgetTokens')
    expect(mockHandles[0].setMaxThinkingTokens).not.toHaveBeenCalled()
  })

  it('setThinking() persists the setting so it survives resume', async () => {
    const info = await sm.create({})
    await sm.setThinking(info.id, { type: 'disabled' })
    await store.flush()
    expect(store.get(info.id)?.thinking).toEqual({ type: 'disabled' })
  })

  it('create({ thinking }) forwards Options.thinking to the SDK and records it', async () => {
    const info = await sm.create({ thinking: { type: 'enabled', budgetTokens: 8192 } } as unknown as Parameters<typeof sm.create>[0])
    expect(mockHandles[0].options.thinking).toEqual({ type: 'enabled', budgetTokens: 8192 })
    expect(info.thinking).toEqual({ type: 'enabled', budgetTokens: 8192 })
  })

  it('fork() carries the thinking config onto the new session', async () => {
    const source = await sm.create({})
    await sm.setThinking(source.id, { type: 'enabled', budgetTokens: 4096 })
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const forked = await sm.fork(source.id)
    expect(forked.thinking).toEqual({ type: 'enabled', budgetTokens: 4096 })
    // Thinking is a spawn-time Options key — the fork's fresh Query must have
    // received it directly (no post-spawn applyFlagSettings needed).
    expect(mockHandles[1].options.thinking).toEqual({ type: 'enabled', budgetTokens: 4096 })
  })

  // --- task budget (Options.taskBudget at spawn; no live setter exists) ---

  it('create({ taskBudget }) forwards Options.taskBudget to the SDK and records it', async () => {
    const info = await sm.create({ taskBudget: { total: 64000 } } as unknown as Parameters<typeof sm.create>[0])
    expect(mockHandles[0].options.taskBudget).toEqual({ total: 64000 })
    expect(info.taskBudget).toEqual({ total: 64000 })
  })

  // --- auto-compact window (spawn intent via Options.settings.autoCompactWindow) ---

  it('create({ settings: { autoCompactWindow } }) spawns with it and records the intent', async () => {
    const info = await sm.create({ settings: { autoCompactWindow: 500000 } } as unknown as Parameters<typeof sm.create>[0])
    expect((mockHandles[0].options.settings as { autoCompactWindow?: number } | undefined)?.autoCompactWindow).toBe(500000)
    await store.flush()
    expect(store.get(info.id)?.autoCompactWindow).toBe(500000)
  })

  it('the create-time auto-compact window survives a /clear respawn (re-applied via settings)', async () => {
    // Spawn intent, like taskBudget: /clear rebuilds Y through baseSpawnOptions,
    // which must fold the recorded window back into Options.settings — the ONLY
    // channel the CLI honors for it (applyFlagSettings is inert for this key).
    const info = await sm.create({ settings: { autoCompactWindow: 500000 } } as unknown as Parameters<typeof sm.create>[0])
    await sm.clear(info.id)
    expect((mockHandles[1].options.settings as { autoCompactWindow?: number } | undefined)?.autoCompactWindow).toBe(500000)
  })

  // --- additional working directories (Options.additionalDirectories) ---

  it('create({ additionalDirectories }) forwards them and records the intent', async () => {
    const info = await sm.create({ additionalDirectories: ['/opt/shared', '/opt/shared'] } as unknown as Parameters<typeof sm.create>[0])
    // Platform-independent: the normalizer stores a resolved absolute path
    // ('/opt/shared' on POSIX, a drive-rooted path on Windows).
    expect(mockHandles[0].options.additionalDirectories, 'handle options').toEqual([resolve('/opt/shared')])
    await store.flush()
    expect(store.get(info.id)?.additionalDirectories, 'persisted meta').toEqual([resolve('/opt/shared')])
    // The LIVE Session (not the wire SessionInfo) carries the same list — the
    // permission broker reads it for acceptEdits / auto in-scope decisions.
    const live = (sm as unknown as { sessions: Map<string, { additionalDirectories?: string[] }> })
      .sessions.get(info.id)!
    expect(live.additionalDirectories, 'live session').toEqual([resolve('/opt/shared')])
  })

  it('the create-time additional directories survive a /clear respawn', async () => {
    const info = await sm.create({ additionalDirectories: ['/opt/shared'] } as unknown as Parameters<typeof sm.create>[0])
    await sm.clear(info.id)
    expect(mockHandles[1].options.additionalDirectories).toEqual([resolve('/opt/shared')])
  })

  it('setTaskBudget() records the intent without contacting the SDK (no live setter exists)', async () => {
    const info = await sm.create({})
    expect(info.taskBudget).toBeUndefined()
    const flagCalls = mockHandles[0].applyFlagSettings.mock.calls.length
    const updated = await sm.setTaskBudget(info.id, { total: 128000 })
    expect(mockHandles[0].applyFlagSettings.mock.calls.length).toBe(flagCalls)
    expect(updated.taskBudget).toEqual({ total: 128000 })
    expect(sm.get(info.id).taskBudget).toEqual({ total: 128000 })
  })

  it('setTaskBudget() persists the intent so it survives resume', async () => {
    const info = await sm.create({})
    await sm.setTaskBudget(info.id, { total: 96000 })
    await store.flush()
    expect(store.get(info.id)?.taskBudget).toEqual({ total: 96000 })
  })

  it('setTaskBudget(undefined) clears the budget locally and in the store', async () => {
    const info = await sm.create({})
    await sm.setTaskBudget(info.id, { total: 96000 })
    const cleared = await sm.setTaskBudget(info.id, undefined)
    expect(cleared.taskBudget).toBeUndefined()
    await store.flush()
    expect(store.get(info.id)?.taskBudget).toBeUndefined()
  })

  it('fork() carries the task budget onto the new session', async () => {
    const source = await sm.create({})
    await sm.setTaskBudget(source.id, { total: 64000 })
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const forked = await sm.fork(source.id)
    expect(forked.taskBudget).toEqual({ total: 64000 })
    // Task budget is a spawn-time Options key — the fork's fresh Query must
    // have received it directly.
    expect(mockHandles[1].options.taskBudget).toEqual({ total: 64000 })
  })

  it('clear() carries the task budget onto the fresh session spawn', async () => {
    const info = await sm.create({})
    await sm.setTaskBudget(info.id, { total: 64000 })
    const cleared = await sm.clear(info.id)
    expect(cleared).toBeDefined()
    const newHandle = mockHandles[mockHandles.length - 1]
    expect(newHandle.options.taskBudget).toEqual({ total: 64000 })
  })

  it('setTaskBudget() works on a dormant session (pure local intent, no SDK contact)', async () => {
    const info = await sm.create({})
    await sm.setTaskBudget(info.id, { total: 64000 })
    // Unload the session so it goes dormant — the budget edit targets the
    // NEXT spawn, so the dormant state must not 410 the write.
    await sm.unload(info.id)
    const updated = await sm.setTaskBudget(info.id, { total: 96000 })
    expect(updated.taskBudget).toEqual({ total: 96000 })
    // The respawn picks the intent up.
    await sm.resume(info.id)
    expect(mockHandles[mockHandles.length - 1].options.taskBudget).toEqual({ total: 96000 })
  })

  it('start-as agent rides create into the SDK + meta; fork carries it while enabled, drops it when disabled', async () => {
    const defs: Record<string, { enabled: boolean }> = { reviewer: { enabled: true } }
    const agentStore = {
      get: (n: string) => defs[n],
      getEnabledDefinitions: () => Object.fromEntries(
        Object.entries(defs).filter(([, d]) => d.enabled).map(([n]) => [n, { description: n }]),
      ),
    } as unknown as AgentDefinitionStore
    const sm2 = new SessionManager({ store, agentStore })
    try {
      // create with a start-as agent → SDK receives Options.agent, meta persists it
      const info = await sm2.create({ model: 'test-model', agent: 'reviewer' })
      expect(mockHandles[0].options.agent).toBe('reviewer')
      expect(store.get(info.id)?.agent).toBe('reviewer')

      // give the source a completed turn so fork() will allow the branch
      sm2.send(info.id, 'hi')
      mockHandles[0].emit({ type: 'result' })
      await tick()

      // fork while the def is still enabled → the fork's fresh Query carries it
      const forked = await sm2.fork(info.id)
      expect(mockHandles[1].options.agent).toBe('reviewer')
      expect(store.get(forked.id)?.agent).toBe('reviewer')

      // disable the def → subsequent fork drops the agent (persona gone)
      defs.reviewer = { enabled: false }
      const forked2 = await sm2.fork(info.id)
      expect(mockHandles[2].options.agent).toBeUndefined()
      expect(store.get(forked2.id)?.agent).toBeUndefined()
    } finally {
      await sm2.shutdown()
    }
  })

  it('thinkingSupported is classified from the model id at spawn', async () => {
    const opus = await sm.create({ model: 'claude-opus-4-8' })
    expect(sm.get(opus.id).thinkingSupported).toBe(true)
    expect(opus.thinkingSupported).toBe(true)
    const haiku = await sm.create({ model: 'claude-haiku-4-5' })
    expect(haiku.thinkingSupported).toBe(false)
    const other = await sm.create({ model: 'deepseek/deepseek-v4-pro' })
    expect(other.thinkingSupported).toBe(false)
  })

  it('setModel() recomputes thinkingSupported for the new model', async () => {
    const info = await sm.create({ model: 'claude-opus-4-8' })
    expect(sm.get(info.id).thinkingSupported).toBe(true)
    const updated = await sm.setModel(info.id, 'deepseek/deepseek-v4-pro')
    expect(updated.thinkingSupported).toBe(false)
    await sm.setModel(info.id, 'claude-sonnet-4-6')
    expect(sm.get(info.id).thinkingSupported).toBe(true)
  })

  // --- accountInfo (SDK accountInfo control read) ---

  it('accountInfo() forwards the control request and narrows the raw response', async () => {
    const info = await sm.create({})
    mockHandles[0].accountInfo.mockResolvedValueOnce({
      email: 'user@example.com',
      organization: 'Acme',
      subscriptionType: 'max',
      tokenSource: 'oauth',
      apiKeySource: '',
      apiProvider: 'firstParty',
      junk: 'dropped',
    })
    const account = await sm.accountInfo(info.id)
    expect(mockHandles[0].accountInfo).toHaveBeenCalled()
    expect(account).toEqual({
      email: 'user@example.com',
      organization: 'Acme',
      subscriptionType: 'max',
      tokenSource: 'oauth',
      apiProvider: 'firstParty',
    })
  })

  it('accountInfo() collapses a malformed / empty response to undefined', async () => {
    const info = await sm.create({})
    mockHandles[0].accountInfo.mockResolvedValueOnce({ email: '  ', apiProvider: 'not-a-provider' })
    expect(await sm.accountInfo(info.id)).toBeUndefined()
    mockHandles[0].accountInfo.mockResolvedValueOnce(null)
    expect(await sm.accountInfo(info.id)).toBeUndefined()
  })

  it('accountInfo() 404s for an unknown session', async () => {
    await expect(sm.accountInfo('nope')).rejects.toThrow()
  })

  // --- rewindFiles (shadow-repo snapshot rewind) ---

  /** Spy on the SessionManager's internal SnapshotService so tests don't
   *  spawn a real git subprocess. Returns the spies so each test can wire
   *  its own resolved values. */
  const spySnapshots = () => {
    const any = sm as unknown as { snapshots: {
      dryRun: ReturnType<typeof vi.fn>; rewind: ReturnType<typeof vi.fn>
      capture: ReturnType<typeof vi.fn>; recordAnchor: ReturnType<typeof vi.fn>
      captureToolTarget: ReturnType<typeof vi.fn>; recordTurn: ReturnType<typeof vi.fn>
    } }
    return {
      dryRun: vi.spyOn(any.snapshots, 'dryRun').mockResolvedValue({ canRewind: false, error: 'stub' }),
      rewind: vi.spyOn(any.snapshots, 'rewind').mockResolvedValue({ canRewind: false, error: 'stub' }),
      capture: vi.spyOn(any.snapshots, 'capture').mockResolvedValue(null),
      recordAnchor: vi.spyOn(any.snapshots, 'recordAnchor').mockResolvedValue(undefined),
      captureToolTarget: vi.spyOn(any.snapshots, 'captureToolTarget').mockResolvedValue({ kind: 'absent' }),
      recordTurn: vi.spyOn(any.snapshots, 'recordTurn').mockResolvedValue(null),
    }
  }

  it('rewindFiles() delegates to snapshots.dryRun and narrows the result', async () => {
    const spies = spySnapshots()
    const info = await sm.create({})
    const sent = await sm.send(info.id, 'edit a file')
    // Complete the turn so the session is idle (phase guard passes).
    mockHandles[0].emit({ type: 'result', subtype: 'success' })
    await tick()
    spies.dryRun.mockResolvedValueOnce({
      canRewind: true,
      filesChanged: ['a.ts', ''],
      insertions: 2,
      deletions: '5', // junk type — narrowed out
      diffs: [{ file: 'a.ts', status: 'modified', additions: 2, deletions: 1 }],
    })
    const res = await sm.rewindFiles(info.id, sent.uuid!, { dryRun: true })
    // dryRun was called with the server user uuid — no SDK uuid mapping.
    expect(spies.dryRun).toHaveBeenCalledWith(info.id, sent.uuid)
    // diffs field dropped; bad types stripped; canRewind + valid stats kept.
    expect(res).toEqual({ canRewind: true, filesChanged: ['a.ts'], insertions: 2 })
    // Real rewind not called on a dry-run.
    expect(spies.rewind).not.toHaveBeenCalled()
  })

  it('rewindFiles() delegates to snapshots.rewind for a real rewind', async () => {
    const spies = spySnapshots()
    const info = await sm.create({})
    const sent = await sm.send(info.id, 'edit a file')
    mockHandles[0].emit({ type: 'result', subtype: 'success' })
    await tick()
    spies.rewind.mockResolvedValueOnce({ canRewind: true, filesChanged: ['a.ts'] })
    const res = await sm.rewindFiles(info.id, sent.uuid!)
    expect(spies.rewind).toHaveBeenCalledWith(info.id, sent.uuid)
    expect(res.canRewind).toBe(true)
    expect(res.filesChanged).toEqual(['a.ts'])
  })

  it('rewindFiles() 409s while the session is working on a REAL rewind', async () => {
    const spies = spySnapshots()
    const info = await sm.create({})
    const sent = await sm.send(info.id, 'hi') // pendingTurns=1 → phase 'working'
    await expect(sm.rewindFiles(info.id, sent.uuid!)).rejects.toThrow('working')
    expect(spies.rewind).not.toHaveBeenCalled()
    spies.dryRun.mockRestore?.()
    spies.rewind.mockRestore?.()
  })

  it('rewindFiles() allows a dry-run while the session is working', async () => {
    const spies = spySnapshots()
    const info = await sm.create({})
    const sent = await sm.send(info.id, 'hi') // pendingTurns=1 → phase 'working'
    spies.dryRun.mockResolvedValueOnce({ canRewind: true, filesChanged: ['x.ts'] })
    const res = await sm.rewindFiles(info.id, sent.uuid!, { dryRun: true })
    expect(spies.dryRun).toHaveBeenCalledWith(info.id, sent.uuid)
    expect(res.canRewind).toBe(true)
  })

  it('rewindFiles() 404s for an unknown session', async () => {
    const spies = spySnapshots()
    await expect(sm.rewindFiles('nope', 'U1')).rejects.toThrow(/not found/i)
    expect(spies.rewind).not.toHaveBeenCalled()
    expect(spies.dryRun).not.toHaveBeenCalled()
  })

  it('rewindFiles() broadcasts a git-status refresh after a real rewind (not a dry run)', async () => {
    const spies = spySnapshots()
    const bcast = vi.spyOn(sm, 'broadcastGitStatusChanged').mockImplementation(() => {})
    const info = await sm.create({})
    const sent = await sm.send(info.id, 'edit a file')
    mockHandles[0].emit({ type: 'result', subtype: 'success' })
    await tick()
    spies.dryRun.mockResolvedValueOnce({ canRewind: true })
    spies.rewind.mockResolvedValueOnce({ canRewind: true })
    await sm.rewindFiles(info.id, sent.uuid!, { dryRun: true })
    expect(bcast).not.toHaveBeenCalled()
    await sm.rewindFiles(info.id, sent.uuid!)
    expect(bcast).toHaveBeenCalledWith(info.id)
    bcast.mockRestore()
  })

  it('rewindFiles() does NOT broadcast when rewind reports canRewind=false', async () => {
    const spies = spySnapshots()
    const bcast = vi.spyOn(sm, 'broadcastGitStatusChanged').mockImplementation(() => {})
    const info = await sm.create({})
    const sent = await sm.send(info.id, 'edit a file')
    mockHandles[0].emit({ type: 'result', subtype: 'success' })
    await tick()
    spies.rewind.mockResolvedValueOnce({ canRewind: false, error: 'no snapshot' })
    await sm.rewindFiles(info.id, sent.uuid!)
    expect(bcast).not.toHaveBeenCalled()
    bcast.mockRestore()
  })

  it('send() captures a snapshot anchor before dispatch (fire-and-forget)', async () => {
    const spies = spySnapshots()
    const info = await sm.create({ cwd: dir })
    spies.capture.mockResolvedValueOnce('tree-1')
    await sm.send(info.id, 'hi')
    // Capture was invoked synchronously (fire-and-forget but started
    // before dispatch). recordAnchor runs after capture resolves.
    await tick()
    await tick()
    expect(spies.capture).toHaveBeenCalledWith({ sessionId: info.id, cwd: dir })
    expect(spies.recordAnchor).toHaveBeenCalledWith(info.id, dir, expect.any(String), 'tree-1')
  })

  it('send() never blocks on capture failure (continues to dispatch)', async () => {
    const spies = spySnapshots()
    spies.capture.mockRejectedValueOnce(new Error('git missing'))
    const info = await sm.create({ cwd: dir })
    // send must not throw even though capture rejects.
    const sent = await sm.send(info.id, 'hi')
    expect(sent.uuid).toBeTruthy()
    // The user message reached the ring (dispatch ran).
    expect(sm.getHistory(info.id)?.some((m) => (m as { uuid?: string }).uuid === sent.uuid)).toBe(true)
  })

  it('queued send defers the anchor and captures on consume (no re-defer loop)', async () => {
    const spies = spySnapshots()
    spies.capture.mockResolvedValue('tree-q')
    const info = await sm.create({ cwd: dir })
    // First send starts a turn — session is now working.
    await sm.send(info.id, 'first')
    // Second send is queued while working: must NOT capture at enqueue.
    const queued = await sm.send(info.id, 'second')
    expect(spies.capture).toHaveBeenCalledTimes(1) // only the idle first send
    // Consume time is the correct pre-turn tree. Call onInputConsumed
    // directly (the critical regression: captureAnchor re-checks idle, and
    // at consume time pendingTurns is still >= 1, which would re-defer
    // forever and orphan the anchor).
    const smAny = sm as unknown as {
      onInputConsumed: (id: string, msg: unknown) => void
    }
    smAny.onInputConsumed(info.id, {
      type: 'user',
      uuid: queued.uuid,
      parent_tool_use_id: null,
      message: { role: 'user', content: 'second' },
    })
    await tick()
    await tick()
    expect(spies.capture).toHaveBeenCalledTimes(2)
    expect(spies.recordAnchor).toHaveBeenCalledWith(info.id, dir, queued.uuid, 'tree-q')
  })

  it('waits for the turn-start snapshot and captures a tool target before allowing the tool', async () => {
    const spies = spySnapshots()
    let resolveDeferred!: (value: string | null) => void
    const deferred = new Promise<string | null>((resolve) => { resolveDeferred = resolve })
    spies.capture.mockReturnValueOnce(deferred)
    const info = await sm.create({ cwd: dir, permissionMode: 'bypassPermissions' })
    await sm.send(info.id, 'edit a file')

    const canUseTool = mockHandles[0].options.canUseTool as (
      name: string, input: Record<string, unknown>, opts: { signal: AbortSignal },
    ) => Promise<unknown>
    let settled = false
    const call = canUseTool('Edit', { file_path: join(dir, 'x.ts') }, { signal: new AbortController().signal })
      .then((value) => { settled = true; return value })

    await tick()
    expect(settled).toBe(false)
    expect(spies.captureToolTarget).not.toHaveBeenCalled()

    resolveDeferred('tree-1')
    await expect(call).resolves.toMatchObject({ behavior: 'allow' })
    expect(settled).toBe(true)
    expect(spies.captureToolTarget).toHaveBeenCalledWith(info.id, join(dir, 'x.ts'))
  })

  it('binds each turn summary to its own start tree and result uuid', async () => {
    const spies = spySnapshots()
    spies.capture.mockResolvedValueOnce('tree-1').mockResolvedValueOnce('tree-2')
    const info = await sm.create({ cwd: dir })
    await sm.send(info.id, 'first')
    await tick()
    await tick()
    mockHandles[0].emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1' })
    await tick()
    await tick()
    expect(spies.recordTurn).toHaveBeenNthCalledWith(1, expect.objectContaining({
      resultUuid: 'r1', assistantUuid: 'a1', startTree: 'tree-1',
    }))

    await sm.send(info.id, 'second')
    await tick()
    await tick()
    mockHandles[0].emit({ type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r2' })
    await tick()
    await tick()
    expect(spies.recordTurn).toHaveBeenNthCalledWith(2, expect.objectContaining({
      resultUuid: 'r2', assistantUuid: 'a2', startTree: 'tree-2',
    }))
  })

  // --- readFile: SDK readFile + CLI read-state seeding (seedReadState) ---

  it('readFile() seeds the CLI read-state cache after a successful read', async () => {
    const info = await sm.create({})
    mockHandles[0].readFile.mockResolvedValueOnce({ available: true, contents: 'body' })
    const statMock = nodeFs.stat as MockedFunction<typeof nodeFs.stat>
    statMock.mockResolvedValue({ mtimeMs: 12345.9 } as Awaited<ReturnType<typeof nodeFs.stat>>)
    try {
      const res = await sm.readFile(info.id, '/repo/a.txt')
      expect(res).toEqual({ available: true, contents: 'body' })
      // mtime floored to whole ms — the SDK compares against this.
      expect(statMock).toHaveBeenCalledWith('/repo/a.txt')
      expect(mockHandles[0].seedReadState).toHaveBeenCalledWith('/repo/a.txt', 12345)
    } finally {
      statMock.mockReset()
    }
  })

  it('readFile() stats a relative path against session cwd and seeds the original path', async () => {
    const info = await sm.create({ cwd: dir })
    mockHandles[0].readFile.mockResolvedValueOnce({ available: true, contents: 'body' })
    const statMock = nodeFs.stat as MockedFunction<typeof nodeFs.stat>
    statMock.mockResolvedValueOnce({ mtimeMs: 12345.9 } as Awaited<ReturnType<typeof nodeFs.stat>>)
    try {
      const res = await sm.readFile(info.id, 'a.txt')
      expect(res).toEqual({ available: true, contents: 'body' })
      expect(statMock).toHaveBeenCalledWith(resolve(dir, 'a.txt'))
      expect(mockHandles[0].seedReadState).toHaveBeenCalledWith('a.txt', 12345)
    } finally {
      statMock.mockReset()
    }
  })

  it('readFile() does not seed when the read is denied or missing', async () => {
    const info = await sm.create({})
    mockHandles[0].readFile.mockResolvedValueOnce({ available: false })
    const res = await sm.readFile(info.id, '/repo/secret.txt')
    expect(res).toEqual({ available: false })
    expect(mockHandles[0].seedReadState).not.toHaveBeenCalled()
  })

  it('readFile() still returns contents when seeding fails (best-effort)', async () => {
    const info = await sm.create({})
    mockHandles[0].readFile.mockResolvedValueOnce({ available: true, contents: 'body' })
    const statMock = nodeFs.stat as MockedFunction<typeof nodeFs.stat>
    statMock.mockRejectedValueOnce(new Error('ENOENT'))
    try {
      const res = await sm.readFile(info.id, '/repo/a.txt')
      expect(res).toEqual({ available: true, contents: 'body' })
      expect(mockHandles[0].seedReadState).not.toHaveBeenCalled()
    } finally {
      statMock.mockReset()
    }
  })

  // --- tool-profile (per-session built-in tool surface) ---

  it('captures create-body tool fields into the session tool profile and projects them at spawn', async () => {
    const info = await sm.create({ tools: ['Bash'], allowedTools: ['Read'] })
    expect(sm.getToolProfile(info.id)).toEqual({ tools: ['Bash'], allowedTools: ['Read'] })
    expect(mockHandles[0].options.tools).toEqual(['Bash'])
    expect(mockHandles[0].options.allowedTools).toEqual(['Read'])
  })

  it('setToolProfile()/getToolProfile() round-trip a RAM-only profile and clear it with undefined', async () => {
    const info = await sm.create({})
    expect(sm.getToolProfile(info.id)).toBeUndefined()
    await sm.setToolProfile(info.id, { tools: ['Edit'], toolAliases: { Bash: 'mcp__ws__bash' } })
    expect(sm.getToolProfile(info.id)).toEqual({ tools: ['Edit'], toolAliases: { Bash: 'mcp__ws__bash' } })
    await sm.setToolProfile(info.id, undefined)
    expect(sm.getToolProfile(info.id)).toBeUndefined()
  })

  it('create-body passthrough wins over a session tool profile at spawn', async () => {
    const info = await sm.create({ tools: ['Edit'] }) // body passes tools through
    await sm.setToolProfile(info.id, { tools: ['Bash'] }) // later RAM profile
    const cleared = await sm.clear(info.id)
    expect(cleared).toBeDefined()
    const newHandle = mockHandles[mockHandles.length - 1]
    // /clear rebuilds opts from the session/meta, so the body-only passthrough
    // is gone and the RAM tool profile carries — projected as 'Bash'.
    expect(newHandle.options.tools).toEqual(['Bash'])
  })

  it('clear() carries the RAM tool profile onto the fresh session spawn', async () => {
    const info = await sm.create({})
    await sm.setToolProfile(info.id, { tools: ['Edit'], disallowedTools: ['WebFetch'] })
    const cleared = await sm.clear(info.id)
    expect(cleared).toBeDefined()
    const newHandle = mockHandles[mockHandles.length - 1]
    expect(newHandle.options.tools).toEqual(['Edit'])
    expect(newHandle.options.disallowedTools).toEqual(['WebFetch'])
  })

  it('setToolProfile() requires a live session', async () => {
    await expect(sm.setToolProfile('nope', { tools: ['Bash'] })).rejects.toThrow('not found')
  })

  it('autoGenerateTitle persists a generated title on an untitled session, exactly once', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const handle = mockHandles[mockHandles.length - 1]
    const titled = await sm.autoGenerateTitle(info.id, 'Refactor the checkout flow')
    expect(titled.title).toBe('Mock auto title')
    expect(handle.generateSessionTitle).toHaveBeenCalledWith('Refactor the checkout flow', { persist: true })
    // Second call is a no-op: the title is already set.
    const again = await sm.autoGenerateTitle(info.id, 'whatever')
    expect(again.title).toBe('Mock auto title')
    expect(handle.generateSessionTitle).toHaveBeenCalledTimes(1)
  })

  it('autoGenerateTitle never overwrites a user-named session', async () => {
    const info = await sm.create({ cwd: TEST_CWD, title: 'My session' })
    const handle = mockHandles[mockHandles.length - 1]
    const titled = await sm.autoGenerateTitle(info.id, 'should be ignored')
    expect(titled.title).toBe('My session')
    expect(handle.generateSessionTitle).not.toHaveBeenCalled()
  })

  it('autoGenerateTitle rejects a not-title-shaped response and leaves the session untitled', async () => {
    // The native qwen title call returned a freshly-authored AskUserQuestion
    // payload instead of a title (the model followed the user message's
    // 「你调用我试下」 instruction). Such a response must never persist — and
    // a rejection must not burn the untitled session's one title slot.
    const info = await sm.create({ cwd: TEST_CWD })
    const handle = mockHandles[mockHandles.length - 1]
    for (const bad of [
      '[{"questions": [{"header": "弹窗测试", "multiSelect": false}]}]', // single-line JSON array
      '{"a": 1}', // single-line JSON object
      'Native tools e2e\nwith a second line', // multi-line
      'a'.repeat(200), // over the length cap
    ]) {
      handle.generateSessionTitle.mockImplementationOnce(async () => bad)
      const res = await sm.autoGenerateTitle(info.id, 'describe')
      expect(res.title).toBeUndefined()
      expect(sm.get(info.id).title).toBeUndefined()
    }
    // A valid response afterwards still lands (the guard lives on the title,
    // not on a tried-flag).
    const ok = await sm.autoGenerateTitle(info.id, 'Refactor the checkout flow')
    expect(ok.title).toBe('Mock auto title')
    expect(handle.generateSessionTitle).toHaveBeenCalledTimes(5)
  })

  it('autoGenerateTitle does not clobber a rename that landed while the LLM call was in flight', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const handle = mockHandles[mockHandles.length - 1]
    let release!: (v: string) => void
    handle.generateSessionTitle.mockImplementationOnce(
      () => new Promise<string>((r) => { release = r }),
    )
    const pending = sm.autoGenerateTitle(info.id, 'Refactor the checkout flow')
    // The generate call starts synchronously inside the async body, so the
    // deferred promise exists by the time autoGenerateTitle returns.
    await sm.rename(info.id, 'User named')
    release('LLM title')
    const titled = await pending
    expect(titled.title).toBe('User named')
  })

  it('setMemorySettings() forwards only present keys and records them on the session', async () => {
    const info = await sm.create({})
    expect(info.memory).toBeUndefined()
    const updated = await sm.setMemorySettings(info.id, { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({
      autoMemoryEnabled: true,
      autoMemoryDirectory: '~/mem',
    })
    expect(updated.memory).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
    expect(sm.get(info.id).memory).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
  })

  it('setMemorySettings() treats an empty partial as a no-op', async () => {
    const info = await sm.create({})
    // Create itself fires one applyFlagSettings({ autoCompactEnabled: true })
    // (ab10bb15: auto-compact is always on) — assert the no-op as "no call
    // carrying a MEMORY key landed after the capture", not as zero calls:
    // the spawn stamp is unrelated and must not mask a memory regression.
    const callsBefore = mockHandles[0].applyFlagSettings.mock.calls.length
    const updated = await sm.setMemorySettings(info.id, {})
    const memoryCalls = mockHandles[0].applyFlagSettings.mock.calls
      .slice(callsBefore)
      .filter(([flags]) => {
        const f = flags as Record<string, unknown>
        return 'autoMemoryEnabled' in f || 'autoMemoryDirectory' in f || 'autoDreamEnabled' in f
      })
    expect(memoryCalls).toEqual([])
    expect(updated.memory).toBeUndefined()
  })

  it('setMemorySettings() null clears a key; clearing the last key drops the object', async () => {
    const info = await sm.create({})
    await sm.setMemorySettings(info.id, { autoMemoryEnabled: true })
    await sm.setMemorySettings(info.id, { autoMemoryEnabled: null })
    // null forwards to the SDK so the flag tier clears too.
    expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ autoMemoryEnabled: null })
    expect(sm.get(info.id).memory).toBeUndefined()
  })

  it('setMemorySettings() forwards a trimmed directory and null-normalises whitespace-only', async () => {
    const info = await sm.create({})
    await sm.setMemorySettings(info.id, { autoMemoryDirectory: '  ~/mem  ' })
    // The SDK must see the trimmed value — matching what gets recorded.
    expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ autoMemoryDirectory: '~/mem' })
    expect(sm.get(info.id).memory).toEqual({ autoMemoryDirectory: '~/mem' })

    // A whitespace-only directory forwards as null (clear), not a literal " "
    // dir — the SDK's view and the persisted record must agree.
    await sm.setMemorySettings(info.id, { autoMemoryDirectory: '   ' })
    expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ autoMemoryDirectory: null })
    expect(sm.get(info.id).memory).toBeUndefined()
  })

  it('setMemorySettings() persists the intent so it survives resume', async () => {
    const info = await sm.create({})
    await sm.setMemorySettings(info.id, { autoMemoryEnabled: true, autoDreamEnabled: false })
    await store.flush()
    expect(store.get(info.id)?.memory).toEqual({ autoMemoryEnabled: true, autoDreamEnabled: false })
  })

  it('create({ memory }) seeds the session intent and re-applies it at spawn', async () => {
    // `memory` is an app-level create-body field (not an SDK Options key), so
    // cast through unknown the same way the route does.
    const info = await sm.create({ memory: { autoMemoryEnabled: true } } as unknown as Parameters<typeof sm.create>[0])
    expect(info.memory).toEqual({ autoMemoryEnabled: true })
    // The provider re-applies the intent post-spawn (spawn-time values are
    // never null — nulls only arrive via the live route).
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({ autoMemoryEnabled: true })
    // And the app-level field must NOT leak into the SDK Options.
    expect(mockHandles[0].options.memory).toBeUndefined()
  })

  it('fork() carries the auto-memory intent onto the new session', async () => {
    const source = await sm.create({})
    await sm.setMemorySettings(source.id, { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const forked = await sm.fork(source.id)
    expect(forked.memory).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
    expect(mockHandles[1].applyFlagSettings).toHaveBeenCalledWith({
      autoMemoryEnabled: true,
      autoMemoryDirectory: '~/mem',
    })
  })

  describe('native auto-memory roots wiring (Session.memoryRoots)', () => {
    // memoryRoots is internal broker state on the live Session, not a wire
    // field — read the live session map, not the SessionInfo projection.
    function liveRoots(id: string): Session['memoryRoots'] {
      return (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)?.memoryRoots
    }

    it('native spawn resolves the default roots; claude leaves them undefined', async () => {
      const native = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      const claude = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      expect(liveRoots(native.id)).toEqual(resolveMemoryRoots(TEST_CWD, store.getDir()))
      expect(liveRoots(claude.id)).toBeUndefined()
    })

    it('native spawn honors a create-body autoMemoryDirectory override', async () => {
      const override = join(dir, 'custom-mem')
      const native = await sm.create({
        provider: 'native', cwd: TEST_CWD, model: 'test-model',
        memory: { autoMemoryDirectory: override },
      } as unknown as Parameters<typeof sm.create>[0])
      expect(liveRoots(native.id)?.own).toBe(override)
    })

    it('native spawn fails closed on an override inside the claude config dir (no exemption roots)', async () => {
      const roots = resolveMemoryRoots(TEST_CWD, store.getDir())
      // roots.claude is inside the claude config dir — an override there is
      // rejected by resolveMemoryRoots, so the spawn must not crash and must
      // leave memoryRoots undefined (every memory tool call then prompts).
      const badOverride = roots.claude!
      const native = await sm.create({
        provider: 'native', cwd: TEST_CWD, model: 'test-model',
        memory: { autoMemoryDirectory: badOverride },
      } as unknown as Parameters<typeof sm.create>[0])
      expect(liveRoots(native.id)).toBeUndefined()
    })

    it('claude setMemorySettings leaves memoryRoots undefined (no behavior change)', async () => {
      const info = await sm.create({})
      await sm.setMemorySettings(info.id, { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
      expect(liveRoots(info.id)).toBeUndefined()
    })

    // The generic /settings route is a second door onto the same live memory
    // state: it must run the SAME normalisation + mirror + roots refresh as
    // the dedicated /memory route, or the live core and the persisted meta /
    // broker roots diverge.
    it('generic applySettings with memory keys mirrors s.memory and refreshes roots (setMemorySettings parity)', async () => {
      const override = join(dir, 'custom-mem-generic')
      const partial = { autoMemoryEnabled: true, autoMemoryDirectory: `  ${override}  `, autoDreamEnabled: false }
      const generic = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      const viaGeneric = await sm.applySettings(generic.id, partial as never)
      expect(viaGeneric.memory).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: override, autoDreamEnabled: false })
      expect(liveRoots(generic.id)?.own).toBe(override)

      const dedicated = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      const viaDedicated = await sm.setMemorySettings(dedicated.id, partial)
      // Identical host state (mirror + broker roots) AND core state: the flag
      // layer saw the same normalised values (the trimmed directory), so the
      // core's live memorySettings agree with the persisted record.
      expect(viaGeneric.memory).toEqual(viaDedicated.memory)
      expect(liveRoots(generic.id)).toEqual(liveRoots(dedicated.id))
      const coreOfSession = (id: string): { memorySettings: Record<string, unknown> } => nativeCoreOf(
        (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!.handle,
      ) as unknown as { memorySettings: Record<string, unknown> }
      expect(coreOfSession(generic.id).memorySettings).toEqual(coreOfSession(dedicated.id).memorySettings)
      expect(coreOfSession(generic.id).memorySettings.autoMemoryDirectory).toBe(override)
      await store.flush()
      expect(store.get(generic.id)?.memory).toEqual(viaDedicated.memory)
    })

    it('generic applySettings null-clears memory keys exactly like setMemorySettings', async () => {
      const info = await sm.create({})
      await sm.applySettings(info.id, { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' } as never)
      expect(sm.get(info.id).memory).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
      await sm.applySettings(info.id, { autoMemoryEnabled: null, autoMemoryDirectory: null } as never)
      expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ autoMemoryEnabled: null, autoMemoryDirectory: null })
      expect(sm.get(info.id).memory).toBeUndefined()
    })

    it('generic applySettings forwards memory keys alongside other settings in one call', async () => {
      const info = await sm.create({})
      await sm.applySettings(info.id, { autoMemoryEnabled: true, autoCompactEnabled: true } as never)
      expect(mockHandles[0].applyFlagSettings).toHaveBeenLastCalledWith({ autoMemoryEnabled: true, autoCompactEnabled: true })
      expect(sm.get(info.id).memory).toEqual({ autoMemoryEnabled: true })
    })

    it('generic applySettings rejects bad memory key types with 400 before forwarding (the /memory route guard)', async () => {
      const info = await sm.create({})
      const callsBefore = mockHandles[0].applyFlagSettings.mock.calls.length
      await expect(sm.applySettings(info.id, { autoMemoryEnabled: 'yes' } as never)).rejects.toMatchObject({ status: 400 })
      await expect(sm.applySettings(info.id, { autoDreamEnabled: 1 } as never)).rejects.toMatchObject({ status: 400 })
      await expect(sm.applySettings(info.id, { autoMemoryDirectory: 42 } as never)).rejects.toMatchObject({ status: 400 })
      await expect(sm.applySettings(info.id, { autoMemoryDirectory: '/mem\n/../etc' } as never)).rejects.toMatchObject({ status: 400 })
      expect(mockHandles[0].applyFlagSettings.mock.calls.length).toBe(callsBefore)
      expect(sm.get(info.id).memory).toBeUndefined()
    })
  })

  it('applyHooks() forwards, records, and persists structured hooks', async () => {
    const info = await sm.create({})
    const hooks = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command' as const, command: 'echo ok' }] }],
    }

    const result = await sm.applyHooks(info.id, hooks)

    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({ hooks })
    expect(result.hooks).toEqual(hooks)
    expect(sm.getHooks(info.id).hooks).toEqual(hooks)
    await store.flush()
    expect(store.get(info.id)?.hooks).toEqual(hooks)
  })

  it('applySettings() validates raw hooks and persists them only after SDK success', async () => {
    const info = await sm.create({})
    const hooks = {
      Notification: [{ hooks: [{ type: 'http' as const, url: 'https://example.com/hook' }] }],
    }

    await sm.applySettings(info.id, { hooks } as never)
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({ hooks })
    expect(store.get(info.id)?.hooks).toEqual(hooks)

    mockHandles[0].applyFlagSettings.mockRejectedValueOnce(new Error('SDK failed'))
    await expect(sm.applySettings(info.id, { hooks: {} } as never)).rejects.toThrow('SDK failed')
    expect(store.get(info.id)?.hooks).toEqual(hooks)
  })

  // `settings.env` reaches the live CLI through this generic route, so the
  // spawn-merge blocklist has to apply here too — otherwise the rule only
  // holds for the HTTP doors that happen to validate, and any other caller of
  // this public method reopens the override.
  it('applySettings() strips a blocked env override before forwarding', async () => {
    const info = await sm.create({})

    await sm.applySettings(info.id, {
      env: { CLAUDE_CONFIG_DIR: '/tmp/sess-home', MY_FLAG: '1' },
    } as never)

    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({ env: { MY_FLAG: '1' } })
  })

  // --- effort capability (effortLevels three-state) ---
  // Capability is now classified by model-id keyword (effortLevelsForModel),
  // NOT the SDK's supportedModels (which on gateways reports unmatched
  // aliases and claims every model supports effort). We exercise it through
  // setModel and read the projected SessionInfo (synchronous now).

  it('effortLevels is the full 5 for an opus-family id (provider prefix tolerated)', async () => {
    const info = await sm.create({ model: 'm-a' })
    await sm.setModel(info.id, 'ppio/pa/claude-opus-4-8')
    expect(sm.get(info.id).effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('effortLevels omits xhigh for a sonnet-family id', async () => {
    const info = await sm.create({ model: 'm-a' })
    await sm.setModel(info.id, 'anthropic/claude-sonnet-4-20250514')
    expect(sm.get(info.id).effortLevels).toEqual(['low', 'medium', 'high', 'max'])
  })

  it('effortLevels is [] for haiku (no effort support → chip hidden)', async () => {
    const info = await sm.create({ model: 'm-a' })
    await sm.setModel(info.id, 'claude-haiku-3-5-20241022')
    expect(sm.get(info.id).effortLevels).toEqual([])
  })

  it('effortLevels is [] for a non-Claude model (chip hidden)', async () => {
    const info = await sm.create({ model: 'm-a' })
    await sm.setModel(info.id, 'xiaomi/mimo-v2.5-pro')
    expect(sm.get(info.id).effortLevels).toEqual([])
  })

  it('rename() updates title on a live session', async () => {
    const info = await sm.create({ title: 'before' })
    const updated = await sm.rename(info.id, 'after')
    expect(updated.title).toBe('after')
    expect(sm.get(info.id).title).toBe('after')
  })

  it('rename() updates title on a dormant session', async () => {
    const info = await sm.create({ title: 'alive' })
    await sm.unload(info.id)
    const updated = await sm.rename(info.id, 'dormant-renamed')
    expect(updated.title).toBe('dormant-renamed')
    await store.flush()
    expect(store.get(info.id)?.title).toBe('dormant-renamed')
  })

  it('rename() with blank string clears the title', async () => {
    const info = await sm.create({ title: 'keep me' })
    const updated = await sm.rename(info.id, '   ')
    expect(updated.title).toBeUndefined()
  })

  it('rename() also writes the manual title into the CLI transcript (best-effort renameSession)', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockRenameSession.mockClear()
    const renamed = await sm.rename(info.id, '  My Title  ')
    expect(renamed.title).toBe('My Title')
    await tick()
    // Id-scoped (no `dir`): same rationale as hasTranscript — a title write
    // after a project move must still find the jsonl under the OLD encoding.
    // The SDK shim forwards a third arg; it must be undefined (no dir scope).
    expect(mockRenameSession).toHaveBeenCalledWith(info.id, 'My Title', undefined)
  })

  it('rename() does not write an empty/cleared title to the CLI transcript', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockRenameSession.mockClear()
    await sm.rename(info.id, '   ')
    await tick()
    expect(mockRenameSession).not.toHaveBeenCalled()
  })

  it('rename() keeps the app-level rename even when transcript persistence fails', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockRenameSession.mockClear()
    mockRenameSession.mockRejectedValueOnce(new Error('boom'))
    const renamed = await sm.rename(info.id, 'Still Works')
    expect(renamed.title).toBe('Still Works')
    await tick()
  })

  it('setPermissionMode() to a non-plan mode forwards "default" to the SDK (canUseTool owns it)', async () => {
    const info = await sm.create({ permissionMode: 'default' })
    await sm.setPermissionMode(info.id, 'acceptEdits')
    expect(sm.get(info.id).permissionMode).toBe('acceptEdits')
    // Only SDK-forwarded modes (plan/auto — see SDK_FORWARDED_PERMISSION_MODES)
    // forward a real mode; every other mode forwards 'default' so the SDK has
    // no CLI-side mode and canUseTool stays authoritative.
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledWith('default')
  })

  it('setPermissionMode() to plan forwards "plan" to the SDK (read-only steering)', async () => {
    const info = await sm.create({ permissionMode: 'default' })
    await sm.setPermissionMode(info.id, 'plan')
    expect(sm.get(info.id).permissionMode).toBe('plan')
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledWith('plan')
  })

  it('setPermissionMode() OUT of plan forwards "default" to release the SDK lock', async () => {
    const info = await sm.create({ permissionMode: 'plan' })
    await sm.setPermissionMode(info.id, 'acceptEdits')
    // Switching away from plan must send 'default' to disengage the SDK's
    // read-only lock, otherwise the model stays stuck unable to edit.
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledWith('default')
  })

  it('setPermissionMode() to auto forwards "auto" to the SDK (native CLI classifier)', async () => {
    const info = await sm.create({ permissionMode: 'default' })
    await sm.setPermissionMode(info.id, 'auto')
    expect(sm.get(info.id).permissionMode).toBe('auto')
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledWith('auto')
  })

  it('setPermissionMode() plan -> auto on a CLI that rejects auto falls back to a "default" release', async () => {
    // Old --claude-binary binaries predating 'auto' reject the mode. Without
    // the fallback the CLI would keep the plan lock engaged while the UI
    // shows Autonomous (model stuck read-only).
    const info = await sm.create({ permissionMode: 'plan' })
    mockHandles[0].setPermissionMode.mockRejectedValueOnce(new Error('unknown mode auto'))
    const updated = await sm.setPermissionMode(info.id, 'auto')
    expect(updated.permissionMode).toBe('auto')
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledTimes(2)
    expect(mockHandles[0].setPermissionMode).toHaveBeenNthCalledWith(1, 'auto')
    expect(mockHandles[0].setPermissionMode).toHaveBeenNthCalledWith(2, 'default')
  })

  it('setPermissionMode() default -> auto on a CLI that rejects auto does NOT release (no CLI-side lock held)', async () => {
    // Only a previously-held plan lock needs releasing; the broker enforces
    // 'auto' locally when the CLI refuses it, and a release round-trip after
    // an ambiguous failure (e.g. timeout) could strip a mode that engaged.
    const info = await sm.create({ permissionMode: 'default' })
    mockHandles[0].setPermissionMode.mockRejectedValueOnce(new Error('unknown mode auto'))
    const updated = await sm.setPermissionMode(info.id, 'auto')
    expect(updated.permissionMode).toBe('auto')
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledTimes(1)
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledWith('auto')
  })

  it('setPermissionMode() never fails even if the SDK control request throws', async () => {
    const info = await sm.create({ permissionMode: 'default' })
    mockHandles[0].setPermissionMode.mockRejectedValueOnce(new Error('SDK boom'))
    const updated = await sm.setPermissionMode(info.id, 'bypassPermissions')
    expect(updated.permissionMode).toBe('bypassPermissions')
    expect(sm.get(info.id).permissionMode).toBe('bypassPermissions')
  })

  // The spawn fallback must pin 'default', not omit — SDK 0.3.286 redefined
  // omission as "leave it to Claude Code" (see SDK_FORWARDED_PERMISSION_MODES
  // in server/permission-modes.ts); the broker's enforcement depends on the
  // CLI actually being in default mode.
  it('spawn forwards only SDK-forwarded modes (plan/auto) to the SDK options; other modes pin default', async () => {
    await sm.create({ permissionMode: 'acceptEdits' })
    expect(mockHandles[0].options.permissionMode).toBe('default')

    await sm.create({})
    expect(mockHandles[1].options.permissionMode).toBe('default')

    await sm.create({ permissionMode: 'plan' })
    expect(mockHandles[2].options.permissionMode).toBe('plan')

    await sm.create({ permissionMode: 'auto' })
    expect(mockHandles[3].options.permissionMode).toBe('auto')
  })

  it('fork() spawns a new session with resume=sourceId + forkSession=true', async () => {
    const source = await sm.create({ cwd: TEST_CWD, model: 'm1', permissionMode: 'default', title: 'parent' })
    // The SDK only writes its conversation log after the first completed
    // turn. Simulate one so the fork guard allows the call.
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const forked = await sm.fork(source.id)
    expect(forked.id).not.toBe(source.id)
    expect(mockHandles).toHaveLength(2)
    // The forked Query's options must carry the resume + forkSession combo;
    // cwd/model should be inherited, and title suffixed to disambiguate.
    expect(mockHandles[1].options.resume).toBe(source.id)
    expect(mockHandles[1].options.forkSession).toBe(true)
    expect(mockHandles[1].options.cwd).toBe(TEST_CWD)
    expect(mockHandles[1].options.model).toBe('m1')
    expect(forked.title).toBe('parent (fork)')
    // The fork pins the SDK session_id to the fork's fresh id (allowed by the
    // SDK only because forkSession is set alongside resume). This makes the
    // fork's transcript land at <forkedId>.jsonl instead of an SDK-chosen
    // name that our id would never match.
    expect(mockHandles[1].options.sessionId).toBe(forked.id)
  })

  it('fork() works on dormant (unloaded) sessions too', async () => {
    const source = await sm.create({ title: 'dormant-source' })
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(source.id)
    const forked = await sm.fork(source.id)
    expect(forked.id).not.toBe(source.id)
    // sm now has 1 live session (the original was unloaded; fork is new).
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBe(source.id)
  })

  it('fork() broadcasts a created event for the new session', async () => {
    const source = await sm.create({})
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    // Subscribe *after* the result has been processed — this way the
    // stream starts fresh and the first fork-triggered event is
    // unambiguously the new session's `created`, with no leftover
    // send/result update noise ahead of it.
    const sub = sm.subscribeGlobal()
    const it = sub.iterable[Symbol.asyncIterator]()
    const forked = await sm.fork(source.id)
    const next = await it.next()
    expect(next.done).toBe(false)
    expect(next.value).toMatchObject({ kind: 'created', session: { id: forked.id } })
    // fork tags Y with joinGroupOf (X stays in the group) but NOT
    // evictingSource — the client must keep enforcing maxGroupSize for fork.
    expect(next.value).toMatchObject({ joinGroupOf: source.id })
    expect(next.value).not.toHaveProperty('evictingSource')
    sub.unsubscribe()
  })

  it('fork({ replacesSource: true }) broadcasts created tagged replacesSource (crash-recovery fork)', async () => {
    const source = await sm.create({})
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const sub = sm.subscribeGlobal()
    const it = sub.iterable[Symbol.asyncIterator]()
    const forked = await sm.fork(source.id, { replacesSource: true })
    const next = await it.next()
    expect(next.done).toBe(false)
    expect(next.value).toMatchObject({ kind: 'created', session: { id: forked.id } })
    // A crash-recovery fork REPLACES the dead source X, so the created
    // broadcast carries replacesSource — but NOT evictingSource (which is
    // the /clear/restart eviction signal; here X is terminated, not evicted).
    expect(next.value).toMatchObject({ joinGroupOf: source.id, replacesSource: true })
    expect(next.value).not.toHaveProperty('evictingSource')
    sub.unsubscribe()
  })

  it('fork({ forkFromLastSafe: true }) resolves resumeSessionAt to the newest completed turn', async () => {
    const source = await sm.create({})
    await sm.send(source.id, 'hi')
    // Complete one real turn so the fork() lastTurnAt guard passes.
    mockHandles[0].emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] } })
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: source.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
    // Poll for the pump's asst-1 anchor to land (it appends fire-and-forget).
    const smAny = sm as unknown as {
      turnAnchorStore: {
        load: (id: string) => Promise<Array<{ assistantUuid: string; completedAt: number }> | null>
        save: (id: string, entries: Array<{ assistantUuid: string; completedAt: number }>) => Promise<void>
      }
    }
    for (let i = 0; i < 30 && ((await smAny.turnAnchorStore.load(source.id)) ?? []).length === 0; i++) await tick()
    // Now seed TWO anchors deterministically (newest = asst-2) so "pick the
    // newest completed turn" is exercised against two distinct points — the
    // crash-recovery "Fork from last completed turn" button drops any
    // poisonous trailing turn (no result) by anchoring at the newest
    // successful one.
    await smAny.turnAnchorStore.save(source.id, [
      { assistantUuid: 'asst-1', completedAt: 1 },
      { assistantUuid: 'asst-2', completedAt: 2 },
    ])

    const forked = await sm.fork(source.id, { forkFromLastSafe: true })
    expect(forked.id).not.toBe(source.id)
    const opts = mockHandles.at(-1)!.options
    expect(opts.resume).toBe(source.id)
    expect(opts.forkSession).toBe(true)
    expect(opts.resumeSessionAt).toBe('asst-2')
  })

  it('fork({ forkFromLastSafe: true, replacesSource: true }) broadcasts created tagged replacesSource', async () => {
    const source = await sm.create({})
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: source.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
    // Poll for the anchor to land (pump appends fire-and-forget) so
    // forkFromLastSafe finds a completed turn to anchor on.
    const smAny = sm as unknown as { turnAnchorStore: { load: (id: string) => Promise<Array<{ assistantUuid: string }> | null> } }
    for (let i = 0; i < 30 && ((await smAny.turnAnchorStore.load(source.id)) ?? []).length === 0; i++) await tick()

    const sub = sm.subscribeGlobal()
    const it = sub.iterable[Symbol.asyncIterator]()
    const forked = await sm.fork(source.id, { forkFromLastSafe: true, replacesSource: true })
    const next = await it.next()
    expect(next.done).toBe(false)
    expect(next.value).toMatchObject({ kind: 'created', session: { id: forked.id } })
    expect(next.value).toMatchObject({ joinGroupOf: source.id, replacesSource: true })
    expect(next.value).not.toHaveProperty('evictingSource')
    sub.unsubscribe()
  })

  it('fork({ forkFromLastSafe: true }) still refuses a source with no completed turn', async () => {
    const source = await sm.create({ title: 'fresh' })
    // The lastTurnAt guard fires first: no result was ever emitted, so there
    // is no completed turn (and no anchor) to fork from. Same 400 as the
    // base path — forkFromLastSafe does not bypass it.
    await expect(sm.fork(source.id, { forkFromLastSafe: true })).rejects.toThrow(/no completed turns yet/i)
    expect(mockHandles).toHaveLength(1)
  })

  it('clear() broadcasts a created event for the fresh session tagged with joinGroupOf + evictingSource', async () => {
    const info = await sm.create({})
    mockHandles[0].emit({ type: 'assistant', uuid: 'before', message: { content: 'before' } })
    await tick()
    const sub = sm.subscribeGlobal()
    const it = sub.iterable[Symbol.asyncIterator]()
    const next = await sm.clear(info.id)
    const ev = await it.next()
    expect(ev.done).toBe(false)
    expect(ev.value).toMatchObject({ kind: 'created', session: { id: next.id } })
    // clear() evicts X, so Y's created broadcast carries both joinGroupOf
    // (so Y lands in X's group) and evictingSource (so the client bypasses
    // its maxGroupSize cap — no "Ungrouped" flash on a full group).
    expect(ev.value).toMatchObject({ joinGroupOf: info.id, evictingSource: true })
    sub.unsubscribe()
  })

  it('fork() refuses a source with no completed turns (avoids SDK "No conversation found" error)', async () => {
    const source = await sm.create({ title: 'fresh' })
    // No send → no result → no jsonl on disk. Fork should throw with a
    // 400 (user-actionable) rather than letting the SDK blow up later
    // with a cryptic "No conversation found with session ID: <uuid>".
    await expect(sm.fork(source.id)).rejects.toThrow(/no completed turns yet/i)
    // No extra Query was spawned.
    expect(mockHandles).toHaveLength(1)
  })

  it('fork() refuses a dormant source that never completed a turn', async () => {
    const source = await sm.create({ title: 'fresh-dormant' })
    await sm.unload(source.id)
    await expect(sm.fork(source.id)).rejects.toThrow(/no completed turns yet/i)
  })

  it('fork() refuses when the SDK transcript file is missing on disk', async () => {
    const source = await sm.create({ cwd: TEST_CWD, title: 'orphan-fork' })
    // Complete a turn so the lastTurnAt guard passes — we want this test
    // to land squarely on the on-disk-probe guard, not the in-memory one.
    await sm.send(source.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    // Simulate the SDK's jsonl having been deleted out from under us.
    mockGetSessionInfo.mockResolvedValueOnce(undefined)
    // Watch the global stream for the dim-it-now `update` event.
    const sub = sm.subscribeGlobal()
    const it = sub.iterable[Symbol.asyncIterator]()
    await expect(sm.fork(source.id)).rejects.toThrow(/transcript file is missing/i)
    expect(mockHandles).toHaveLength(1) // no doomed Query was spawned
    // Source is now flagged terminated with the new reason so the UI
    // dims it instead of inviting another fork attempt.
    const next = await it.next()
    expect(next.value).toMatchObject({
      kind: 'update',
      session: { id: source.id, terminated: true, terminatedReason: 'transcript_missing' },
    })
    sub.unsubscribe()
  })

  it('resume() refuses when the SDK transcript file is missing on disk', async () => {
    const info = await sm.create({ cwd: TEST_CWD, title: 'orphan-resume' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    mockGetSessionInfo.mockResolvedValueOnce(undefined)
    await expect(sm.resume(info.id)).rejects.toThrow(/transcript file is missing/i)
    // No second Query was spawned (only the original create + initial spawn).
    expect(mockHandles).toHaveLength(1)
    // Persisted meta now reflects the missing-transcript state.
    await store.flush()
    expect(store.get(info.id)?.terminated).toBe(true)
    expect(store.get(info.id)?.terminatedReason).toBe('transcript_missing')
  })

  describe('createSideChat (fork-boundary history filtering)', () => {
    // The fork copies the parent's transcript verbatim into the Side Chat's
    // on-disk jsonl, then appends the Side Chat's own messages. Without a
    // boundary, loadOlder / resume-seed / search would page the inherited
    // parent prefix back into the Side Chat UI. createSideChat captures the
    // parent's newest renderable message uuid as `forkBoundaryUuid` and every
    // history read passes it as `afterUuid` so only the Side Chat's own
    // messages surface.
    it('captures the parent tail uuid as forkBoundaryUuid and excludes the inherited prefix from getHistoryPage', async () => {
      const parent = await sm.create({ cwd: TEST_CWD, title: 'parent' })
      // Complete a turn so the parent has a transcript (hasSdkTranscript probe
      // — mocked getSessionInfo returns truthy by default).
      await sm.send(parent.id, 'hi')
      mockHandles[0].emit({ type: 'result' })
      await tick()

      // Simulated on-disk transcripts. The parent's file holds its own two
      // messages; the Side Chat's file (fork copy + own turns) holds all four.
      const uParent = { uuid: 'u-parent' }
      const aParent = { uuid: 'a-parent' }
      const uSide = { uuid: 'u-side' }
      const aSide = { uuid: 'a-side' }
      const parentTranscript = [uParent, aParent]
      const sideTranscript = [uParent, aParent, uSide, aSide]

      const readPage = vi.spyOn(
        sm as unknown as { readProviderHistoryPage: (provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => Promise<unknown> },
        'readProviderHistoryPage',
      ).mockImplementation(async (_provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => {
        if (id === parent.id) {
          // createSideChat asks for the parent's newest renderable message.
          const tail = parentTranscript[parentTranscript.length - 1]
          return { messages: [tail], totalCount: parentTranscript.length, startIndex: parentTranscript.length - 1, hasMore: false }
        }
        // Side Chat read. Without the boundary the full inherited prefix would
        // surface; with afterUuid === 'a-parent' only the Side Chat's own
        // messages (those strictly after the boundary) should remain.
        if (opts.afterUuid === 'a-parent') {
          return { messages: [uSide, aSide], totalCount: 2, startIndex: 0, hasMore: false }
        }
        return { messages: sideTranscript, totalCount: sideTranscript.length, startIndex: 0, hasMore: false }
      })

      const side = await sm.createSideChat(parent.id)
      expect(side.parentId).toBe(parent.id)
      // The boundary was captured from the parent's newest message.
      expect(readPage).toHaveBeenCalledWith(expect.anything(), parent.id, { limit: 1 })
      const liveSide = (sm as unknown as { sessions: Map<string, { forkBoundaryUuid?: string }> }).sessions.get(side.id)
      expect(liveSide?.forkBoundaryUuid).toBe('a-parent')

      // getHistoryPage must forward afterUuid so the inherited prefix stays
      // out of the Side Chat UI.
      const page = await sm.getHistoryPage(side.id, { limit: 200 })
      expect((page.messages as Array<{ uuid?: string }>).map((m) => m.uuid)).toEqual(['u-side', 'a-side'])
      expect(readPage).toHaveBeenCalledWith(expect.anything(), side.id, expect.objectContaining({ afterUuid: 'a-parent' }))

      readPage.mockRestore()
    })

    it('persists forkBoundaryUuid so a dormant Side Chat still filters after resume', async () => {
      const parent = await sm.create({ cwd: TEST_CWD, title: 'parent' })
      await sm.send(parent.id, 'hi')
      mockHandles[0].emit({ type: 'result' })
      await tick()

      const aParent = { uuid: 'a-parent' }
      const uSide = { uuid: 'u-side' }
      const aSide = { uuid: 'a-side' }
      const readPage = vi.spyOn(
        sm as unknown as { readProviderHistoryPage: (provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => Promise<unknown> },
        'readProviderHistoryPage',
      ).mockImplementation(async (_provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => {
        if (id === parent.id) return { messages: [aParent], totalCount: 1, startIndex: 0, hasMore: false }
        // Any read of the Side Chat (resume seed included) must carry the boundary.
        if (opts.afterUuid === 'a-parent') return { messages: [uSide, aSide], totalCount: 2, startIndex: 0, hasMore: false }
        return { messages: [aParent, uSide, aSide], totalCount: 3, startIndex: 0, hasMore: false }
      })

      const side = await sm.createSideChat(parent.id)
      await sm.unload(side.id)
      // Persisted meta carries the boundary across the dormancy boundary.
      await store.flush()
      expect(store.get(side.id)?.forkBoundaryUuid).toBe('a-parent')
      readPage.mockRestore()
    })
  })

  it('migrates legacy SessionMeta.agent on resume and applies the supported persona', async () => {
    const id = 'legacy-agent-resume'
    await seedPreSelectionNativeLog(dir, id, TEST_CWD)
    store.upsert({
      id,
      provider: 'native',
      createdAt: 1,
      lastActivityAt: 1,
      cwd: TEST_CWD,
      model: 'base-model',
      agent: 'reviewer',
      messageCount: 1,
      terminated: false,
      lastTurnAt: 1,
    })
    sm = new SessionManager({ store, agentStore: legacyAgentStore() })
    const requests = captureNativeRequests(sm)

    const info = await sm.resume(id)
    await sm.send(id, 'next')
    await waitFor(() => requests.length === 1)

    expect(requests[0].model).toBe('legacy-persona-model')
    expect(requests[0].system).toContain('LEGACY-PERSONA-MUST-NOT-APPLY')
    const selections = legacyViewOf(loadNativeSessionLogSync(dir, id)!)
      .filter((event) => event.type === 'session/agent')
    expect(selections).toHaveLength(1)
    expect(selections[0]).toMatchObject({
      name: 'reviewer',
      definition: { prompt: 'LEGACY-PERSONA-MUST-NOT-APPLY', model: 'legacy-persona-model' },
      base: { model: 'base-model' },
    })
    expect(info.agent).toBe('reviewer')
    expect(sm.get(id).agent).toBe('reviewer')
    expect(store.get(id)?.agent).toBe('reviewer')
  })

  it('migrates legacy SessionMeta.agent on fork and applies the supported persona', async () => {
    const id = 'legacy-agent-fork'
    await seedPreSelectionNativeLog(dir, id, TEST_CWD)
    store.upsert({
      id,
      provider: 'native',
      createdAt: 1,
      lastActivityAt: 1,
      cwd: TEST_CWD,
      model: 'base-model',
      agent: 'reviewer',
      messageCount: 1,
      terminated: false,
      lastTurnAt: 1,
    })
    sm = new SessionManager({ store, agentStore: legacyAgentStore() })
    const requests = captureNativeRequests(sm)

    const info = await sm.fork(id)
    await sm.send(info.id, 'next')
    await waitFor(() => requests.length === 1)

    expect(requests[0].model).toBe('legacy-persona-model')
    expect(requests[0].system).toContain('LEGACY-PERSONA-MUST-NOT-APPLY')
    const selections = legacyViewOf(loadNativeSessionLogSync(dir, info.id)!)
      .filter((event) => event.type === 'session/agent')
    expect(selections).toHaveLength(1)
    expect(selections[0]).toMatchObject({
      name: 'reviewer',
      definition: { prompt: 'LEGACY-PERSONA-MUST-NOT-APPLY', model: 'legacy-persona-model' },
      base: { model: 'base-model' },
    })
    expect(info.agent).toBe('reviewer')
    expect(sm.get(info.id).agent).toBe('reviewer')
    expect(store.get(info.id)?.agent).toBe('reviewer')
  })

  it('honors an explicit selection-event clear instead of falling back to legacy SessionMeta.agent', async () => {
    const id = 'legacy-agent-explicit-clear'
    await seedPreSelectionNativeLog(dir, id, TEST_CWD, { explicitClear: true })
    store.upsert({
      id,
      provider: 'native',
      createdAt: 1,
      lastActivityAt: 1,
      cwd: TEST_CWD,
      model: 'base-model',
      agent: 'reviewer',
      messageCount: 1,
      terminated: false,
      lastTurnAt: 1,
    })
    sm = new SessionManager({ store, agentStore: legacyAgentStore() })

    const info = await sm.resume(id)

    expect(info.agent).toBeUndefined()
    expect(sm.get(id).agent).toBeUndefined()
    expect(store.get(id)?.agent).toBeUndefined()
  })

  it('keeps an unspecified native permission intent unset at spawn and across base controls', async () => {
    const info = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })

    expect(info.permissionMode).toBeUndefined()
    expect(store.get(info.id)?.permissionMode).toBeUndefined()
    expect((await sm.setModel(info.id, 'next-model')).permissionMode).toBeUndefined()
    expect((await sm.setEffortLevel(info.id, 'high')).permissionMode).toBeUndefined()
    expect(store.get(info.id)?.permissionMode).toBeUndefined()
  })

  it('syncs native effective settings into SessionInfo and the permission broker at spawn', async () => {
    const definition = {
      name: 'reviewer',
      description: 'Reviews code',
      prompt: 'REVIEW-PROMPT',
      model: 'persona-model',
      permissionMode: 'bypassPermissions',
      effort: 'xhigh',
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }
    const agentStore = {
      get: (name: string) => name === 'reviewer' ? definition : undefined,
    } as unknown as AgentDefinitionStore
    sm = new SessionManager({ store, agentStore })
    const info = await sm.create({
      provider: 'native',
      cwd: TEST_CWD,
      model: 'base-model',
      agent: 'reviewer',
      permissionMode: 'default',
      effort: 'low',
    })

    expect(info).toMatchObject({
      model: 'persona-model',
      permissionMode: 'bypassPermissions',
      effortLevel: 'xhigh',
      agent: 'reviewer',
    })
    expect(store.get(info.id)).toMatchObject({
      model: 'persona-model',
      permissionMode: 'bypassPermissions',
      effortLevel: 'xhigh',
      agent: 'reviewer',
    })
    const session = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    const canUseTool = session.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<{ behavior: string }>
    const ctrl = new AbortController()
    const result = await canUseTool(
      'Bash',
      { command: 'echo hi' },
      { signal: ctrl.signal, toolUseID: 'tu-effective-preset' },
    )
    expect(result.behavior).toBe('allow')
    expect(sm.listPending(info.id)).toHaveLength(0)
  })

  it('syncs native effective controls after model, permission, effort, and agent changes', async () => {
    const definition = {
      name: 'reviewer',
      description: 'Reviews code',
      prompt: 'REVIEW-PROMPT',
      model: 'persona-model',
      permissionMode: 'bypassPermissions',
      effort: 'xhigh',
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }
    const agentStore = {
      get: (name: string) => name === 'reviewer' ? definition : undefined,
    } as unknown as AgentDefinitionStore
    sm = new SessionManager({ store, agentStore })
    const created = await sm.create({
      provider: 'native',
      cwd: TEST_CWD,
      model: 'base-model',
      agent: 'reviewer',
      permissionMode: 'default',
      effort: 'low',
    })

    expect((await sm.setModel(created.id, 'base-next')).model).toBe('persona-model')
    expect((await sm.setPermissionMode(created.id, 'acceptEdits')).permissionMode).toBe('bypassPermissions')
    expect((await sm.setEffortLevel(created.id, 'medium')).effortLevel).toBe('xhigh')
    expect(store.get(created.id)).toMatchObject({
      model: 'persona-model',
      permissionMode: 'bypassPermissions',
      effortLevel: 'xhigh',
      agent: 'reviewer',
    })

    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(created.id)!
    const canUseTool = live.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<{ behavior: string }>
    const bypass = await canUseTool(
      'Bash',
      { command: 'echo hi' },
      { signal: new AbortController().signal, toolUseID: 'tu-persona-still-bypass' },
    )
    expect(bypass.behavior).toBe('allow')

    const cleared = await sm.setAgent(created.id, null)
    expect(cleared).toMatchObject({
      model: 'base-next',
      permissionMode: 'acceptEdits',
      effortLevel: 'medium',
    })
    expect(cleared.agent).toBeUndefined()
    expect(store.get(created.id)).toMatchObject({
      model: 'base-next',
      permissionMode: 'acceptEdits',
      effortLevel: 'medium',
    })
    expect(store.get(created.id)?.agent).toBeUndefined()

    const permission = canUseTool(
      'Bash',
      { command: 'echo hi' },
      { signal: new AbortController().signal, toolUseID: 'tu-clear-restores-base-permission' },
    )
    await tick()
    const pending = sm.listPending(created.id)
    expect(pending).toHaveLength(1)
    await sm.decide(created.id, pending[0].id, { behavior: 'deny', message: 'test complete' })
    expect((await permission).behavior).toBe('deny')
  })

  it.each(['bypassPermissions', 'acceptEdits'] as const)(
    'keeps an in-flight default permission prompt when next-turn mode becomes %s',
    async (nextMode) => {
      const info = await sm.create({ provider: 'native', cwd: TEST_CWD, permissionMode: 'default' })
      const provider = (sm as unknown as { providers: { get(name: string): NativeProvider } }).providers.get('native')
      const filePath = join(TEST_CWD, `mode-${nextMode}.txt`)
      let requests = 0
      provider._testStream = async function* () {
        requests++
        if (requests === 1) {
          await sm.setPermissionMode(info.id, nextMode)
          for (const event of nativeWriteTurn('write-current', filePath)) yield event
        } else if (requests === 2) {
          for (const event of nativeTextTurn('current-done')) yield event
        } else if (requests === 3) {
          for (const event of nativeWriteTurn('write-next', filePath)) yield event
        } else {
          for (const event of nativeTextTurn('next-done')) yield event
        }
      }

      await sm.send(info.id, 'current')
      await waitFor(() => sm.listPending(info.id).length === 1)
      await sm.decide(info.id, sm.listPending(info.id)[0].id, { behavior: 'allow' })
      await waitFor(() => requests === 2 && sm.get(info.id).phase === 'idle')

      await sm.send(info.id, 'next')
      await waitFor(() => requests === 4 && sm.get(info.id).phase === 'idle')
      expect(sm.listPending(info.id)).toHaveLength(0)
      expect(sm.get(info.id).permissionMode).toBe(nextMode)
    },
  )

  it.each([
    { initial: 'default', target: 'bypassPermissions' },
    { initial: 'bypassPermissions', target: 'default' },
  ] as const)('keeps local $target enforcement when native permission persistence fails from $initial', async ({ initial, target }) => {
    const definition = {
      name: 'reviewer', description: 'Reviews', prompt: 'PROMPT-ONLY', enabled: true, createdAt: 1, updatedAt: 1,
    }
    const agentStore = {
      get: (name: string) => name === 'reviewer' ? definition : undefined,
    } as unknown as AgentDefinitionStore
    sm = new SessionManager({ store, agentStore })
    const info = await sm.create({
      provider: 'native', cwd: TEST_CWD, agent: 'reviewer', permissionMode: initial,
    })
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    const log = (nativeCoreOf(live.handle) as unknown as { log: NativeSessionLog }).log
    const original = (log as unknown as { appendDurable?: unknown }).appendDurable
    ;(log as unknown as { appendDurable?: unknown }).appendDurable = async () => {
      throw new Error('selection durable failed')
    }
    try {
      const updated = await sm.setPermissionMode(info.id, target)
      expect(updated.permissionMode).toBe(target)
      expect(legacyViewOf(log).filter((event) => event.type === 'session/agent')).toHaveLength(1)

      const canUseTool = live.canUseTool as (
        tool: string,
        input: unknown,
        ctx: { signal: AbortSignal; toolUseID: string },
      ) => Promise<{ behavior: string }>
      const resultPromise = canUseTool(
        'Write',
        { file_path: join(TEST_CWD, 'provider-failure.txt'), content: 'x' },
        { signal: new AbortController().signal, toolUseID: 'tu-provider-failure' },
      )
      if (target === 'bypassPermissions') {
        expect((await resultPromise).behavior).toBe('allow')
        expect(sm.listPending(info.id)).toHaveLength(0)
      } else {
        // The memory-root exemption judges containment via an async realpath
        // before the request parks, so a single setImmediate tick no longer
        // spans the path — wait for the pending to land.
        await waitFor(() => sm.listPending(info.id).length === 1)
        const pending = sm.listPending(info.id)
        expect(pending).toHaveLength(1)
        await sm.decide(info.id, pending[0].id, { behavior: 'deny', message: 'done' })
        expect((await resultPromise).behavior).toBe('deny')
      }
    } finally {
      ;(log as unknown as { appendDurable?: unknown }).appendDurable = original
    }
  })

  it('keeps a pinned persona effective after base permission persistence fails and restores that base on clear', async () => {
    const definition = {
      name: 'reviewer', description: 'Reviews', prompt: 'PROMPT-ONLY', permissionMode: 'bypassPermissions',
      enabled: true, createdAt: 1, updatedAt: 1,
    }
    const agentStore = {
      get: (name: string) => name === 'reviewer' ? definition : undefined,
    } as unknown as AgentDefinitionStore
    sm = new SessionManager({ store, agentStore })
    const info = await sm.create({
      provider: 'native', cwd: TEST_CWD, agent: 'reviewer', permissionMode: 'default',
    })
    const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    const log = (nativeCoreOf(live.handle) as unknown as { log: NativeSessionLog }).log
    const original = log.appendDurable.bind(log)
    log.appendDurable = async () => { throw new Error('base permission write failed') }
    try {
      const updated = await sm.setPermissionMode(info.id, 'acceptEdits')
      expect(updated.permissionMode).toBe('bypassPermissions')
      expect(sm.get(info.id).permissionMode).toBe('bypassPermissions')
      expect(store.get(info.id)?.permissionMode).toBe('bypassPermissions')
      expect(legacyViewOf(log).filter((event) => event.type === 'session/agent')).toHaveLength(1)

      const canUseTool = live.canUseTool as (
        tool: string,
        input: unknown,
        ctx: { signal: AbortSignal; toolUseID: string },
      ) => Promise<{ behavior: string }>
      const allowed = await canUseTool(
        'Write',
        { file_path: join(TEST_CWD, 'pinned-failure.txt'), content: 'x' },
        { signal: new AbortController().signal, toolUseID: 'tu-pinned-failure' },
      )
      expect(allowed.behavior).toBe('allow')
    } finally {
      log.appendDurable = original
    }

    const cleared = await sm.setAgent(info.id, null)
    expect(cleared.permissionMode).toBe('acceptEdits')
    expect(sm.get(info.id).permissionMode).toBe('acceptEdits')
  })

  it('canUseTool short-circuits when permissionMode is bypassPermissions', async () => {
    const info = await sm.create({})
    await sm.setPermissionMode(info.id, 'bypassPermissions')
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<{ behavior: string }>
    const ctrl = new AbortController()
    const res = await canUseTool(
      'Bash',
      { command: 'echo hi' },
      { signal: ctrl.signal, toolUseID: 'tu-bypass' },
    )
    expect(res.behavior).toBe('allow')
    // No pending permission should be queued — the callback resolved
    // immediately rather than parking for user input.
    expect(sm.listPending(info.id)).toHaveLength(0)
  })

  // --- AskUserQuestion interactive flow ---
  //
  // The SDK routes AskUserQuestion through canUseTool just like any other
  // tool. We intercept the 'AskUserQuestion' toolName specifically and
  // park a pending question instead of a permission. The user's answer
  // resolves the SDK's promise as `deny` with a JSON `message` — that's
  // the only way to fully override the SDK's built-in placeholder
  // handler (verified against SDK 2.1.133 with PreToolUse/PostToolUse;
  // neither hook path actually short-circuits the built-in handler).

  it('canUseTool parks an AskUserQuestion as a pending question (kind=question)', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<unknown>
    const ctrl = new AbortController()
    void canUseTool(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Pick a color',
            header: 'Color',
            multiSelect: false,
            options: [
              { label: 'red', description: 'like fire' },
              { label: 'blue', description: 'like sky' },
            ],
          },
          {
            question: 'Pick languages',
            header: 'Langs',
            multiSelect: true,
            options: [
              { label: 'english' },
              { label: 'chinese' },
              { label: 'spanish' },
            ],
          },
        ],
      },
      { signal: ctrl.signal, toolUseID: 'tu-question-1' },
    )
    await tick()
    const pending = sm.listPending(info.id)
    expect(pending).toHaveLength(1)
    const head = pending[0]
    if (head.kind !== 'question') throw new Error('expected question kind')
    expect(head.toolName).toBe('AskUserQuestion')
    expect(head.questions).toHaveLength(2)
    expect(head.questions[0].options.map((o) => o.label)).toEqual(['red', 'blue'])
    expect(head.questions[1].multiSelect).toBe(true)
  })

  it('answerQuestion resolves the SDK promise with a deny + JSON message payload', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<{ behavior: string; message?: string; interrupt?: boolean; toolUseID?: string }>
    const ctrl = new AbortController()
    const promise = canUseTool(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Which language?',
            options: [{ label: 'english' }, { label: 'chinese' }],
          },
          {
            question: 'Which frameworks?',
            multiSelect: true,
            options: [{ label: 'react' }, { label: 'vue' }, { label: 'svelte' }],
          },
        ],
      },
      { signal: ctrl.signal, toolUseID: 'tu-question-2' },
    )
    await tick()
    const pid = sm.listPending(info.id)[0].id
    sm.answerQuestion(info.id, pid, ['chinese', ['react', 'svelte']])
    const resolved = await promise
    expect(resolved.behavior).toBe('deny')
    expect((resolved as { interrupt?: boolean }).interrupt).toBe(false)
    expect(resolved.toolUseID).toBe('tu-question-2')
    // The message body is the JSON the model reads as tool_result.
    const parsed = JSON.parse(resolved.message!)
    expect(parsed.answers).toEqual([
      { question: 'Which language?', answer: 'chinese' },
      { question: 'Which frameworks?', answer: ['react', 'svelte'] },
    ])
    // Pending cleared on answer.
    expect(sm.listPending(info.id)).toHaveLength(0)
  })

  it('answerQuestion encodes skipped questions as null', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<{ behavior: string; message?: string }>
    const ctrl = new AbortController()
    const promise = canUseTool(
      'AskUserQuestion',
      {
        questions: [
          { question: 'Pick a fruit', options: [{ label: 'apple' }, { label: 'banana' }] },
          { question: 'Pick a number', options: [{ label: '1' }, { label: '2' }] },
        ],
      },
      { signal: ctrl.signal, toolUseID: 'tu-skip' },
    )
    await tick()
    const pid = sm.listPending(info.id)[0].id
    sm.answerQuestion(info.id, pid, ['apple', null])
    const resolved = await promise
    const parsed = JSON.parse(resolved.message!)
    expect(parsed.answers).toEqual([
      { question: 'Pick a fruit', answer: 'apple' },
      { question: 'Pick a number', answer: null },
    ])
  })

  it('decide refuses to act on a pending question', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<unknown>
    const ctrl = new AbortController()
    void canUseTool(
      'AskUserQuestion',
      { questions: [{ question: 'x', options: [{ label: 'y' }] }] },
      { signal: ctrl.signal, toolUseID: 'tu-decide-guard' },
    )
    await tick()
    const pid = sm.listPending(info.id)[0].id
    // decide() is async now (it may switch permission mode after a plan
    // approval), so the broker's synchronous throw surfaces as a rejection.
    await expect(sm.decide(info.id, pid, { behavior: 'deny' })).rejects.toThrow(
      /interactive question/i,
    )
  })

  it('answerQuestion refuses to act on a pending permission', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<unknown>
    const ctrl = new AbortController()
    void canUseTool(
      'Bash',
      { command: 'ls' },
      { signal: ctrl.signal, toolUseID: 'tu-answer-guard' },
    )
    await tick()
    const pid = sm.listPending(info.id)[0].id
    expect(() => sm.answerQuestion(info.id, pid, [null])).toThrow(
      /not an interactive question/i,
    )
  })

  it('approving an ExitPlanMode plan switches the session to the chosen execution mode', async () => {
    const info = await sm.create({ permissionMode: 'plan' })
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<unknown>
    const ctrl = new AbortController()
    void canUseTool(
      'ExitPlanMode',
      { plan: 'do the thing' },
      { signal: ctrl.signal, toolUseID: 'tu-plan' },
    )
    await tick()
    const pid = sm.listPending(info.id)[0].id
    await sm.decide(info.id, pid, { behavior: 'allow', planTargetMode: 'acceptEdits' })
    // Session left plan mode and landed in the chosen execution mode.
    expect(sm.get(info.id).permissionMode).toBe('acceptEdits')
    // And the SDK was told to release the plan lock (forward 'default' for the
    // non-plan target).
    expect(mockHandles[0].setPermissionMode).toHaveBeenCalledWith('default')
  })

  it('approving an ExitPlanMode plan with no target defaults to "default" mode', async () => {
    const info = await sm.create({ permissionMode: 'plan' })
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<unknown>
    const ctrl = new AbortController()
    void canUseTool('ExitPlanMode', { plan: 'p' }, { signal: ctrl.signal, toolUseID: 'tu-plan2' })
    await tick()
    const pid = sm.listPending(info.id)[0].id
    await sm.decide(info.id, pid, { behavior: 'allow' })
    expect(sm.get(info.id).permissionMode).toBe('default')
  })

  it('AskUserQuestion is never auto-allowed under bypassPermissions (interactive is not bypassable)', async () => {
    const info = await sm.create({})
    await sm.setPermissionMode(info.id, 'bypassPermissions')
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<unknown>
    const ctrl = new AbortController()
    void canUseTool(
      'AskUserQuestion',
      { questions: [{ question: 'q', options: [{ label: 'a' }] }] },
      { signal: ctrl.signal, toolUseID: 'tu-bypass-question' },
    )
    await tick()
    // Even in bypass mode, a question is parked — the model is explicitly
    // asking for human input, and silently auto-allowing it would leave
    // the CLI's built-in placeholder handler to answer. That's the exact
    // failure mode the interactive path is here to fix.
    expect(sm.listPending(info.id)).toHaveLength(1)
    expect(sm.listPending(info.id)[0].kind).toBe('question')
  })

  it('aborting a pending question resolves the SDK promise as deny(aborted)', async () => {
    const info = await sm.create({})
    const canUseTool = mockHandles[0].options.canUseTool as (
      tool: string,
      input: unknown,
      ctx: { signal: AbortSignal; toolUseID: string },
    ) => Promise<{ behavior: string; message?: string }>
    const ctrl = new AbortController()
    const promise = canUseTool(
      'AskUserQuestion',
      { questions: [{ question: 'q', options: [{ label: 'a' }] }] },
      { signal: ctrl.signal, toolUseID: 'tu-abort' },
    )
    await tick()
    ctrl.abort()
    const resolved = await promise
    expect(resolved.behavior).toBe('deny')
    expect(resolved.message).toBe('aborted')
    expect(sm.listPending(info.id)).toHaveLength(0)
  })

  describe('listResumable', () => {
    it('maps SDK listSessions output and annotates known/running/terminated', async () => {
      const live = await sm.create({ cwd: '/tmp/live' })
      mockListSessions.mockResolvedValueOnce([
        // a live session this app created
        { sessionId: live.id, summary: 'Live one', cwd: '/tmp/live', lastModified: 300, createdAt: 100 },
        // a session the CLI created — unknown to this app
        { sessionId: 'cli-xyz', firstPrompt: 'Hello from CLI', cwd: '/tmp/cli', lastModified: 500 },
        // a customTitle (CLI /rename) IS the session's real title
        { sessionId: 'title', customTitle: 'My Title', summary: 'ignored', lastModified: 400, gitBranch: 'main' },
        // NO derived fallback: summary/firstPrompt must never become the
        // title — an untitled session stays untitled (the picker labels
        // rows with firstPrompt itself as a display-only preview)
        { sessionId: 'both', summary: 'Latest question text', firstPrompt: 'First question', lastModified: 600 },
      ])

      const list = await sm.listResumable()

      // Sorted newest-first by lastModified: both(600) > cli-xyz(500) > title(400) > live(300)
      expect(list.map((s) => s.sessionId)).toEqual(['both', 'cli-xyz', 'title', live.id])

      const cli = list.find((s) => s.sessionId === 'cli-xyz')!
      expect(cli.known).toBe(false)
      expect(cli.running).toBe(false)
      // firstPrompt is NOT adopted as the title — untitled stays untitled.
      expect(cli.title).toBeUndefined()
      expect(cli.firstPrompt).toBe('Hello from CLI')

      // Unknown session with both fields: neither summary nor firstPrompt
      // becomes the title.
      const both = list.find((s) => s.sessionId === 'both')!
      expect(both.known).toBe(false)
      expect(both.title).toBeUndefined()

      const liveRow = list.find((s) => s.sessionId === live.id)!
      expect(liveRow.known).toBe(true)
      expect(liveRow.running).toBe(true)
      // The SDK's display `summary` is not adopted either.
      expect(liveRow.title).toBeUndefined()

      const title = list.find((s) => s.sessionId === 'title')!
      expect(title.title).toBe('My Title')
      expect(title.gitBranch).toBe('main')
    })

    it('prefers the app-known title over the SDK display title for known sessions', async () => {
      const live = await sm.create({ cwd: '/tmp/live2' })
      await sm.rename(live.id, 'App-side title')
      mockListSessions.mockResolvedValueOnce([
        // The SDK's display title prefers the LAST user prompt — the manager
        // must override it with the app's own title for known sessions.
        { sessionId: live.id, summary: 'Latest question text', cwd: '/tmp/live2', lastModified: 900 },
      ])
      const list = await sm.listResumable()
      expect(list).toHaveLength(1)
      expect(list[0].known).toBe(true)
      expect(list[0].title).toBe('App-side title')

      // Dormant half — the picker's most common shape: the same override
      // must run off the persisted meta alone (rename → unload → the store
      // keeps the title; there is no live holder to read it from).
      await sm.unload(live.id)
      mockListSessions.mockResolvedValueOnce([
        { sessionId: live.id, summary: 'Latest question text', cwd: '/tmp/live2', lastModified: 901 },
      ])
      const dormant = await sm.listResumable()
      expect(dormant).toHaveLength(1)
      expect(dormant[0].known).toBe(true)
      expect(dormant[0].running).toBe(false)
      expect(dormant[0].title).toBe('App-side title')

      // A CLI-side /rename lands as the on-disk customTitle — it wins over
      // the app-known title so the picker reflects the freshest name.
      mockListSessions.mockResolvedValueOnce([
        { sessionId: live.id, customTitle: 'CLI rename', summary: 'Latest question text', cwd: '/tmp/live2', lastModified: 902 },
      ])
      const cliRenamed = await sm.listResumable()
      expect(cliRenamed).toHaveLength(1)
      expect(cliRenamed[0].title).toBe('CLI rename')
    })

    it('forwards the dir scope to the SDK', async () => {
      await sm.listResumable({ dir: '/tmp/project' })
      expect(mockListSessions).toHaveBeenCalledWith({ dir: '/tmp/project' })
    })

    it('degrades to an empty list when the SDK throws', async () => {
      mockListSessions.mockRejectedValueOnce(new Error('disk gone'))
      expect(await sm.listResumable()).toEqual([])
    })

    it('lists native and claude sessions together, each annotated with its own provider', async () => {
      // A live native session (its log header is written synchronously at
      // create) plus a scripted claude listSessions row: the picker must span
      // both providers without cross-annotation (spec Acceptance 1).
      const requests = captureNativeRequests(sm)
      const native = await sm.create({ provider: 'native', cwd: TEST_CWD, model: 'test-model' })
      await sm.send(native.id, 'native question')
      await waitFor(() => requests.length === 1)

      const claude = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      mockListSessions.mockResolvedValueOnce([
        { sessionId: claude.id, summary: 'Claude live', cwd: TEST_CWD, lastModified: 900 },
        { sessionId: 'cli-only', firstPrompt: 'CLI hello', cwd: TEST_CWD, lastModified: 800 },
      ])

      const list = await sm.listResumable()

      const nativeRow = list.find((s) => s.sessionId === native.id)
      expect(nativeRow).toBeDefined()
      expect(nativeRow!.provider).toBe('native')
      expect(nativeRow!.known).toBe(true)
      expect(nativeRow!.running).toBe(true)

      const claudeRow = list.find((s) => s.sessionId === claude.id)
      expect(claudeRow).toBeDefined()
      expect(claudeRow!.provider).toBe('claude')
      expect(claudeRow!.known).toBe(true)

      const cliRow = list.find((s) => s.sessionId === 'cli-only')
      expect(cliRow).toBeDefined()
      expect(cliRow!.provider).toBe('claude')
      expect(cliRow!.known).toBe(false)

      // No cross-annotation: the ONLY native-badged row is the native session,
      // and no claude row carries the native id.
      expect(list.filter((s) => s.provider === 'native').map((s) => s.sessionId)).toEqual([native.id])
    })
  })

  describe('resume() adopts unknown disk sessions', () => {
    it('synthesises a SessionMeta from getSessionInfo and resumes', async () => {
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: 'orphan',
        cwd: dir,
        summary: 'Orphaned session',
        lastModified: 1234,
        createdAt: 1000,
      })

      const info = await sm.resume('orphan', { allowAdopt: true })
      expect(info.id).toBe('orphan')
      expect(info.running).toBe(true)
      // Spawned with resume pointing at the adopted id.
      const handle = mockHandles[mockHandles.length - 1]
      expect(handle.options.resume).toBe('orphan')
      // The session is now adopted into the store (known on next listing).
      expect(store.get('orphan')).toBeTruthy()
      // NO derived title: the SDK's summary/firstPrompt must never become the
      // session's title — an untitled session stays untitled (sidebar falls
      // back to the id prefix), and the resume spawn passes no `title`, so the
      // CLI never bakes the derived name into the transcript as custom-title.
      expect(info.title).toBeUndefined()
      expect(store.get('orphan')?.title).toBeUndefined()
      expect(handle.options.title).toBeUndefined()
    })

    it('carries a real on-disk customTitle into the adopted meta (and spawns with it)', async () => {
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: 'orphan-titled',
        cwd: dir,
        summary: 'ignored display title',
        customTitle: 'Disk rename',
        lastModified: 1234,
        createdAt: 1000,
      })

      const info = await sm.resume('orphan-titled', { allowAdopt: true })
      // A CLI-side /rename is a REAL title — carried into the store and the
      // spawn options, unlike the derived summary/firstPrompt fallbacks.
      expect(info.title).toBe('Disk rename')
      expect(store.get('orphan-titled')?.title).toBe('Disk rename')
      const handle = mockHandles[mockHandles.length - 1]
      expect(handle.options.title).toBe('Disk rename')
    })

    it('resumes an adopted CLI session with the default 1M beta (no persisted meta)', async () => {
      // A CLI-created session has no app-side SessionMeta, so getSessionInfo
      // can't supply betas — the resume must default to the 1M flag instead of
      // silently dropping to the model's default 200K window.
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: 'orphan-cli',
        cwd: dir,
        summary: 'CLI session',
        lastModified: 1234,
        createdAt: 1000,
      })

      await sm.resume('orphan-cli', { allowAdopt: true })
      const handle = mockHandles[mockHandles.length - 1]
      expect(handle.options.betas).toEqual([ONE_M_CONTEXT_BETA])
      // Defaulted value must be persisted so later resume/fork/clear inherit it.
      expect(store.get('orphan-cli')?.betas).toEqual([ONE_M_CONTEXT_BETA])
    })

    it('404s when the session exists neither in store nor on disk', async () => {
      mockGetSessionInfo.mockResolvedValueOnce(undefined)
      await expect(sm.resume('ghost', { allowAdopt: true })).rejects.toMatchObject({ status: 404 })
    })

    it('adopts a disk session under the provider that owns its transcript, not the host default', async () => {
      // A native-default host must still adopt CLI-created sessions the
      // /resume picker surfaces: the native provider has no getSessionInfo,
      // so probing only the default provider 404s a transcript the claude
      // provider owns on disk.
      const smNativeDefault = new SessionManager({ store, defaultProvider: 'native', modelSwitchRetryDelayMs: 5 })
      try {
        mockGetSessionInfo.mockResolvedValueOnce({
          sessionId: 'cli-orphan',
          cwd: dir,
          lastModified: 1234,
          createdAt: 1000,
        })

        const info = await smNativeDefault.resume('cli-orphan', { allowAdopt: true })
        expect(info.id).toBe('cli-orphan')
        expect(info.provider).toBe('claude')
        expect(info.running).toBe(true)
        // Adopted under the OWNING provider, so later resume/fork/clear stay
        // on it (provider is pinned in the persisted meta).
        expect(store.get('cli-orphan')?.provider).toBe('claude')
        const handle = mockHandles[mockHandles.length - 1]
        expect(handle.options.resume).toBe('cli-orphan')
      } finally {
        await smNativeDefault.shutdown()
      }
    })

    it('still 404s an unknown id when no provider owns a disk transcript (native default)', async () => {
      const smNativeDefault = new SessionManager({ store, defaultProvider: 'native', modelSwitchRetryDelayMs: 5 })
      try {
        mockGetSessionInfo.mockResolvedValueOnce(undefined)
        await expect(smNativeDefault.resume('ghost', { allowAdopt: true })).rejects.toMatchObject({ status: 404 })
      } finally {
        await smNativeDefault.shutdown()
      }
    })

    it('coalesces concurrent resume() calls into a single spawn (no duplicate process)', async () => {
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: 'orphan',
        cwd: dir,
        summary: 'Orphaned session',
        lastModified: 1234,
        createdAt: 1000,
      })

      const p1 = sm.resume('orphan', { allowAdopt: true })
      const p2 = sm.resume('orphan', { allowAdopt: true })
      const [info1, info2] = await Promise.all([p1, p2])
      expect(info1.id).toBe('orphan')
      expect(info2.id).toBe('orphan')
      const spawnedHandles = mockHandles.filter((h) => h.options.resume === 'orphan')
      expect(spawnedHandles).toHaveLength(1)
      expect(sm.get('orphan').running).toBe(true)
    })

    it('resume() without allowAdopt refuses disk-only sessions instead of adopting them', async () => {
      // Post-delete / never-tracked shape: transcript on disk, no store entry.
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: 'orphan',
        cwd: dir,
        summary: 'Orphaned session',
        lastModified: 1234,
        createdAt: 1000,
      })

      await expect(sm.resume('orphan')).rejects.toMatchObject({ status: 404 })
      expect(sm.list().some((s) => s.id === 'orphan')).toBe(false)
    })

    it('an explicit adoption does not join a concurrent no-adopt attempt (no inherited 404)', async () => {
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: 'orphan',
        cwd: dir,
        summary: 'Orphaned session',
        lastModified: 1234,
        createdAt: 1000,
      })

      const [auto, explicit] = await Promise.allSettled([
        sm.resume('orphan'), // automatic path: adoption forbidden, 404s
        sm.resume('orphan', { allowAdopt: true }), // explicit picker recovery
      ])
      expect(auto.status).toBe('rejected')
      expect(explicit.status).toBe('fulfilled')
      expect(sm.get('orphan').running).toBe(true)
    })

    it('resume() after delete() does not resurrect the deleted session from its surviving transcript', async () => {
      const info = await sm.create({ cwd: dir })
      await sm.delete(info.id)
      // Soft delete: the CLI transcript survives, so the SDK still knows the
      // session — without the explicit-intent gate this is exactly what a
      // late WS subscribe auto-resume would re-adopt (the /resume-replace bug).
      mockGetSessionInfo.mockResolvedValueOnce({
        sessionId: info.id,
        cwd: dir,
        summary: 'surviving transcript',
        lastModified: 1234,
        createdAt: 1000,
      })

      await expect(sm.resume(info.id)).rejects.toMatchObject({ status: 404 })
      expect(sm.list().some((s) => s.id === info.id)).toBe(false)
    })
  })

  // `!`/`!!` exec abort — the "stop" button on a bash card. execCommand is
  // mocked (see the vi.mock above) so we drive the abort path without spawning
  // a real subprocess: the mock resolves {interrupted:true} when its signal
  // aborts, otherwise hangs like a long-running command.
  describe('exec abort (Ctrl+C analogue)', () => {
    it('abortExec() aborts the in-flight command and returns interrupted:true', async () => {
      const info = await sm.create({ cwd: dir, model: 'm1' })
      // Don't await — run in the background so we can abort mid-flight. The
      // mock hangs until the signal aborts.
      const execP = sm.execInSession(info.id, 'long-running-cmd')
      // execInSession parks the AbortController before awaiting execCommand;
      // let that synchronous setup land.
      await tick()
      sm.abortExec(info.id)
      const result = await execP
      expect(result.interrupted).toBe(true)
      // execCommand received a signal (the wiring we added).
      const callOpts = vi.mocked(mockExecCommand).mock.calls[0]?.[2]
      expect(callOpts?.signal).toBeInstanceOf(AbortSignal)
    })

    it('abortExec() is a no-op when no command is running', async () => {
      const info = await sm.create({ cwd: dir, model: 'm1' })
      // No exec in flight — must not throw.
      expect(() => sm.abortExec(info.id)).not.toThrow()
    })

    it('the AbortController is cleared after execInSession settles', async () => {
      const info = await sm.create({ cwd: dir, model: 'm1' })
      const execP = sm.execInSession(info.id, 'long-running-cmd')
      await tick()
      sm.abortExec(info.id)
      await execP
      // A second abort after settle is a no-op (controller was cleared), and
      // the session is still usable.
      expect(() => sm.abortExec(info.id)).not.toThrow()
      expect(sm.get(info.id)).toBeTruthy()
    })

    it('unload() aborts an in-flight exec so it does not hang', async () => {
      const info = await sm.create({ cwd: dir, model: 'm1' })
      const execP = sm.execInSession(info.id, 'long-running-cmd')
      await tick()
      await sm.unload(info.id)
      // unload() aborted the in-flight exec, so execP resolves (interrupted)
      // instead of hanging forever (exec has no wall-clock timeout).
      const result = await execP
      expect(result.interrupted).toBe(true)
    })
  })

  describe('local `!` working-state reset', () => {
    const turnStateOf = (sid: string): { pendingTurns: number; workingSince?: number; turnActive?: boolean } => {
      const smAny = sm as unknown as {
        sessions: Map<string, { pendingTurns: number; workingSince?: number; turnActive?: boolean }>
      }
      return smAny.sessions.get(sid)!
    }

    it('resets to idle when no turn was pending (the local path triggers no SDK turn, so no result will ever arrive)', async () => {
      const info = await sm.create({ cwd: dir, model: 'm1' })
      vi.mocked(mockExecCommand).mockResolvedValueOnce({ stdout: 'out', stderr: '', exitCode: 0, interrupted: false, truncated: false })
      await sm.execInSession(info.id, 'local-cmd')
      const s = turnStateOf(info.id)
      expect(s.pendingTurns).toBe(0)
      expect(s.workingSince).toBeUndefined()
      expect(sm.list().find((x) => x.id === info.id)!.working).toBe(false)
    })

    it('preserves an in-flight turn’s working state (requireRunnable permits exec mid-turn)', async () => {
      // Regression: pushToSession caps pendingTurns at 1, so the old
      // unconditional reset after a mid-turn local `!` wiped a genuinely
      // running SDK turn's state — WorkingBubble vanished, phase-gated
      // routes opened, and the health monitor stopped watching the session.
      const info = await sm.create({ cwd: dir, model: 'm1' })
      const h = mockHandles.at(-1)!
      await sm.send(info.id, 'in-flight turn')
      const s = turnStateOf(info.id)
      expect(s.pendingTurns).toBe(1)

      vi.mocked(mockExecCommand).mockResolvedValueOnce({ stdout: 'out', stderr: '', exitCode: 0, interrupted: false, truncated: false })
      await sm.execInSession(info.id, 'local-cmd')

      // The turn's state survives — its result stays the authority.
      expect(s.pendingTurns).toBe(1)
      expect(sm.list().find((x) => x.id === info.id)!.working).toBe(true)

      h.emit({ type: 'result', subtype: 'success' })
      expect(await waitFor(() => turnStateOf(info.id).pendingTurns === 0)).toBe(true)
      expect(turnStateOf(info.id).workingSince).toBeUndefined()
    })
  })

  describe('debug introspection', () => {
    it('lists a live session with a derived phase and zeroed counters', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const row = sm.debugSessions().find((r) => r.id === info.id)
      expect(row).toMatchObject({
        id: info.id,
        phase: 'live',
        // Unknown/older metas default to claude; a fresh create persists it.
        provider: 'claude',
        running: true,
        terminated: false,
        pendingTurns: 0,
        pendingPermissions: 0,
        queuedInputs: 0,
      })
    })

    it('derives phase dormant for a session that is in the store but not live', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      await sm.unload(info.id)
      const row = sm.debugSessions().find((r) => r.id === info.id)
      expect(row?.phase).toBe('dormant')
      expect(row?.running).toBe(false)
      expect(row?.terminated).toBe(false)
    })
    it('reports the persisted provider for a dormant row (native stays native)', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      await sm.unload(info.id)
      // Simulate a meta written by a native session (or a hand-edited file):
      // the debug projection must read the store value instead of assuming
      // the claude default.
      store.upsert({ ...store.get(info.id)!, provider: 'native' })
      const row = sm.debugSessions().find((r) => r.id === info.id)
      expect(row?.phase).toBe('dormant')
      expect(row?.provider).toBe('native')
    })

    it('counts queued inputs via receivedAt-without-consumedAt predicate', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      await sm.send(info.id, 'hello')
      const row = sm.debugSessions().find((r) => r.id === info.id)
      // In the test mock, the SDK drains the input queue synchronously
      // (direct hand-off via the Pushable's parked waiter), so consumedAt
      // is stamped immediately — the predicate yields 0.
      expect(row?.queuedInputs).toBe(0)
    })

    it('does not count non-user frames (assistant) as queued inputs', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const h = mockHandles.at(-1)!
      // The pump stamps receivedAt on every frame that enters the ring.
      // An assistant frame has receivedAt but is NOT a user message —
      // countQueuedUserTurns must skip it. Emit the frame into the SDK
      // stream so the pump processes it into the history ring.
      h.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: 'reply' } })
      // Yield to the event loop so the pump can process the emitted frame.
      await new Promise((r) => setTimeout(r, 10))
      const row = sm.debugSessions().find((r) => r.id === info.id)
      expect(row?.queuedInputs).toBe(0)
      // Sanity: the assistant frame IS in the ring (pump added it).
      expect(row?.messageCount).toBeGreaterThan(0)
    })

    it('projects historyTail to routing metadata only and nulls the live-only sections off-live', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      await sm.send(info.id, 'hello')
      const detail = await sm.debugSession(info.id, 10)
      expect(detail.id).toBe(info.id)
      expect(detail.historyTail.length).toBeGreaterThan(0)
      // Exactly these six keys — a leaked SDK message body would add one.
      expect(Object.keys(detail.historyTail[0]).sort()).toEqual(
        ['consumedAt', 'parentToolUseId', 'receivedAt', 'subtype', 'type', 'uuid'].sort(),
      )
      expect(detail.historyTail[0].type).toBe('user')
      expect(detail.tasks).toEqual([])
      // recordPromptUuid runs at dispatch, so the unpaired entry is already there.
      expect(detail.promptUuids.length).toBeGreaterThan(0)
      expect(detail.cli?.stderrTail).toBeDefined()

      // A dormant session resolves from the store: in-memory collections are
      // empty and the three live-only sections are null, not an error.
      await sm.unload(info.id)
      const dormant = await sm.debugSession(info.id, 0)
      expect(dormant.phase).toBe('dormant')
      expect(dormant.contextUsage).toBeNull()
      expect(dormant.cachedContextUsage).toBeNull()
      expect(dormant.contextUsageMismatch).toBe(false)
      expect(dormant.cli).toBeNull()
      expect(dormant.toolServers).toBeNull()
      expect(dormant.historyTail).toEqual([])
      expect(dormant.withdrawnUuids).toEqual([])
      expect(dormant.tasks).toEqual([])
    })

    it('exposes the cached Lite snapshot beside the live breakdown and flags a large mismatch', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      await sm.send(info.id, 'hello')

      // Seed the pump-cached snapshot with the aggregate-bug signature
      // (995,023 cached while the CLI's own accounting says 155,641 — a 6.4×
      // divergence; normal lens jitter is well under 1.5×).
      ;(sm as unknown as { sessions: Map<string, { lastContextUsage?: Record<string, unknown> }> })
        .sessions.get(info.id)!.lastContextUsage = {
        totalTokens: 995023,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        percentage: 99.5023,
        model: 'test-model',
      }

      mockHandles[0].getContextUsage.mockResolvedValueOnce({
        categories: [],
        totalTokens: 155641,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        percentage: 16,
        model: 'test-model',
        isAutoCompactEnabled: true,
      })
      const detail = await sm.debugSession(info.id, 0)
      // Both lenses side by side — the pair that would have made the
      // 73a4960a investigation a one-call diagnosis.
      expect(detail.cachedContextUsage?.totalTokens).toBe(995023)
      expect((detail.contextUsage as { totalTokens?: number }).totalTokens).toBe(155641)
      expect(detail.contextUsageMismatch).toBe(true)

      // Matching readings (normal lens jitter) do not flag.
      ;(sm as unknown as { sessions: Map<string, { lastContextUsage?: Record<string, unknown> }> })
        .sessions.get(info.id)!.lastContextUsage = {
        totalTokens: 155641,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        percentage: 16,
        model: 'test-model',
      }
      mockHandles[0].getContextUsage.mockResolvedValueOnce({
        categories: [],
        totalTokens: 155641,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        percentage: 16,
        model: 'test-model',
        isAutoCompactEnabled: true,
      })
      const matched = await sm.debugSession(info.id, 0)
      expect(matched.contextUsageMismatch).toBe(false)

      // A DEGRADED cached snapshot is the pump's self-declared estimate for a
      // corrupt turn — it never accuses the lens of lying, however far the
      // numbers drift.
      ;(sm as unknown as { sessions: Map<string, { lastContextUsage?: Record<string, unknown> }> })
        .sessions.get(info.id)!.lastContextUsage = {
        totalTokens: 50000,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        percentage: 5,
        model: 'test-model',
        degraded: true,
      }
      mockHandles[0].getContextUsage.mockResolvedValueOnce({
        categories: [],
        totalTokens: 300000,
        maxTokens: 1000000,
        rawMaxTokens: 1000000,
        percentage: 30,
        model: 'test-model',
        isAutoCompactEnabled: true,
      })
      const degraded = await sm.debugSession(info.id, 0)
      expect(degraded.contextUsageMismatch).toBe(false)
    })

    it('throws for an unknown session id', async () => {
      expect(() => sm.debugSessions()).not.toThrow()
      await expect(sm.debugSession('nope')).rejects.toThrow()
    })
  })

  describe('durable image references (Task 4)', () => {
    const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const pngBytes = Buffer.from(PNG_1X1, 'base64')

    /** Publish the fixture PNG into the real object store under the fixture
     *  state dir and return the ref the upload route would hand back. */
    async function publishFixtureImage(): Promise<ImageAttachmentRef> {
      const inspected = inspectImageBytes(pngBytes)
      if (!inspected.ok) throw new Error('fixture PNG must inspect')
      const objects = new AttachmentObjectStore(dir)
      const pub = await objects.publishImage(pngBytes, inspected.image)
      return {
        id: imageRefId(pub.digest),
        mediaType: inspected.image.mediaType,
        bytes: pub.bytes,
        width: inspected.image.width,
        height: inspected.image.height,
      }
    }

    const refBlock = (ref: ImageAttachmentRef) => ({ type: 'image' as const, attachment: ref })
    const imagePathOf = (ref: ImageAttachmentRef) =>
      imageObjectPathOf(attachmentRoot(dir), ref.id.slice('sha256:'.length))

    type RingMessage = { type: string; uuid?: string; message: { content: unknown } }
    const ringOf = (id: string): RingMessage[] => (sm as unknown as {
      sessions: Map<string, { history: RingMessage[] }>
    }).sessions.get(id)!.history

    type InputRow = { state?: string; operationId?: string; payload?: { uuid?: string; message?: { content?: unknown } }; msg?: { uuid?: string; message?: { content?: unknown } } }
    const sidecarRows = (id: string) => new TranscriptSidecar(dir, id).load() as Promise<InputRow[]>

    it('keeps the ref in ring/seq/sidecar and projects handle text + base64 for the SDK', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      const sent = await sm.sendContent(info.id, [{ type: 'text', text: 'look' }, refBlock(ref)]) as { uuid: string }
      const publicContent = [{ type: 'text', text: 'look' }, refBlock(ref)]

      // SDK copy: the handle text block followed by the verified base64 block.
      const consumed = mockHandles[0].consumed as Array<{ message: { content: unknown[] } }>
      expect(consumed).toHaveLength(1)
      expect(consumed[0].message.content).toEqual([
        { type: 'text', text: 'look' },
        { type: 'text', text: imageHandleText(ref, imagePathOf(ref)) },
        { type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/png' } },
      ])
      // The projected handle recovers the exact ref (parser/projection pair).
      expect(parseImageHandle((consumed[0].message.content[1] as { text: string }).text))
        .toEqual({ attachment: ref, path: imagePathOf(ref) })

      // Ring keeps the structured ref — no base64 anywhere in the message.
      const ringMsg = ringOf(info.id).find((m) => m.uuid === sent.uuid)!
      expect(ringMsg.message.content).toEqual(publicContent)
      expect(JSON.stringify(ringMsg)).not.toContain(PNG_1X1)

      // Seq store (the /messages read path) keeps the ref.
      const win = await sm.getTranscriptWindow(info.id)
      const seqMsg = win.messages.find((m) => (m.msg as { uuid?: string }).uuid === sent.uuid)!.msg as { message: { content: unknown } }
      expect(seqMsg.message.content).toEqual(publicContent)

      // Sidecar: the live row AND the durable input-state payload keep the ref.
      expect(await waitFor(async () => {
        const rows = await sidecarRows(info.id)
        return rows.some((r) => r.msg?.uuid === sent.uuid)
          && rows.some((r) => r.operationId === sent.uuid && r.payload !== undefined)
      })).toBe(true)
      const rows = await sidecarRows(info.id)
      const live = rows.find((r) => r.msg?.uuid === sent.uuid)!
      expect(live.msg!.message!.content).toEqual(publicContent)
      const input = rows.find((r) => r.operationId === sent.uuid && r.payload !== undefined)!
      expect(input.payload!.message!.content).toEqual(publicContent)
      expect(JSON.stringify(rows)).not.toContain(PNG_1X1)
    })

    it('rejects a dangling ref before the SDK sees it', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const missing: ImageAttachmentRef = {
        id: imageRefId('f'.repeat(64)), mediaType: 'image/png', bytes: 68, width: 1, height: 1,
      }
      const err = await sm.sendContent(info.id, [refBlock(missing)]).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(HttpError)
      expect((err as HttpError).status).toBe(400)
      expect((err as Error).message).toMatch(/image not found/)
      expect(mockHandles[0].consumed).toHaveLength(0)
      expect(ringOf(info.id)).toHaveLength(0)
    })

    it('rejects tampered stored bytes before the SDK sees them', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      const objectPath = imagePathOf(ref)
      chmodSync(objectPath, 0o600)
      const tampered = Uint8Array.from(pngBytes)
      tampered[0] ^= 0xff
      writeFileSync(objectPath, tampered)
      const err = await sm.sendContent(info.id, [refBlock(ref)]).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(HttpError)
      expect((err as HttpError).status).toBe(400)
      expect((err as Error).message).toMatch(/integrity/)
      expect(mockHandles[0].consumed).toHaveLength(0)
      expect(ringOf(info.id)).toHaveLength(0)
    })

    it('rejects a ref whose declared facts do not match the stored meta', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      await expect(sm.sendContent(info.id, [refBlock({ ...ref, bytes: ref.bytes + 1 })]))
        .rejects.toThrow(/does not match/)
      expect(mockHandles[0].consumed).toHaveLength(0)
      expect(ringOf(info.id)).toHaveLength(0)
    })

    it('leaves a legacy base64 send unchanged', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const content = [
        { type: 'text' as const, text: 'old' },
        { type: 'image' as const, source: { type: 'base64' as const, data: PNG_1X1, media_type: 'image/png' } },
      ]
      const sent = await sm.sendContent(info.id, content) as { uuid: string }
      const consumed = mockHandles[0].consumed as Array<{ message: { content: unknown[] } }>
      expect(consumed[0].message.content).toEqual(content)
      expect(ringOf(info.id).find((m) => m.uuid === sent.uuid)!.message.content).toEqual(content)
    })

    it('keeps one occurrence per duplicate ref (deduped read, distinct blocks)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      await sm.sendContent(info.id, [refBlock(ref), refBlock(ref)])
      const consumed = mockHandles[0].consumed as Array<{ message: { content: unknown[] } }>
      const handle = { type: 'text', text: imageHandleText(ref, imagePathOf(ref)) }
      const image = { type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/png' } }
      expect(consumed[0].message.content).toEqual([handle, image, handle, image])
      expect(ringOf(info.id)[0].message.content).toEqual([refBlock(ref), refBlock(ref)])
    })

    it('queues a mid-turn ref send as ref-only durable state and materializes the projection at the turn terminal', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      await sm.send(info.id, 'turn1')
      const queued = await sm.sendContent(info.id, [refBlock(ref)]) as { uuid: string }
      // Not dispatched yet: only turn1 reached the SDK.
      expect(mockHandles[0].consumed).toHaveLength(1)
      expect(await waitFor(async () =>
        (await sidecarRows(info.id)).some((r) => r.state === 'queued-not-published' && r.payload?.uuid === queued.uuid),
      )).toBe(true)
      const rows = await sidecarRows(info.id)
      const qrow = rows.find((r) => r.state === 'queued-not-published' && r.payload?.uuid === queued.uuid)!
      expect(qrow.payload!.message!.content).toEqual([refBlock(ref)])
      expect(JSON.stringify(qrow)).not.toContain(PNG_1X1)

      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: info.id })
      expect(await waitFor(() => mockHandles[0].consumed.length === 2)).toBe(true)
      const second = mockHandles[0].consumed[1] as { uuid?: string; message: { content: unknown[] } }
      expect(second.uuid).toBe(queued.uuid)
      expect(second.message.content).toEqual([
        { type: 'text', text: imageHandleText(ref, imagePathOf(ref)) },
        { type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/png' } },
      ])
      // The materialized ring copy keeps the ref.
      expect(ringOf(info.id).find((m) => m.uuid === queued.uuid)!.message.content).toEqual([refBlock(ref)])
    })

    it('crash recovery re-resolves and re-projects a queued image ref before re-dispatch', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      await sm.send(info.id, 'turn1')
      const queued = await sm.sendContent(info.id, [refBlock(ref)]) as { uuid: string }
      expect(await waitFor(async () =>
        (await sidecarRows(info.id)).some((r) => r.state === 'queued-not-published' && r.payload?.uuid === queued.uuid),
      )).toBe(true)
      await sm.unload(info.id) // crash: the in-memory writer queue + projection die
      await sm.resume(info.id)
      expect(await waitFor(() => (mockHandles[1]?.consumed.length ?? 0) >= 1)).toBe(true)
      const recovered = (mockHandles[1].consumed as Array<{ uuid?: string; message: { content: unknown[] } }>)
        .find((m) => m.uuid === queued.uuid)!
      // The durable row stores only the public ref; recovery must rebuild the
      // projected SDK form (handle text + verified base64), not enqueue the ref.
      expect(recovered.message.content).toEqual([
        { type: 'text', text: imageHandleText(ref, imagePathOf(ref)) },
        { type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/png' } },
      ])
      // The materialized public ring copy keeps the ref.
      expect(ringOf(info.id).find((m) => m.uuid === queued.uuid)!.message.content).toEqual([refBlock(ref)])
    })

    it('resolves file blocks and image refs together in one send', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      mkdirSync(join(dir, UPLOAD_SUBDIR), { recursive: true })
      const filePath = join(dir, UPLOAD_SUBDIR, 'note.txt')
      const fileBytes = Buffer.from('hello')
      writeFileSync(filePath, fileBytes)
      const fileDigest = createHash('sha256').update(fileBytes).digest('hex')
      ;(sm as unknown as { uploadStore: { record: (entries: unknown[]) => void } }).uploadStore.record([{
        id: 'file-1', path: filePath, cwd: dir, name: 'note.txt', size: fileBytes.length,
        uploadedAt: 1, sessionTitle: '', sessionId: info.id, digest: fileDigest,
      }])
      const ref = await publishFixtureImage()
      const sent = await sm.sendContent(info.id, [
        { type: 'text', text: 'both' },
        { type: 'file', attachment: { id: 'file-1', name: 'note.txt', size: fileBytes.length } },
        refBlock(ref),
      ]) as { uuid: string }
      const consumed = mockHandles[0].consumed as Array<{ message: { content: unknown[] } }>
      expect(consumed[0].message.content).toEqual([
        { type: 'text', text: 'both' },
        { type: 'text', text: fileHandleText({ id: 'file-1', name: 'note.txt', size: fileBytes.length, digest: fileDigest }, filePath) },
        { type: 'text', text: imageHandleText(ref, imagePathOf(ref)) },
        { type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/png' } },
      ])
      expect(ringOf(info.id).find((m) => m.uuid === sent.uuid)!.message.content).toEqual([
        { type: 'text', text: 'both' },
        { type: 'file', attachment: { id: 'file-1', name: 'note.txt', size: fileBytes.length, digest: fileDigest } },
        refBlock(ref),
      ])
    })
  })

  describe('durable image references — history/reconcile recovery (Task 6)', () => {
    const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const pngBytes = Buffer.from(PNG_1X1, 'base64')

    async function publishFixtureImage(): Promise<ImageAttachmentRef> {
      const inspected = inspectImageBytes(pngBytes)
      if (!inspected.ok) throw new Error('fixture PNG must inspect')
      const objects = new AttachmentObjectStore(dir)
      const pub = await objects.publishImage(pngBytes, inspected.image)
      return {
        id: imageRefId(pub.digest),
        mediaType: inspected.image.mediaType,
        bytes: pub.bytes,
        width: inspected.image.width,
        height: inspected.image.height,
      }
    }
    const refBlock = (ref: ImageAttachmentRef) => ({ type: 'image' as const, attachment: ref })
    const b64Block = { type: 'image' as const, source: { type: 'base64' as const, data: PNG_1X1, media_type: 'image/png' } }
    const imagePathOf = (ref: ImageAttachmentRef) =>
      imageObjectPathOf(attachmentRoot(dir), ref.id.slice('sha256:'.length))

    type RingMessage = { type: string; uuid?: string; message: { content: unknown } }
    const ringOf = (id: string): RingMessage[] => (sm as unknown as {
      sessions: Map<string, { history: RingMessage[] }>
    }).sessions.get(id)!.history

    const readPageSpy = () => vi.spyOn(
      sm as unknown as { readProviderHistoryPage: (provider: unknown, id: string, opts: { limit: number; afterUuid?: string }) => Promise<unknown> },
      'readProviderHistoryPage',
    )

    /** Write a real CLI JSONL transcript under the fixture config dir so the
     *  provider's reconcile/search readers (which go through normalize) see it. */
    function writeJsonl(id: string, lines: Array<Record<string, unknown>>): void {
      const proj = join(dir, 'projects', 'D--test')
      mkdirSync(proj, { recursive: true })
      writeFileSync(join(proj, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    }
    const userLine = (uuid: string, content: unknown) => ({
      type: 'user', uuid, timestamp: '2026-11-20T00:00:00.000Z', message: { role: 'user', content },
    })
    const assistantLine = (uuid: string) => ({
      type: 'assistant', uuid, timestamp: '2026-11-20T00:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    })

    /** Run `fn` with CLAUDE_CONFIG_DIR pointed at the fixture dir, restoring
     *  the prior value afterwards (the provider readers resolve it lazily). */
    async function withConfigDir<T>(fn: () => Promise<T>): Promise<T> {
      const prev = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        return await fn()
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prev
      }
    }

    it('resume ring seed recovers a ref from the handle when the sidecar has none', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: info.id })
      await tick()
      await sm.unload(info.id)
      const handle = imageHandleText(ref, imagePathOf(ref))
      const readPage = readPageSpy()
      try {
        await withConfigDir(async () => {
          // The disk page carries the SDK projection (handle text + base64).
          readPage.mockResolvedValue({
            messages: [userLine('V1', [{ type: 'text', text: handle }, b64Block]), assistantLine('A1')],
            totalCount: 2, startIndex: 0, hasMore: false,
          })
          await sm.resume(info.id)
        })
        const ringMsg = ringOf(info.id).find((m) => m.uuid === 'V1')!
        expect(ringMsg.message.content).toEqual([refBlock(ref)])
        expect(JSON.stringify(ringMsg)).not.toContain(PNG_1X1)
      } finally {
        readPage.mockRestore()
      }
    })

    it('resume ring seed prefers the sidecar ref by uuid over an altered disk handle', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      // Populate the durable sidecar with the public ref row (uuid = sent.uuid).
      const sent = await sm.sendContent(info.id, [{ type: 'text', text: 'look' }, refBlock(ref)]) as { uuid: string }
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: info.id })
      await tick()
      await sm.unload(info.id)
      // The disk handle is altered (digest slots disagree) → normalize would
      // leave base64; the sidecar ref must win by uuid.
      const altered = imageHandleText(ref, imagePathOf(ref))
        .replace(`attachment:${ref.id}`, `attachment:sha256:${'b'.repeat(64)}`)
      const readPage = readPageSpy()
      try {
        await withConfigDir(async () => {
          readPage.mockResolvedValue({
            messages: [
              { type: 'user', uuid: sent.uuid, timestamp: '2026-11-20T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: altered }, b64Block] } },
              assistantLine('A1'),
            ],
            totalCount: 2, startIndex: 0, hasMore: false,
          })
          await sm.resume(info.id)
        })
        const ringMsg = ringOf(info.id).find((m) => m.uuid === sent.uuid)!
        expect(ringMsg.message.content).toEqual([{ type: 'text', text: 'look' }, refBlock(ref)])
        expect(JSON.stringify(ringMsg)).not.toContain(PNG_1X1)
      } finally {
        readPage.mockRestore()
      }
    })

    it('resume ring seed leaves a legacy base64 row (no handle, no sidecar ref) unchanged', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: info.id })
      await tick()
      await sm.unload(info.id)
      const readPage = readPageSpy()
      try {
        await withConfigDir(async () => {
          readPage.mockResolvedValue({
            messages: [userLine('V1', [{ type: 'text', text: 'old' }, b64Block]), assistantLine('A1')],
            totalCount: 2, startIndex: 0, hasMore: false,
          })
          await sm.resume(info.id)
        })
        const ringMsg = ringOf(info.id).find((m) => m.uuid === 'V1')!
        expect(ringMsg.message.content).toEqual([{ type: 'text', text: 'old' }, b64Block])
      } finally {
        readPage.mockRestore()
      }
    })

    it('composeTranscriptEntries recovers refs from the real JSONL into the seq store', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      const handle = imageHandleText(ref, imagePathOf(ref))
      await withConfigDir(async () => {
        writeJsonl(info.id, [
          userLine('V1', [{ type: 'text', text: handle }, b64Block]),
          assistantLine('A1'),
        ])
        const win = await sm.getTranscriptWindow(info.id)
        const seqMsg = win.messages.find((m) => (m.msg as { uuid?: string }).uuid === 'V1')!.msg as { message: { content: unknown } }
        expect(seqMsg.message.content).toEqual([refBlock(ref)])
        expect(JSON.stringify(seqMsg)).not.toContain(PNG_1X1)
      })
    })

    it('fork resolves inherited image refs into the fork ring and seq store', async () => {
      const source = await sm.create({ cwd: TEST_CWD })
      const ref = await publishFixtureImage()
      const handle = imageHandleText(ref, imagePathOf(ref))
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: source.id })
      await tick()
      await withConfigDir(async () => {
        writeJsonl(source.id, [
          userLine('V1', [{ type: 'text', text: handle }, b64Block]),
          assistantLine('A1'),
        ])
        const forked = await sm.fork(source.id)
        const ringMsg = ringOf(forked.id).find((m) => m.uuid === 'V1')!
        expect(ringMsg.message.content).toEqual([refBlock(ref)])
        expect(JSON.stringify(ringMsg)).not.toContain(PNG_1X1)
        const win = await sm.getTranscriptWindow(forked.id)
        const seqMsg = win.messages.find((m) => (m.msg as { uuid?: string }).uuid === 'V1')!.msg as { message: { content: unknown } }
        expect(seqMsg.message.content).toEqual([refBlock(ref)])
      })
    })

    it('side chat resume recovers refs for its own post-boundary image prompt', async () => {
      const parent = await sm.create({ cwd: TEST_CWD, title: 'parent' })
      const ref = await publishFixtureImage()
      const handle = imageHandleText(ref, imagePathOf(ref))
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: parent.id })
      await tick()
      const readPage = readPageSpy()
      try {
        await withConfigDir(async () => {
          writeJsonl(parent.id, [
            userLine('V1', [{ type: 'text', text: handle }, b64Block]),
            assistantLine('A1'),
          ])
          // createSideChat captures the parent tail uuid ('A1') via a limit-1
          // page; the inherited parent prefix stays behind that boundary.
          readPage.mockImplementation(async (_p: unknown, id: string, opts: { limit: number; afterUuid?: string }) => {
            if (id === parent.id && opts.limit === 1) {
              return { messages: [assistantLine('A1')], totalCount: 2, startIndex: 1, hasMore: false }
            }
            // The Side Chat's own resume seed: only post-boundary rows, whose
            // image prompt still carries the SDK handle + base64 projection.
            if (opts.afterUuid === 'A1') {
              return { messages: [userLine('V2', [{ type: 'text', text: handle }, b64Block]), assistantLine('A2')], totalCount: 2, startIndex: 0, hasMore: false }
            }
            return { messages: [], totalCount: 0, startIndex: 0, hasMore: false }
          })
          const side = await sm.createSideChat(parent.id)
          // The Side Chat's own log (fork copy of the parent prefix + its own
          // post-boundary turn). Present so reconcile observes the target log
          // (spec §11) rather than failing closed as source-lost.
          writeJsonl(side.id, [
            userLine('V1', [{ type: 'text', text: handle }, b64Block]),
            assistantLine('A1'),
            userLine('V2', [{ type: 'text', text: handle }, b64Block]),
            assistantLine('A2'),
          ])
          await sm.unload(side.id)
          await sm.resume(side.id)
          const ringMsg = ringOf(side.id).find((m) => m.uuid === 'V2')!
          expect(ringMsg.message.content).toEqual([refBlock(ref)])
          expect(JSON.stringify(ringMsg)).not.toContain(PNG_1X1)
          // The inherited parent prompt is NOT surfaced in the Side Chat ring.
          expect(ringOf(side.id).some((m) => m.uuid === 'V1')).toBe(false)
        })
      } finally {
        readPage.mockRestore()
      }
    })
  })

  describe('transcript seq store (Task 3 wiring)', () => {
    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      })
    }

    const loadTranscriptRows = (sessionId: string) => new TranscriptSidecar(dir, sessionId).load()
    const transcriptRowCount = async (sessionId: string) => (await loadTranscriptRows(sessionId)).length

    it('T7b-1: idle send records durable dispatch states and still broadcasts + seqs synchronously', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'hello')
      // Observable behavior preserved synchronously: prompt in the seq space.
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect((win.messages[0].msg as { message: { content: string } }).message.content).toBe('hello')
      // Durable dispatch states commit fire-and-forget (Task 1); wait for them.
      expect(await waitFor(async () => {
        const rows = await loadTranscriptRows(info.id)
        const states = rows.filter((r) => (r as { operationId?: string }).operationId).map((r) => (r as { state?: string }).state)
        return states.length === 2 && states[0] === 'enqueue-not-attempted' && states[1] === 'enqueue-attempted'
      })).toBe(true)
    })

    it('T7b-2: mid-turn root prompt is queued-not-published and materializes after the prior result (A,R,U append-only)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'turn1')                 // idle → seq 0 (U1)
      emitAssistant('A', 'reply')                     // seq 1
      const queued = await sm.send(info.id, 'turn2')  // mid-turn → queued-not-published
      // No public seq for turn2 yet: headSeq still 2 (U1, A).
      expect(sm.transcriptHead(info.id)?.headSeq).toBe(2)
      expect(await waitFor(async () =>
        (await loadTranscriptRows(info.id)).some((r) => (r as { state?: string }).state === 'queued-not-published'),
      )).toBe(true)
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'R', session_id: info.id }) // seq 2 (R1)
      // turn2 materializes AFTER the result: U1,A,R1,U2 (append-only, no rebuild).
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([expect.any(String), 'A', 'R', (queued as { uuid: string }).uuid])
      expect(win.generation).toBe(0)
    })

    it('T7b-3: a retried send with the same clientOperationId returns the original ack and dispatches once', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const first = await sm.send(info.id, 'hello', 'op-1')
      const retry = await sm.send(info.id, 'hello', 'op-1')
      // Same key → original ack, no second prompt minted.
      expect((retry as { uuid: string }).uuid).toBe((first as { uuid: string }).uuid)
      expect(mockHandles[0].consumed).toHaveLength(1)
      // A different key dispatches a new prompt (distinct uuid).
      const other = await sm.send(info.id, 'world', 'op-2')
      expect((other as { uuid: string }).uuid).not.toBe((first as { uuid: string }).uuid)
    })

    it('T7b-3: the message-queued frame carries the send\'s clientOperationId (sending-tab dedup)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'turn1')
      const frames: Array<{ kind?: string; uuid?: string; clientOperationId?: string }> = []
      const sub = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of sub!.iterable) frames.push(v as { kind?: string; uuid?: string; clientOperationId?: string })
      })()
      const queued = await sm.send(info.id, 'turn2', 'op-queued') as { uuid: string }
      expect(await waitFor(() => frames.some((f) => f.kind === 'message-queued'))).toBe(true)
      const frame = frames.find((f) => f.kind === 'message-queued')!
      expect(frame.uuid).toBe(queued.uuid)
      // Without the key the sending tab cannot recognize its own optimistic
      // placeholder and paints a duplicate queued bubble pre-ack.
      expect(frame.clientOperationId).toBe('op-queued')
      sub!.unsubscribe()
    })

    it('T7b review #2: a failed idempotency record never unwinds a successful send', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const opStore = (sm as unknown as {
        clientOperationStore: { record: (id: string, entry: unknown) => Promise<void> }
      }).clientOperationStore
      vi.spyOn(opStore, 'record').mockRejectedValueOnce(new Error('disk full'))
      // The dispatch succeeded; the record is a dedup convenience. Its failure
      // must not reject the send (HTTP 500 → client retry → double dispatch).
      const sent = await sm.send(info.id, 'hello', 'op-1') as { uuid: string }
      expect(sent.uuid).toBeTruthy()
      expect(mockHandles[0].consumed).toHaveLength(1)
    })

    it('seq-assigns sent prompts and pump-ingested messages; window reads back by seq', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'hello')
      emitAssistant('a1', 'hi there')
      mockHandles[0].emit({ type: 'system', subtype: 'init', uuid: 'init1' })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)

      const win = await sm.getTranscriptWindow(info.id)
      // Durable rows only: the user prompt, the assistant reply, the result
      // frame. system/init stays out of the seq space (non-broadcast system).
      expect(win.messages.map((m) => [(m.msg as { uuid?: string }).uuid, m.seq])).toEqual([
        [expect.any(String), 0],
        ['a1', 1],
        ['r1', 2],
      ])
      expect((win.messages[0].msg as { message?: { content?: string } }).message?.content).toBe('hello')
      expect(win.totalCount).toBe(3)
      expect(win.headSeq).toBe(3)
      expect(win.hasMore).toBe(false)
      expect(sm.transcriptHead(info.id)).toEqual({ generation: 0, headSeq: 3 })
    })

    it('pages backwards by exclusive seq bound', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      for (let i = 0; i < 5; i++) emitAssistant(`a${i}`, `m${i}`)
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 6)).toBe(true)

      const page = await sm.getTranscriptWindow(info.id, 3, 2)
      expect(page.messages.map((m) => m.seq)).toEqual([1, 2])
      expect(page.hasMore).toBe(true)
      const first = await sm.getTranscriptWindow(info.id, 1, 2)
      expect(first.messages.map((m) => m.seq)).toEqual([0])
      expect(first.hasMore).toBe(false)
    })

    it('persists an ndjson sidecar; evictTranscript tombstones flow through the window and survive a reload', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'evict me')
      emitAssistant('a1', 'reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)
      await sm.getTranscriptWindow(info.id) // ensure reconcile completed

      const sidecarFile = join(dir, 'transcripts', `${info.id}.ndjson`)
      expect(existsSync(sidecarFile)).toBe(true)

      const userUuid = ((await sm.getTranscriptWindow(info.id)).messages[0].msg as { uuid?: string }).uuid as string
      expect(await sm.evictTranscript(info.id, [userUuid, 'unknown-uuid'])).toEqual([0])
      // Idempotent: a repeat evict returns nothing and appends nothing.
      expect(await sm.evictTranscript(info.id, [userUuid])).toEqual([])

      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => m.seq)).toEqual([1, 2])
      expect(win.totalCount).toBe(2)
      expect(win.headSeq).toBe(3) // seqs are not recycled

      // Simulate a process restart: a fresh manager over the same state dir
      // rehydrates the store from the sidecar, tombstone included. Wait for
      // the queued tombstone append to be visible through the real loader.
      expect(await waitFor(async () =>
        (await loadTranscriptRows(info.id)).some((row) => row.seq === 0 && row.evicted === true),
      )).toBe(true)
      const store2 = new SessionStore({ stateDir: dir })
      await store2.load()
      const sm2 = new SessionManager({ store: store2 })
      try {
        const reloaded = await sm2.getTranscriptWindow(info.id)
        expect(reloaded.messages.map((m) => m.seq)).toEqual([1, 2])
        expect(reloaded.totalCount).toBe(2)
        expect(reloaded.generation).toBe(0)
      } finally {
        await sm2.shutdown()
      }
    })

    it('unknown sessions read as empty: transcriptHead null, window empty', async () => {
      expect(sm.transcriptHead('no-such-session')).toBeNull()
      expect(await sm.evictTranscript('no-such-session', ['u1'])).toEqual([])
      const win = await sm.getTranscriptWindow('no-such-session')
      expect(win.messages).toEqual([])
      expect(win.totalCount).toBe(0)
    })

    it('does not surface the whole-message copy of a multi-block assistant reply on reload', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const base = '00bf9e30-3506-44fd-b02c-'
      const derived = (i: number) => `${base}${i.toString(16).padStart(12, '0')}`
      const blocks = [
        { type: 'thinking', thinking: 't', signature: '' },
        { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: 'a.ts' } },
        { type: 'tool_use', id: 'tu-2', name: 'Write', input: { file_path: 'b.md' } },
      ]
      // The CLI streams a multi-content-block assistant message one frame per
      // block, each with a derived uuid.
      for (let i = 0; i < blocks.length; i++) {
        mockHandles[0].emit({
          type: 'assistant',
          uuid: derived(i),
          parent_tool_use_id: null,
          message: { id: 'msg_multi', role: 'assistant', content: [blocks[i]] },
        })
      }
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)

      // Persist the duplicate exactly as the old uuid-only reconcile wrote it:
      // the whole message under the original uuid, disk-restored, at the seq
      // head. The client's newest page would otherwise render its thinking and
      // tool cards as the transcript tail (their tool_results sit far outside
      // the page, so the cards stay 'running').
      const sidecarFile = join(dir, 'transcripts', `${info.id}.ndjson`)
      const originalUuid = `${base}638463dbf3fa`
      expect(await waitFor(async () => (await transcriptRowCount(info.id)) === 3)).toBe(true)
      await nodeFs.appendFile(sidecarFile, JSON.stringify({
        seq: 3,
        uuid: originalUuid,
        type: 'assistant',
        msg: {
          type: 'assistant',
          uuid: originalUuid,
          session_id: info.id,
          parent_tool_use_id: null,
          restoredFromDisk: true,
          message: { id: 'msg_multi', role: 'assistant', content: blocks },
        },
      }) + '\n')

      // A reload rehydrates through the fold, which tombstones the redundant
      // whole-message row (content-equal to the per-block rows) while the seq
      // space stays stable.
      const store2 = new SessionStore({ stateDir: dir })
      await store2.load()
      const sm2 = new SessionManager({ store: store2 })
      try {
        const reloaded = await sm2.getTranscriptWindow(info.id)
        expect(reloaded.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([derived(0), derived(1), derived(2)])
        expect(reloaded.totalCount).toBe(3)
        expect(reloaded.headSeq).toBe(4)
        // The duplicate's original uuid resolves to the covering frame, not to
        // the tombstoned seq, so search-jump previews keep working.
        expect(await sm2.transcriptSeqOfUuid(info.id, originalUuid)).toBe(0)
      } finally {
        await sm2.shutdown()
      }
    })

    it('incident: a record live-appended at the tail but belonging mid-history rebuilds to provider order on restart', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      // Live arrival order A, N, R (R arrived late) → sidecar seqs [A, N, R].
      // message.id matches the provider log so semantic equivalence holds.
      const live = (uuid: string, id: string, text: string) =>
        mockHandles[0].emit({ type: 'assistant', uuid, parent_tool_use_id: null, message: { id, role: 'assistant', content: [{ type: 'text', text }] } })
      live('A', 'mA', 'first')
      live('N', 'mN', 'newer')
      live('R', 'mR', 'disk-only recap that belongs between A and N')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      expect(await waitFor(async () => (await transcriptRowCount(info.id)) === 3)).toBe(true)

      // Provider log order is A, R, N — R belongs in the MIDDLE, not the tail.
      const jsonl = [
        { type: 'assistant', uuid: 'A', message: { id: 'mA', role: 'assistant', content: [{ type: 'text', text: 'first' }] } },
        { type: 'assistant', uuid: 'R', message: { id: 'mR', role: 'assistant', content: [{ type: 'text', text: 'disk-only recap that belongs between A and N' }] } },
        { type: 'assistant', uuid: 'N', message: { id: 'mN', role: 'assistant', content: [{ type: 'text', text: 'newer' }] } },
      ]
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, jsonl.map((line) => JSON.stringify(line)).join('\n') + '\n')

        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const reloaded = await sm2.getTranscriptWindow(info.id)
          // Provider order, NOT the tail-displaced live order [A, N, R].
          expect(reloaded.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual(['A', 'R', 'N'])
          expect(reloaded.generation).toBeGreaterThan(0)
          // Idempotent: a second reconcile is an empty append (no further bump).
          const gen = reloaded.generation
          const again = await sm2.getTranscriptWindow(info.id)
          expect(again.generation).toBe(gen)
          expect(again.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual(['A', 'R', 'N'])
        } finally {
          await sm2.shutdown()
        }
      } finally {
        process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('retryTranscriptReconcile re-reconciles from the committed prefix idempotently (spec §10)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('a1', 'hi')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 2)).toBe(true)
      await sm.getTranscriptWindow(info.id)
      expect(await waitFor(async () => (await transcriptRowCount(info.id)) >= 2)).toBe(true)

      const r1 = await sm.retryTranscriptReconcile(info.id)
      expect(r1.degraded).toBe(false)
      expect(r1.headSeq).toBe(2)
      const r2 = await sm.retryTranscriptReconcile(info.id)
      expect(r2).toEqual(r1)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual(['a1', 'r1'])
    })

    it('reconciles against a real JSONL: the whole-message line is deduped, per-block lines are kept', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const base = '00bf9e30-3506-44fd-b02c-'
      const derived = (i: number) => `${base}${i.toString(16).padStart(12, '0')}`
      const blocks = [
        { type: 'thinking', thinking: 't', signature: '' },
        { type: 'tool_use', id: 'tu-a1', name: 'Edit', input: { file_path: 'a.ts' } },
        { type: 'tool_use', id: 'tu-a2', name: 'Write', input: { file_path: 'b.md' } },
      ]
      for (let i = 0; i < blocks.length; i++) {
        mockHandles[0].emit({
          type: 'assistant',
          uuid: derived(i),
          parent_tool_use_id: null,
          message: { id: 'msg_whole', role: 'assistant', content: [blocks[i]] },
        })
      }
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)

      // The live frames above were split out of ONE whole-message JSONL line
      // (original uuid); the ordinary JSONL shape is one line per block, each
      // with its own uuid. Reconcile must skip only the first and keep all of
      // the second, or a cold rebuild drops every block after the first.
      const jsonl = [
        { type: 'assistant', uuid: `${base}638463dbf3fa`, message: { id: 'msg_whole', role: 'assistant', content: blocks } },
        ...blocks.map((block, i) => ({
          type: 'assistant',
          uuid: `disk-block-${i}`,
          message: { id: 'msg_per_block', role: 'assistant', content: [block] },
        })),
      ]
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, jsonl.map((line) => JSON.stringify(line)).join('\n') + '\n')

        // transcriptHead advances synchronously with the in-memory record, but
        // sidecar persistence is fire-and-forget. Wait for all three live rows
        // before a second manager reads them, or reconcile sees partial live
        // coverage and correctly keeps the whole-message line as a fallback.
        expect(await waitFor(async () => (await transcriptRowCount(info.id)) === 3)).toBe(true)

        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const reloaded = await sm2.getTranscriptWindow(info.id)
          expect(reloaded.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([
            derived(0),
            derived(1),
            derived(2),
            'disk-block-0',
            'disk-block-1',
            'disk-block-2',
          ])
          expect(reloaded.totalCount).toBe(6)
          expect(reloaded.headSeq).toBe(6)
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('fork pre-seeds the seq space: a post-fork live message seq exceeds every pre-fork row (chronology holds)', async () => {
      // Give the SOURCE a completed turn so fork() allows the branch.
      const sourceCwd = '/tmp/fork-seq-src'
      const source = await sm.create({ cwd: sourceCwd })
      await sm.send(source.id, 'before fork')
      emitAssistant('live-pre-1', 'prefork reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'live-pre-r', session_id: source.id })
      expect(await waitFor(() => sm.get(source.id).lastTurnAt !== undefined)).toBe(true)

      // Write the source's transcript JSONL where findTranscriptFile looks
      // for it — the fork's pre-seed composes its pre-fork rows from the
      // SOURCE's on-disk transcript (the fork's own file only materializes
      // when its CLI copies it at subprocess start).
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      let forked: Awaited<ReturnType<typeof sm.fork>>
      try {
        const jsonlPath = join(dir, 'projects', encodeCwd(sourceCwd), `${source.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(
          jsonlPath,
          [
            JSON.stringify({ type: 'user', uuid: 'disk-u1', sessionId: source.id, parent_tool_use_id: null, message: { role: 'user', content: 'before fork' } }),
            JSON.stringify({ type: 'assistant', uuid: 'disk-a1', sessionId: source.id, message: { role: 'assistant', content: [{ type: 'text', text: 'prefork reply' }] } }),
            '',
          ].join('\n'),
        )
        forked = await sm.fork(source.id)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }

      // The fork is LIVE with its own pump — ingest a message into it.
      const forkHandle = mockHandles[mockHandles.length - 1]
      forkHandle.emit({
        type: 'assistant',
        uuid: 'post-fork-1',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'live after fork' }] },
      })
      forkHandle.emit({ type: 'result', subtype: 'success', uuid: 'post-fork-r', session_id: forked.id })
      expect(await waitFor(() => sm.get(forked.id).lastTurnAt !== undefined)).toBe(true)

      const win = await sm.getTranscriptWindow(forked.id)
      const byUuid = new Map(win.messages.map((m) => [(m.msg as { uuid?: string }).uuid, m.seq]))
      // The pre-fork rows were assigned first, dense from 0.
      expect(byUuid.get('disk-u1')).toBe(0)
      expect(byUuid.get('disk-a1')).toBe(1)
      // The post-fork live message and its result came AFTER every
      // pre-fork seq — the regression would put them at 0..k ahead of the
      // back-filled pre-fork rows.
      expect(byUuid.get('post-fork-1')).toBe(2)
      expect(byUuid.get('post-fork-r')).toBe(3)
      expect(win.totalCount).toBe(4)
    })

    it('post-compact send is delivered, not stranded; the summary carries its marker (stuck-session capstone)', async () => {
      // The 2026-11-19 stuck session: manual /compact, then "继续" steered
      // into a phantom turn and never delivered, rendered as recap context.
      // Probe-verified CLI sequence (SDK 0.3.311 / CLI 2.1.311): boundary →
      // unmarked synthetic summary → empty local-command result → isReplay
      // stdout AFTER the result (the frame that used to re-arm turnActive).
      const info = await sm.create({ cwd: TEST_CWD })
      const h = mockHandles[0]
      await sm.send(info.id, '/compact')
      h.emit({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-1' })
      h.emit({
        type: 'user', uuid: 'sum-1', parent_tool_use_id: null, isSynthetic: true,
        message: { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation.' }] },
      })
      h.emit({ type: 'result', subtype: 'success', uuid: 'r-compact', num_turns: 0, result: '', local_command: 'compact' })
      h.emit({
        type: 'user', uuid: 'out-1', parent_tool_use_id: null, isReplay: true,
        message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' },
      })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      const s = (sm as unknown as { sessions: Map<string, { turnActive?: boolean; pendingTurns: number; workingSince?: number; steeredInFlight: Map<string, unknown>; history: Array<{ uuid?: string; consumedAt?: number; isCompactSummary?: boolean }> }> }).sessions.get(info.id)!
      expect(s.turnActive).toBe(false)
      expect(s.pendingTurns).toBe(0)

      const sent = await sm.send(info.id, '继续') as { uuid: string }
      // Delivered through the SDK input queue, not the supplement queue.
      expect(s.steeredInFlight.size).toBe(0)
      await waitFor(() => h.consumed.some((m) => (m as { uuid?: string }).uuid === sent.uuid))
      const ringEntry = s.history.find((m) => m.uuid === sent.uuid)
      expect(ringEntry?.consumedAt).toEqual(expect.any(Number))
      // The summary is in the ring, marked; the user message is NOT a summary.
      const sum = s.history.find((m) => m.uuid === 'sum-1')
      expect(sum?.isCompactSummary).toBe(true)
      expect(ringEntry?.isCompactSummary).toBeUndefined()
      // The stdout forwarded too (hidden at render, but present).
      expect(s.history.some((m) => m.uuid === 'out-1')).toBe(true)

      // The next result clears the turn through the normal path.
      h.emit({ type: 'result', subtype: 'success', uuid: 'r-2', num_turns: 1, result: 'ok' })
      await waitFor(() => s.pendingTurns === 0)
      expect(s.workingSince).toBeUndefined()
    })

    it('crash-corrupt generation batch is demoted; reconcile rebuilds the full window from the provider log', async () => {
      // The 2d6a7e71 incident shape: a committed generation batch whose count
      // mismatches its rows (a torn tail ate a row). Pre-fix the fold threw
      // corrupt-sidecar → holder degraded → getTranscriptWindow 423 → blank
      // panel. Now the batch is demoted and reconcile rebuilds from the JSONL.
      const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: TEST_CWD })
        await sm.shutdown()
        // Authoritative provider log: the full ordered transcript.
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, [
          JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'hi' } }),
          JSON.stringify({ type: 'assistant', uuid: 'a0', message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: 'r0' }] } }),
          JSON.stringify({ type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } }),
        ].join('\n') + '\n')
        // Crash damage appended to the sidecar (fd closed after shutdown): a
        // generation commit declaring 5 rows but carrying 1, bad checksum.
        const sidecarPath = join(dir, 'transcripts', `${info.id}.ndjson`)
        mkdirSync(dirname(sidecarPath), { recursive: true })
        const corruptBatch = [
          { v: 2, batchId: `rebuild-${info.id}-1`, seq: 0, uuid: 'u0', type: 'user', msg: { type: 'user', uuid: 'u0', message: { role: 'user', content: 'hi' } } },
          { v: 2, commit: true, batchId: `rebuild-${info.id}-1`, batchType: 'generation', generation: 1, reason: 'ordered-rebuild', contentPolicy: 'preserve', count: 5, checksum: 'deadbeef' },
        ]
        appendFileSync(sidecarPath, corruptBatch.map((r) => JSON.stringify(r)).join('\n') + '\n')
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(info.id)
          const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
          expect(uuids).toEqual(['u0', 'a0', 'a1']) // rebuilt from the provider log
          const holder = (sm2 as unknown as { transcriptStores: Map<string, { degraded: boolean }> }).transcriptStores.get(info.id)!
          expect(holder.degraded).toBe(false)
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    })

    it('incident shape: torn uncommitted tail fuses with the next generation seq-0 row; demote + rebuild recovers', async () => {
      // The exact 2d6a7e71 mechanism: a crash leaves an uncommitted batch's
      // last row WITHOUT a newline; the next committed generation's seq-0 row
      // concatenates onto it (both unparseable), so that generation parses one
      // row short of its declared count. Pre-fix: validateCommit threw →
      // degraded → blank panel. Now: demote → v1 fallback → rebuild from JSONL.
      const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: TEST_CWD })
        await sm.shutdown()
        const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(jsonlPath, [
          JSON.stringify({ type: 'user', uuid: 'base', message: { role: 'user', content: 'old' } }),
          JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'hi' } }),
          JSON.stringify({ type: 'assistant', uuid: 'a0', message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: 'r0' }] } }),
          JSON.stringify({ type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } }),
        ].join('\n') + '\n')
        const bid = `rebuild-${info.id}-1`
        const g1Rows = [
          { v: 2, batchId: bid, seq: 0, uuid: 'u0', type: 'user', msg: { type: 'user', uuid: 'u0', message: { role: 'user', content: 'hi' } } },
          { v: 2, batchId: bid, seq: 1, uuid: 'a0', type: 'assistant', msg: { type: 'assistant', uuid: 'a0', message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: 'r0' }] } } },
        ]
        const g1Commit = makeCommitV2({ batchId: bid, batchType: 'generation', generation: 1, reason: 'ordered-rebuild', contentPolicy: 'preserve', rows: g1Rows })
        const baseRow = { seq: 0, uuid: 'base', type: 'user', msg: { type: 'user', uuid: 'base', message: { role: 'user', content: 'old' } } }
        const deadRow0 = { v: 2, batchId: 'dead', seq: 0, uuid: 'd0', type: 'user', msg: { type: 'user', uuid: 'd0', message: { role: 'user', content: 'x' } } }
        const deadTorn = { v: 2, batchId: 'dead', seq: 1, uuid: 'd1', type: 'user', msg: { type: 'user', uuid: 'd1', message: { role: 'user', content: 'torn' } } }
        const sidecarPath = join(dir, 'transcripts', `${info.id}.ndjson`)
        mkdirSync(dirname(sidecarPath), { recursive: true })
        const raw =
          JSON.stringify(baseRow) + '\n' +
          JSON.stringify(deadRow0) + '\n' +
          JSON.stringify(deadTorn) +           // NO trailing newline — the crash tear
          JSON.stringify(g1Rows[0]) + '\n' +   // fuses onto deadTorn → both unparseable
          JSON.stringify(g1Rows[1]) + '\n' +
          JSON.stringify(g1Commit) + '\n'
        writeFileSync(sidecarPath, raw)
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(info.id)
          const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
          expect(uuids).toEqual(['base', 'u0', 'a0', 'a1'])
          const holder = (sm2 as unknown as { transcriptStores: Map<string, { degraded: boolean }> }).transcriptStores.get(info.id)!
          expect(holder.degraded).toBe(false)
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    })

    it('fork restart reconcile never re-appends an inherited prompt (v→u bridge)', async () => {
      const sourceCwd = '/tmp/fork-bridge-src'
      const source = await sm.create({ cwd: sourceCwd })
      await sm.send(source.id, 'hello world')
      // Current CLI contract (SDK 0.3.311): the on-disk/echo uuid IS the
      // server-minted uuid — the historical re-mint is gone. Read the minted
      // uuid from the transcript window, then emit the echo under it; the
      // pump's origin classifier drops it as a host echo (no seq) and
      // onPromptEcho pairs it by exact uuid into the sidecar.
      const srcWin = await sm.getTranscriptWindow(source.id)
      const serverU = (srcWin.messages.find((m) => (m.msg as { type?: string }).type === 'user')!.msg as { uuid: string }).uuid
      mockHandles[0].emit({
        type: 'user',
        uuid: serverU,
        parent_tool_use_id: null,
        message: { role: 'user', content: 'hello world' },
      })
      const promptUuidFile = join(dir, 'prompt-uuids', `${source.id}.json`)
      expect(await waitFor(() => existsSync(promptUuidFile))).toBe(true)
      const sourceMappings = JSON.parse(readFileSync(promptUuidFile, 'utf8')) as Array<{ u: string; v?: string }>
      expect(sourceMappings.some((e) => e.u === serverU && e.v === serverU)).toBe(true)
      // fork() gates on a completed turn — settle one.
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'pre-r', session_id: source.id })
      expect(await waitFor(() => sm.get(source.id).lastTurnAt !== undefined)).toBe(true)

      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      let forked: Awaited<ReturnType<typeof sm.fork>>
      try {
        // The source's transcript on disk carries the SDK uuid `v`.
        const srcJsonl = join(dir, 'projects', encodeCwd(sourceCwd), `${source.id}.jsonl`)
        mkdirSync(dirname(srcJsonl), { recursive: true })
        const rows = [
          JSON.stringify({ type: 'user', uuid: serverU, sessionId: source.id, parent_tool_use_id: null, message: { role: 'user', content: 'hello world' } }),
          JSON.stringify({ type: 'assistant', uuid: 'sdk-a1', sessionId: source.id, message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }),
          '',
        ].join('\n')
        writeFileSync(srcJsonl, rows)
        forked = await sm.fork(source.id)
        // Simulate the forkSession copy: the fork's own JSONL is the source
        // conversation under the SAME SDK uuids. (The real CLI performs this
        // copy at subprocess start; the mock doesn't, so write it by hand.)
        const forkJsonl = join(dir, 'projects', encodeCwd(sourceCwd), `${forked.id}.jsonl`)
        writeFileSync(forkJsonl, rows)

        // LIVE USE between fork and restart (the round-3 regression): the
        // fork's first post-fork prompt + echo + result. onPromptEcho saves
        // the WHOLE in-memory promptUuids list with writeAtomic REPLACE —
        // the live session must carry the bridged inherited mappings or the
        // save wipes them off disk right here.
        await sm.send(forked.id, 'after fork')
        const forkWin = await sm.getTranscriptWindow(forked.id)
        const forkNewU = (forkWin.messages.filter((m) => (m.msg as { type?: string }).type === 'user').at(-1)!.msg as { uuid: string }).uuid
        const forkHandle = mockHandles[mockHandles.length - 1]
        forkHandle.emit({
          type: 'user',
          uuid: forkNewU,
          parent_tool_use_id: null,
          message: { role: 'user', content: 'after fork' },
        })
        forkHandle.emit({ type: 'result', subtype: 'success', uuid: 'post-fork-r', session_id: forked.id })
        expect(await waitFor(() => sm.get(forked.id).lastTurnAt !== undefined)).toBe(true)

        const forkMappingFile = join(dir, 'prompt-uuids', `${forked.id}.json`)
        const readForkMappings = (): Array<{ u: string; v?: string }> =>
          existsSync(forkMappingFile) ? (JSON.parse(readFileSync(forkMappingFile, 'utf8')) as Array<{ u: string; v?: string }>) : []
        // The echo's REPLACE save kept the inherited mapping AND added the
        // new prompt's pairing.
        expect(await waitFor(() => readForkMappings().some((e) => e.v === forkNewU))).toBe(true)
        const forkMappings = readForkMappings()
        expect(forkMappings.some((e) => e.v === serverU && e.u === serverU)).toBe(true)

        // The live fork's seq space: pre-seeded rows + the live prompt + its
        // result (the echo frame is dropped by the pump — no seq). Gate on the
        // full count: the lastTurnAt wait above only proves the result was
        // consumed, not that every frame's seq has landed — reading totalCount
        // bare raced on slow CI runners (a missing row, not a duplicate).
        expect(await waitFor(async () => (await sm.getTranscriptWindow(forked.id)).totalCount === 4)).toBe(true)
        const liveWin = await sm.getTranscriptWindow(forked.id)
        expect(liveWin.messages.map((m) => [(m.msg as { uuid?: string }).uuid, m.seq])).toEqual([
          [serverU, 0],
          ['sdk-a1', 1],
          [forkNewU, 2],
          ['post-fork-r', 3],
        ])

        // The SDK appends the new prompt to the fork's JSONL — extend the
        // copy before the restart reconcile.
        writeFileSync(
          forkJsonl,
          [
            ...rows.split('\n').filter((l) => l.trim() !== ''),
            JSON.stringify({ type: 'user', uuid: forkNewU, sessionId: forked.id, parent_tool_use_id: null, message: { role: 'user', content: 'after fork' } }),
            '',
          ].join('\n'),
        )

        // Simulate the process restart: shutdown drains ALL durable work
        // (writer.quiesce covers both serial chains; sidecar.close flushes
        // the fire-and-forget message appends) and releases the fd. The
        // result row lives only in the sidecar — the provider JSONL has
        // no result frames to back-fill it — so the restart read must not
        // race the live manager's queued appends.
        await sm.shutdown()

        // Fork restart: a fresh manager over the same state dir reconciles
        // the fork's seq store from its sidecar + its own JSONL, rewriting
        // the copied `v` rows through the FORK's (bridged) prompt-uuid store.
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(forked.id)
          // The regression: without the bridge (or with the live echo wiping
          // it) the copied prompt row misses dedup and the inherited prompt
          // is appended AGAIN at a fresh tail seq (totalCount 5, two user
          // rows for the same turn).
          expect(win.totalCount).toBe(4)
          expect(win.messages.map((m) => m.seq)).toEqual([0, 1, 2, 3])
          const users = win.messages.filter((m) => (m.msg as { type?: string }).type === 'user')
          expect(users.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([serverU, forkNewU])
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('discard-style fork (explicit historySeed) bridges only the seed’s prompt mappings', async () => {
      const sourceCwd = '/tmp/fork-bridge-seed'
      const source = await sm.create({ cwd: sourceCwd })
      // Two mapped prompts; the seed (discard's kept prefix) contains only
      // the FIRST — the bridge must not copy the second's mapping.
      // Current CLI contract: echo uuid == server-minted uuid. Echo each
      // prompt before the next send: retention prunes consumed-unpaired
      // entries (no echo will pair them on the pinned SDK), so a late echo
      // after a subsequent send would find no ledger entry.
      await sm.send(source.id, 'first')
      const win1 = await sm.getTranscriptWindow(source.id)
      const serverU1 = (win1.messages.find((m) => (m.msg as { type?: string }).type === 'user')!.msg as { uuid: string }).uuid
      mockHandles[0].emit({
        type: 'user', uuid: serverU1, parent_tool_use_id: null,
        message: { role: 'user', content: 'first' },
      })
      await tick()
      // T7b: settle the first turn so 'second' is an IDLE send (published
      // immediately). A mid-turn 'second' would be queued-not-published (no seq
      // until the turn terminal), but this test needs both prompts in the window.
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r-first', session_id: source.id })
      expect(await waitFor(() => sm.get(source.id).lastTurnAt !== undefined)).toBe(true)
      await sm.send(source.id, 'second')
      const win2 = await sm.getTranscriptWindow(source.id)
      const serverU2 = (win2.messages.filter((m) => (m.msg as { type?: string }).type === 'user').at(-1)!.msg as { uuid: string }).uuid
      mockHandles[0].emit({
        type: 'user', uuid: serverU2, parent_tool_use_id: null,
        message: { role: 'user', content: 'second' },
      })
      const promptUuidFile = join(dir, 'prompt-uuids', `${source.id}.json`)
      // Wait for BOTH echoes to be persisted (the file appears after the
      // first save; existence alone races the second).
      const readMappings = (): Array<{ u: string; v?: string }> =>
        existsSync(promptUuidFile) ? (JSON.parse(readFileSync(promptUuidFile, 'utf8')) as Array<{ u: string; v?: string }>) : []
      expect(await waitFor(() => readMappings().filter((e) => e.v != null).length >= 2)).toBe(true)
      // fork() gates on a completed turn — settle one.
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'pre-r', session_id: source.id })
      expect(await waitFor(() => sm.get(source.id).lastTurnAt !== undefined)).toBe(true)

      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      let forked: Awaited<ReturnType<typeof sm.fork>>
      try {
        // historySeed is what discard() passes: the kept prefix with
        // rewriteSeedPromptUuids ALREADY applied (server `u` uuids).
        const seed = [
          { type: 'user', uuid: serverU1, parent_tool_use_id: null, session_id: source.id, message: { role: 'user', content: 'first' } },
          { type: 'assistant', uuid: 'sdk-a1', session_id: source.id, message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
        ] as SDKMessage[]
        forked = await sm.fork(source.id, { historySeed: seed })

        // Bridge selection: only the seed's mapping is copied.
        const forkMappingFile = join(dir, 'prompt-uuids', `${forked.id}.json`)
        expect(existsSync(forkMappingFile)).toBe(true)
        const forkMappings = JSON.parse(readFileSync(forkMappingFile, 'utf8')) as Array<{ u: string; v?: string }>
        expect(forkMappings).toEqual([{ u: serverU1, v: serverU1, c: expect.any(Number) }])

        // The truncated fork JSONL copy (kept turn only, SDK `v` uuids);
        // restart reconcile must rewrite and dedup, not re-append.
        const forkJsonl = join(dir, 'projects', encodeCwd(sourceCwd), `${forked.id}.jsonl`)
        mkdirSync(dirname(forkJsonl), { recursive: true })
        writeFileSync(
          forkJsonl,
          [
            JSON.stringify({ type: 'user', uuid: serverU1, sessionId: forked.id, parent_tool_use_id: null, message: { role: 'user', content: 'first' } }),
            JSON.stringify({ type: 'assistant', uuid: 'sdk-a1', sessionId: forked.id, message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }),
            '',
          ].join('\n'),
        )
        const store2 = new SessionStore({ stateDir: dir })
        await store2.load()
        const sm2 = new SessionManager({ store: store2 })
        try {
          const win = await sm2.getTranscriptWindow(forked.id)
          expect(win.totalCount).toBe(2)
          const users = win.messages.filter((m) => (m.msg as { type?: string }).type === 'user')
          expect(users).toHaveLength(1)
          expect((users[0].msg as { uuid?: string }).uuid).toBe(serverU1)
        } finally {
          await sm2.shutdown()
        }
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })
  })
  describe('ordered-rebase capability gate (spec §8.3)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const emitAssistant = (uuid: string, id: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const jsonlAssistant = (uuid: string, id: string, text: string) => ({
      type: 'assistant',
      uuid,
      message: { id, role: 'assistant', content: [{ type: 'text', text }] },
    })
    const uuidsOf = (win: { messages: Array<{ msg: unknown }> }) =>
      win.messages.map((m) => (m.msg as { uuid?: string }).uuid)

    /** Live arrival order A,N,R vs provider file order A,R,N — a genuine
     *  chronology inversion that forces ordered-rebuild on reconcile. */
    const seedInverted = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'mA', 'first')
      emitAssistant('N', 'mN', 'newer')
      emitAssistant('R', 'mR', 'belongs in the middle')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, info.id).load()).length === 3,
      )).toBe(true)
      const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
      mkdirSync(dirname(jsonlPath), { recursive: true })
      writeFileSync(jsonlPath, [
        jsonlAssistant('A', 'mA', 'first'),
        jsonlAssistant('R', 'mR', 'belongs in the middle'),
        jsonlAssistant('N', 'mN', 'newer'),
      ].map((m) => JSON.stringify(m)).join('\n') + '\n')
      return info
    }

    it('refuses rebuild while an incapable browser subscriber is attached; retry after unsubscribe rebuilds', async () => {
      const info = await seedInverted()
      const sub = sm.subscribe(info.id, { orderedRebase: false })
      try {
        await expect(sm.retryTranscriptReconcile(info.id)).rejects.toMatchObject({
          status: 409,
          message: expect.stringContaining('client-upgrade-required'),
        })
        // Refusal happens BEFORE any public mutation: the old projection is
        // intact and no new generation was published.
        const win = await sm.getTranscriptWindow(info.id)
        expect(uuidsOf(win)).toEqual(['A', 'N', 'R'])
        expect(win.generation).toBe(0)
      } finally {
        sub.unsubscribe()
      }
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      const win = await sm.getTranscriptWindow(info.id)
      expect(uuidsOf(win)).toEqual(['A', 'R', 'N'])
      expect(win.generation).toBeGreaterThan(0)
    })

    it('rebuilds while every attached browser subscriber declares orderedRebase', async () => {
      const info = await seedInverted()
      const sub = sm.subscribe(info.id, { orderedRebase: true })
      try {
        const r = await sm.retryTranscriptReconcile(info.id)
        expect(r.degraded).toBe(false)
        expect(uuidsOf(await sm.getTranscriptWindow(info.id))).toEqual(['A', 'R', 'N'])
      } finally {
        sub.unsubscribe()
      }
    })

    it('internal (non-browser) subscriptions do not block rebuild', async () => {
      const info = await seedInverted()
      // No opts = an internal consumer (e.g. subscribeLiveSubagentFrames),
      // not a browser tab — it must not count as an incapable subscriber.
      const sub = sm.subscribe(info.id)
      try {
        const r = await sm.retryTranscriptReconcile(info.id)
        expect(r.degraded).toBe(false)
        expect(uuidsOf(await sm.getTranscriptWindow(info.id))).toEqual(['A', 'R', 'N'])
      } finally {
        sub.unsubscribe()
      }
    })

    it('a rebuilt session requires orderedRebase on subscribe, and the requirement survives restart', async () => {
      const info = await seedInverted()
      expect(sm.transcriptRequiresOrderedRebase(info.id)).toBe(false)
      await sm.retryTranscriptReconcile(info.id)
      expect(sm.transcriptRequiresOrderedRebase(info.id)).toBe(true)
      // Restart: a fresh manager derives the requirement from the sidecar's
      // committed generation history, not from in-memory state.
      const store2 = new SessionStore({ stateDir: dir })
      await store2.load()
      const sm2 = new SessionManager({ store: store2 })
      try {
        await sm2.getTranscriptWindow(info.id)
        expect(sm2.transcriptRequiresOrderedRebase(info.id)).toBe(true)
      } finally {
        await sm2.shutdown()
      }
    })

    it('the in-place first reconcile is gated too: an incapable subscriber blocks the rebuild, old projection served', async () => {
      const info = await seedInverted()
      const sub = sm.subscribe(info.id, { orderedRebase: false })
      try {
        // First reconcile on a LIVE session (create does not reconcile): the
        // gate must refuse the rebuild while the incapable tab is attached.
        const win = await sm.getTranscriptWindow(info.id)
        expect(uuidsOf(win)).toEqual(['A', 'N', 'R'])
        expect(win.generation).toBe(0)
        expect(sm.transcriptRequiresOrderedRebase(info.id)).toBe(false)
      } finally {
        sub.unsubscribe()
      }
      // With the blocker gone, the retry rebuilds to provider order.
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      expect(uuidsOf(await sm.getTranscriptWindow(info.id))).toEqual(['A', 'R', 'N'])
    })
  })
  describe('ordered-rebase live publication (spec §8.3)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const emitAssistant = (uuid: string, id: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const jsonlAssistant = (uuid: string, id: string, text: string) => ({
      type: 'assistant',
      uuid,
      message: { id, role: 'assistant', content: [{ type: 'text', text }] },
    })
    /** Live order A,N,R vs provider order A,R,N, with a capable subscriber
     *  attached BEFORE the live frames so the test holds the actual message
     *  objects the seq space recorded. */
    const seedInvertedWithSubscriber = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const sub = sm.subscribe(info.id, { orderedRebase: true })
      const frames: Array<Record<string, unknown>> = []
      void (async () => {
        for await (const f of sub.iterable) frames.push(f as Record<string, unknown>)
      })()
      emitAssistant('A', 'mA', 'first')
      emitAssistant('N', 'mN', 'newer')
      emitAssistant('R', 'mR', 'belongs in the middle')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, info.id).load()).length === 3,
      )).toBe(true)
      const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
      mkdirSync(dirname(jsonlPath), { recursive: true })
      writeFileSync(jsonlPath, [
        jsonlAssistant('A', 'mA', 'first'),
        jsonlAssistant('R', 'mR', 'belongs in the middle'),
        jsonlAssistant('N', 'mN', 'newer'),
      ].map((m) => JSON.stringify(m)).join('\n') + '\n')
      return { info, sub, frames }
    }

    it('C1: the rebuild envelope is delivered to pluginSubscribers (capable typed, incapable reset-required)', async () => {
      const { info } = await seedInvertedWithSubscriber()
      const live = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(info.id)
      const getSession = ((id: string) => (id === info.id ? live : undefined)) as never
      const capNotify = vi.fn()
      const incNotify = vi.fn()
      const rCap = new SessionSubscriptionRegistry({ getSession })
      const rInc = new SessionSubscriptionRegistry({ getSession })
      rCap.subscribe(info.id, { notify: capNotify, closed: false } as never, { orderedRebase: true })
      rInc.subscribe(info.id, { notify: incNotify, closed: false } as never)
      // First in-place reconcile rebuilds (inversion) and fans the envelope out
      // to BOTH browser subscribers and pluginSubscribers.
      await sm.getTranscriptWindow(info.id)
      expect(capNotify).toHaveBeenCalledWith('sessions.event', expect.objectContaining({ kind: 'transcript-rebased', reason: 'ordered-rebuild' }))
      expect(incNotify).toHaveBeenCalledWith('sessions.event', expect.objectContaining({ kind: 'reset-required', sessionId: info.id }))
    })

    it('publishes transcript-rebased on the primary queue, ordered before new-generation frames', async () => {
      const { info, sub, frames } = await seedInvertedWithSubscriber()
      // First reconcile on a LIVE session (create does not reconcile; the
      // first window read does) — the in-place rebuild path, with the
      // subscriber queue intact. The retry route quiesces via teardown and
      // clients re-anchor through attached instead.
      await sm.getTranscriptWindow(info.id)
      const env = frames.find((f) => f.kind === 'transcript-rebased')
      expect(env).toMatchObject({
        kind: 'transcript-rebased',
        sessionId: info.id,
        reason: 'ordered-rebuild',
        generation: 1,
        headSeq: 3,
        rebaseEpoch: 1,
        clearEpoch: 0,
      })
      // A post-rebuild live frame must arrive AFTER the envelope on the same
      // per-subscriber FIFO (the client resets before it sees new-gen seqs).
      emitAssistant('T', 'mT', 'post-rebuild')
      expect(await waitFor(() => frames.some((f) => f.uuid === 'T'))).toBe(true)
      const envIdx = frames.findIndex((f) => f.kind === 'transcript-rebased')
      const tIdx = frames.findIndex((f) => f.uuid === 'T')
      expect(envIdx).toBeLessThan(tIdx)
      sub.unsubscribe()
    })

    it('live frames keep their assignment-time generation across a rebuild', async () => {
      const { info, sub, frames } = await seedInvertedWithSubscriber()
      expect(await waitFor(() => frames.filter((f) => f.type === 'assistant').length === 3)).toBe(true)
      const aFrame = frames.find((f) => f.uuid === 'A') as object
      expect(sm.transcriptFrameMetaOf(info.id, aFrame)).toEqual({ seq: 0, generation: 0 })
      await sm.retryTranscriptReconcile(info.id)
      // The OLD message object still reports the generation its seq was
      // assigned in — serialization after the rebuild must not re-stamp it
      // with the new generation (old seqs would collide with the new space).
      expect(sm.transcriptFrameMetaOf(info.id, aFrame)).toEqual({ seq: 0, generation: 0 })
      // The retry quiesced via teardown, which ended the old subscriber
      // queue; re-attach to observe post-rebuild live frames.
      sub.unsubscribe()
      const sub2 = sm.subscribe(info.id, { orderedRebase: true })
      const frames2: Array<Record<string, unknown>> = []
      void (async () => {
        for await (const f of sub2.iterable) frames2.push(f as Record<string, unknown>)
      })()
      // The retry respawned the provider — emit on the NEW handle.
      mockHandles.at(-1)!.emit({
        type: 'assistant',
        uuid: 'T',
        parent_tool_use_id: null,
        message: { id: 'mT', role: 'assistant', content: [{ type: 'text', text: 'post-rebuild' }] },
      })
      expect(await waitFor(() => frames2.some((f) => f.uuid === 'T'))).toBe(true)
      const tFrame = frames2.find((f) => f.uuid === 'T') as object
      expect(sm.transcriptFrameMetaOf(info.id, tFrame)).toEqual({ seq: 3, generation: 1 })
      sub2.unsubscribe()
    })

    it('messages-withdrawn carries the current generation', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'in-flight seed')
      await sm.send(info.id, 'queued')
      const frames: Array<{ kind?: string; generation?: number }> = []
      const sub = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of sub!.iterable) frames.push(v as { kind?: string; generation?: number })
      })()
      await sm.interrupt(info.id, { cancelQueued: true })
      expect(await waitFor(() => frames.some((f) => f.kind === 'messages-withdrawn'))).toBe(true)
      const w = frames.find((f) => f.kind === 'messages-withdrawn')
      expect(w!.generation).toBe(sm.transcriptHead(info.id)!.generation)
      sub!.unsubscribe()
    })
  })
  describe('quiesced live rebuild via retry (spec §8.1/§10)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const emitAssistant = (uuid: string, id: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const jsonlAssistant = (uuid: string, id: string, text: string) => ({
      type: 'assistant',
      uuid,
      message: { id, role: 'assistant', content: [{ type: 'text', text }] },
    })
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const jsonlPath = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(jsonlPath), { recursive: true })
      writeFileSync(jsonlPath, lines.join('\n') + '\n')
    }
    const orderedJsonl = [
      jsonlAssistant('A', 'mA', 'first'),
      jsonlAssistant('R', 'mR', 'belongs in the middle'),
      jsonlAssistant('N', 'mN', 'newer'),
    ].map((m) => JSON.stringify(m))
    const uuidsOf = (win: { messages: Array<{ msg: unknown }> }) =>
      win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
    /** Live arrival order U,A,N,R vs provider order A,R,N. */
    const seedInverted = async (withTurn: boolean) => {
      const info = await sm.create({ cwd: TEST_CWD })
      let promptUuid: string | undefined
      if (withTurn) promptUuid = ((await sm.send(info.id, 'seed turn')) as { uuid: string }).uuid
      emitAssistant('A', 'mA', 'first')
      emitAssistant('N', 'mN', 'newer')
      emitAssistant('R', 'mR', 'belongs in the middle')
      const rows = withTurn ? 4 : 3
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === rows)).toBe(true)
      // Count projection (seq-bearing) rows — the writer's input-batch dispatch
      // states (T7b) carry no seq and are not projection content.
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, info.id).load()).filter((r) => typeof (r as { seq?: number }).seq === 'number').length === rows,
      )).toBe(true)
      return { info, promptUuid }
    }

    it('retry quiesces a live session, rebuilds to provider order, and auto-resumes', async () => {
      const { info, promptUuid } = await seedInverted(true)
      writeJsonl(info.id, orderedJsonl)
      const h = mockHandles.at(-1)!
      const handlesBefore = mockHandles.length
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      expect(r.generation).toBeGreaterThan(0)
      // Quiesce: the in-flight turn was aborted with cancelQueued semantics.
      expect(h.interrupt).toHaveBeenCalledWith({ cancelQueued: true })
      // Auto-resume: a fresh provider handle was spawned.
      expect(mockHandles.length).toBe(handlesBefore + 1)
      expect(sm.get(info.id).running).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      const uuids = uuidsOf(win)
      // The app-only prompt keeps its head anchor; the assistants follow
      // provider order, not the displaced live order.
      expect(uuids[0]).toBe(promptUuid)
      expect(uuids.slice(1)).toEqual(['A', 'R', 'N'])
    })

    it('retry withdraws queued inputs visibly before rebuilding', async () => {
      // The seed turn is consumed (idle direct hand-off); the SECOND send
      // queues behind it — that is the prompt the retry must withdraw.
      const { info } = await seedInverted(true)
      const queued = ((await sm.send(info.id, 'queued turn')) as { uuid: string }).uuid
      // T7b: the mid-turn send is queued-not-published — it allocates NO seq, so
      // headSeq stays at the seed turn's 4 (U,A,N,R). The retry's cancelQueued
      // interrupt drains the writer queue and withdraws it visibly.
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      writeJsonl(info.id, orderedJsonl)
      const frames: Array<{ kind?: string; uuids?: string[] }> = []
      const sub = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of sub!.iterable) frames.push(v as { kind?: string; uuids?: string[] })
      })()
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      // The queued prompt was withdrawn (visible signal), not silently lost.
      expect(frames.some((f) => f.kind === 'messages-withdrawn' && f.uuids?.includes(queued))).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect(uuidsOf(win)).not.toContain(queued)
      sub!.unsubscribe()
    })

    it('retry on a dormant session reconciles without spawning', async () => {
      const { info } = await seedInverted(false)
      writeJsonl(info.id, orderedJsonl)
      await sm.unload(info.id) // dormant, not terminated
      const handlesBefore = mockHandles.length
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      expect(r.generation).toBeGreaterThan(0)
      expect(mockHandles.length).toBe(handlesBefore)
      expect(sm.get(info.id).running).toBe(false)
      expect(uuidsOf(await sm.getTranscriptWindow(info.id))).toEqual(['A', 'R', 'N'])
    })

    it('a failed retry leaves the session transient-terminated; a later retry recovers and resumes', async () => {
      const { info } = await seedInverted(false)
      // Mid-file corrupt JSONL: the strict reconcile reader throws → degraded.
      writeJsonl(info.id, [orderedJsonl[0], 'NOT VALID JSON', orderedJsonl[2]])
      const r1 = await sm.retryTranscriptReconcile(info.id)
      expect(r1.degraded).toBe(true)
      const afterFail = sm.get(info.id)
      expect(afterFail.running).toBe(false)
      expect(afterFail.terminatedReason).toBe('transcript_rebuild_required')
      // The reason is transient: a later retry recovers without a restart.
      writeJsonl(info.id, orderedJsonl)
      const r2 = await sm.retryTranscriptReconcile(info.id)
      expect(r2.degraded).toBe(false)
      expect(sm.get(info.id).running).toBe(true)
      expect(uuidsOf(await sm.getTranscriptWindow(info.id))).toEqual(['A', 'R', 'N'])
    })

    it('T7b-6: crash after queued-not-published — resume materializes the prompt at the prior turn terminal, once', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const turn1Uuid = ((await sm.send(info.id, 'turn1')) as { uuid: string }).uuid // idle → seq 0
      emitAssistant('A', 'mA', 'reply')                                              // seq 1
      const turn2 = ((await sm.send(info.id, 'turn2')) as { uuid: string }).uuid     // queued-not-published
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, info.id).load()).some((r) => (r as { state?: string }).state === 'queued-not-published'),
      )).toBe(true)
      // The provider log holds the prior turn (turn1 + A); turn2 never reached it.
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: turn1Uuid, parent_tool_use_id: null, message: { role: 'user', content: 'turn1' } }),
        JSON.stringify({ type: 'assistant', uuid: 'A', message: { id: 'mA', role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }),
      ])
      await sm.unload(info.id) // simulate the process dying mid-turn
      await sm.resume(info.id) // restart: reconcile + recover pending inputs
      // turn2 materializes AFTER the prior turn terminal (append-only turn1,A,turn2).
      expect(await waitFor(async () =>
        uuidsOf(await sm.getTranscriptWindow(info.id)).includes(turn2),
      )).toBe(true)
      expect(uuidsOf(await sm.getTranscriptWindow(info.id))).toEqual([turn1Uuid, 'A', turn2])
      // Dispatched exactly once to the resumed handle.
      const resumed = mockHandles.at(-1)!
      expect(resumed.consumed.filter((m) => (m as { uuid?: string }).uuid === turn2)).toHaveLength(1)
    })

    it('T7b-6: enqueue-attempted with no provider evidence → dispatch-unknown, never auto re-dispatched (§7.2)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const turn1Uuid = ((await sm.send(info.id, 'turn1')) as { uuid: string }).uuid
      // A prompt whose enqueue-attempted state landed but whose materialized live
      // row never did (crash between the state commit and the provider append),
      // and the provider log has no trace of it. Recovery must NOT auto re-send.
      const ghost = 'ghost-unknown-uuid'
      const sc = new TranscriptSidecar(dir, info.id)
      const mkInput = (state: string) => {
        const batchId = `ghost-${state}`
        const row = { v: 2, batchId, operationId: ghost, dispatchOrdinal: 99, state, payload: { type: 'user', uuid: ghost, message: { role: 'user', content: 'ghost' } } }
        return sc.appendBatch([row], makeCommitV2({ batchId, batchType: 'input', generation: 0, reason: 'initial', contentPolicy: 'preserve', rows: [row] }))
      }
      await mkInput('enqueue-not-attempted')
      await mkInput('enqueue-attempted')
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: turn1Uuid, parent_tool_use_id: null, message: { role: 'user', content: 'turn1' } }),
      ])
      await sm.unload(info.id)
      await sm.resume(info.id)
      await sm.getTranscriptWindow(info.id) // settle reconcile
      // The ghost prompt is neither published nor dispatched — surfaced for manual recovery.
      expect(uuidsOf(await sm.getTranscriptWindow(info.id))).not.toContain(ghost)
      expect(mockHandles.at(-1)!.consumed.some((m) => (m as { uuid?: string }).uuid === ghost)).toBe(false)
    })
  })
  describe('degraded read-only fence (spec §10)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const emitAssistant = (uuid: string, id: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
    const asst = (uuid: string, id: string, text: string) =>
      JSON.stringify({ type: 'assistant', uuid, message: { id, role: 'assistant', content: [{ type: 'text', text }] } })
    /** Force the holder degraded: a mid-file corrupt JSONL makes the strict
     *  reconcile reader throw, which ensureTranscriptReconciled swallows into
     *  holder.degraded. */
    const makeDegraded = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'mA', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      // Corrupt line in the MIDDLE: a torn FINAL line is a tolerated torn-tail
      // (status ok), only a mid-file parse error throws → degraded.
      writeJsonl(info.id, [asst('A', 'mA', 'first'), 'NOT VALID JSON', asst('N', 'mN', 'second')])
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.degraded).toBe(true)
      return info
    }

    it('a degraded session refuses send and eviction with 423, and the page carries degraded', async () => {
      const info = await makeDegraded()
      await expect(sm.send(info.id, 'hi')).rejects.toMatchObject({ status: 423 })
      await expect(sm.evictTranscript(info.id, ['A'])).rejects.toMatchObject({ status: 423 })
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.degraded).toBe(true)
    })

    it('recordTranscriptFor drops durable frames while degraded (no seq growth)', async () => {
      const info = await makeDegraded()
      const headBefore = sm.transcriptHead(info.id)!.headSeq
      emitAssistant('B', 'mB', 'second')
      await new Promise((r) => setImmediate(r))
      expect(sm.transcriptHead(info.id)!.headSeq).toBe(headBefore)
    })

    it('fork from a degraded source is refused with 423', async () => {
      const info = await makeDegraded()
      await expect(sm.fork(info.id)).rejects.toMatchObject({ status: 423 })
    })

    it('info carries transcriptDegraded for a degraded live session', async () => {
      const info = await makeDegraded()
      expect(sm.get(info.id).transcriptDegraded).toBe(true)
    })

    it('a successful retry clears degraded and re-enables send', async () => {
      const info = await makeDegraded()
      writeJsonl(info.id, [asst('A', 'mA', 'first')])
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      expect(sm.get(info.id).transcriptDegraded).toBe(false)
      const sent = await sm.send(info.id, 'now works')
      expect(sent.uuid).toBeTruthy()
    })

    it('resume of a degraded session refuses to start the pump (423, stays not running)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'mA', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      await sm.unload(info.id) // dormant
      writeJsonl(info.id, [asst('A', 'mA', 'first'), 'NOT VALID JSON', asst('N', 'mN', 'second')])
      await expect(sm.resume(info.id)).rejects.toMatchObject({ status: 423 })
      expect(sm.get(info.id).running).toBe(false)
    })

    it('execInSession (!!) on a degraded session is refused with 423', async () => {
      const info = await makeDegraded()
      await expect(sm.execInSession(info.id, 'echo hi', { share: true })).rejects.toMatchObject({ status: 423 })
    })
  })
  describe('rebuildAdmissionPending admission control (spec §8.1)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const emitAssistant = (uuid: string, id: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const asst = (uuid: string, id: string, text: string) =>
      JSON.stringify({ type: 'assistant', uuid, message: { id, role: 'assistant', content: [{ type: 'text', text }] } })
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
    const pendingOp = (operationId: string, uuid: string): PendingOperation => ({
      operationId,
      entry: {
        occurrenceId: `occ-${uuid}`,
        msg: { type: 'assistant', uuid, parent_tool_use_id: null, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text: 'pending result' }] } },
        source: 'provider',
        aliases: [],
        evicted: false,
      },
    })
    const arm = (id: string, operationId = 'op-1', uuid = 'R') =>
      sm.beginTranscriptRebuild(id, pendingOp(operationId, uuid))
    const rebuildPendingRows = async (id: string) =>
      (await new TranscriptSidecar(dir, id).load()).filter((r) => r.kind === 'rebuild-pending')
    /** Wait for the live projection rows to be durable (fire-and-forget appends). */
    const waitLiveRows = async (id: string, count: number) => {
      expect(await waitFor(() => sm.transcriptHead(id)?.headSeq === count)).toBe(true)
      expect(await waitFor(async () =>
        (await new TranscriptSidecar(dir, id).load()).filter((r) => typeof r.seq === 'number').length === count,
      )).toBe(true)
    }

    it('send and sendContent are refused with 409 REBUILD_REQUIRED while admission is pending', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await expect(sm.send(info.id, 'hi')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      await expect(sm.sendContent(info.id, [{ type: 'text', text: 'hi' }])).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('fork, discard and Side Chat pre-seed are refused with 409 REBUILD_REQUIRED', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await expect(sm.fork(info.id)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      await expect(sm.discard(info.id, 'not-an-anchor')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      await expect(sm.createSideChat(info.id)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('a second beginTranscriptRebuild while one is pending is refused (single-flight)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id, 'op-1', 'R')
      await expect(arm(info.id, 'op-2', 'S')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      // Only the first op was persisted; the refused attempt left no trace.
      const rows = await rebuildPendingRows(info.id)
      expect(rows).toHaveLength(1)
      expect(rows[0].operationId).toBe('op-1')
      // The refused second attempt must not corrupt the first's state:
      // cancelling still restores admission exactly once.
      await sm.abortTranscriptRebuild(info.id, 'cancelled')
      await expect(sm.send(info.id, 'after cancel')).resolves.toMatchObject({ uuid: expect.any(String) })
    })

    it('concurrent beginTranscriptRebuild calls admit exactly one (single-flight)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      // Both starts run in the same synchronous tick: the reservation must
      // happen BEFORE any await, or both calls would pass the flag check.
      const results = await Promise.allSettled([
        arm(info.id, 'op-1', 'R'),
        arm(info.id, 'op-2', 'S'),
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
      expect(rejected.reason).toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      expect(await rebuildPendingRows(info.id)).toHaveLength(1)
    })

    it('admission restores once the pending operation enters a committed generation (retry rebuild)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      // Live arrival A,N,R vs provider order A,R,N — a genuine inversion.
      emitAssistant('A', 'mA', 'first')
      emitAssistant('N', 'mN', 'newer')
      emitAssistant('R', 'mR', 'belongs in the middle')
      await waitLiveRows(info.id, 3)
      await arm(info.id)
      writeJsonl(info.id, [asst('A', 'mA', 'first'), asst('R', 'mR', 'belongs in the middle'), asst('N', 'mN', 'newer')])
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      expect(r.generation).toBeGreaterThan(0)
      // The committed generation superseded the durable pending payload.
      expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toEqual([])
      const sent = await sm.send(info.id, 'after rebuild')
      expect(sent.uuid).toBeTruthy()
    })

    it('Task 5: a retry FORCES an ordered rebuild that resolves an armed pending op into a committed generation', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      // Isolate the Task 4 auto-scheduler so the explicit retry's internal resume
      // does not auto-fire a second rebuild; this test pins the forced rebuild.
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {})
      emitAssistant('A', 'mA', 'first')
      await waitLiveRows(info.id, 1)
      writeJsonl(info.id, [asst('A', 'mA', 'first')])
      await arm(info.id)
      // Pre-Task-5 the reconcile stayed append-only here (old [A] is a subsequence
      // of canonical [A]) and the pending op never resolved — admission stuck
      // closed forever. A pending op MUST enter a committed generation include-once
      // (spec §7.4/§8.1), so its presence forces the ordered rebuild path.
      const r = await sm.retryTranscriptReconcile(info.id)
      expect(r.degraded).toBe(false)
      expect(r.generation).toBeGreaterThan(0) // generation committed — the op resolved
      // The committed generation superseded the durable pending payload.
      expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toEqual([])
      // The pending op entered the projection include-once (app-only insert).
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.filter((m) => (m.msg as { uuid?: string }).uuid === 'R')).toHaveLength(1)
      // Admission reopened: the next send is accepted.
      await expect(sm.send(info.id, 'after rebuild')).resolves.toMatchObject({ uuid: expect.any(String) })
    })

    it('an in-place compact append does NOT supersede the pending payload; admission stays closed', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await expect(sm.send(info.id, 'closed')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      // Drive the native in-place auto-compact (same harness as the
      // auto-compact suites): compact is an APPEND — it seq-assigns its marker
      // frames onto the same space and never resolves the pending rebuild.
      const live = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
      live.handle.compactInPlace = vi.fn(async () => {})
      live.lastContextUsage = {
        totalTokens: 90, maxTokens: 100, rawMaxTokens: 100, percentage: 90, model: 'test-model',
      }
      await (sm as unknown as { maybeAutoCompact(session: Session): Promise<void> }).maybeAutoCompact(live)
      expect(live.handle.compactInPlace).toHaveBeenCalledTimes(1)
      expect(sm.transcriptHead(info.id)?.generation).toBe(0)
      expect(live.history.some((m) => m.type === 'system' && m.subtype === 'compact_boundary')).toBe(true)
      // The durable pending rows survive the append...
      expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toHaveLength(1)
      // ...so admission stays closed — only a rebuild/retry resolves the op.
      await expect(sm.send(info.id, 'still closed')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('abortTranscriptRebuild(cancelled) restores admission and retains the durable payload', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await sm.abortTranscriptRebuild(info.id, 'cancelled')
      expect(await rebuildPendingRows(info.id)).toHaveLength(1) // retained for a later retry
      const sent = await sm.send(info.id, 'restored')
      expect(sent.uuid).toBeTruthy()
    })

    it('abortTranscriptRebuild(failed) keeps admission closed', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await sm.abortTranscriptRebuild(info.id, 'failed')
      await expect(sm.send(info.id, 'still fenced')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('permanent delete proceeds while admission is pending (tombstones the pending payload)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'mA', 'first')
      await waitLiveRows(info.id, 1)
      writeJsonl(info.id, [asst('A', 'mA', 'first')])
      await arm(info.id)
      await expect(sm.delete(info.id, { deleteTranscript: true })).resolves.toBeUndefined()
      expect(existsSync(join(dir, 'transcripts', `${info.id}.ndjson`))).toBe(false)
      expect(() => sm.get(info.id)).toThrow(HttpError)
    })

    it('resume re-arms admission from the durable pending rows (crash window, spec §9)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      // Isolate the Task 4 auto-scheduler: this test pins the re-arm of admission,
      // not the post-resume auto-fire (covered by its own Task 4 hook test).
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {})
      emitAssistant('A', 'mA', 'first')
      await waitLiveRows(info.id, 1)
      writeJsonl(info.id, [asst('A', 'mA', 'first')])
      await arm(info.id)
      await sm.unload(info.id) // holder + writer dropped; the sidecar (pending payload) stays
      await sm.resume(info.id) // re-hydrate: the unsuperseded pending row re-closes admission
      await expect(sm.send(info.id, 'still closed')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('due scheduled sends are deferred, not lost, and fire in order after admission restores', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      let now = 1_000_000
      const calls: string[] = []
      const scheduler = new ScheduledSendManager({
        send: async (sessionId, body) => {
          calls.push('text' in body ? body.text : '<content>')
          const sent = 'content' in body
            ? await sm.sendContent(sessionId, body.content)
            : await sm.send(sessionId, body.text)
          return { uuid: sent.uuid }
        },
        now: () => now,
        tickMs: 86_400_000,
      })
      try {
        const a = scheduler.create(info.id, { text: 'first' }, 2_000_000)
        const b = scheduler.create(info.id, { text: 'second' }, 2_000_001)
        await arm(info.id)
        now = 2_000_002
        await scheduler.tick()
        // Both came due while admission was closed: deferred, NOT failed.
        expect(scheduler.list(info.id).map((r) => r.status)).toEqual(['deferred', 'deferred'])
        expect(calls).toEqual(['first', 'second'])
        await sm.abortTranscriptRebuild(info.id, 'cancelled')
        calls.length = 0
        await scheduler.tick()
        // Retried in original order, both sent.
        expect(calls).toEqual(['first', 'second'])
        const list = scheduler.list(info.id)
        expect(list.map((r) => r.status)).toEqual(['sent', 'sent'])
        expect(list.find((r) => r.id === a.id)?.sentUuid).toBeTruthy()
        expect(list.find((r) => r.id === b.id)?.sentUuid).toBeTruthy()
      } finally {
        scheduler.shutdown()
      }
    })
  })
  describe('live anomaly detection → REBUILD_REQUIRED (spec §8.1, Task 3)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const emitResult = (uuid: string, extra: Record<string, unknown> = {}) => {
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid, num_turns: 1, result: `answer-${uuid}`, ...extra })
    }
    const rebuildPendingRows = async (id: string) =>
      (await new TranscriptSidecar(dir, id).load()).filter((r) => r.kind === 'rebuild-pending')
    const liveHistory = (id: string) =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!.history

    it('(a) a live result belonging mid-history persists rebuild-pending, closes admission, and is NOT head-appended or broadcast', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      // Isolate from the Task 4 auto-scheduler: this test pins detection/admission
      // (the pre-rebuild state), not the auto-fire that now follows a quiesced turn.
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {})
      const p1 = (await sm.send(info.id, 'first') as { uuid: string }).uuid // seq 0
      emitAssistant('A1', 'first reply')                                    // seq 1, lastAssistantUuid=A1
      // An empty background bookend ends the turn WITHOUT a real result (the
      // CLI's held-back-result / do-while shape): turn state clears, A1 stays
      // the last assistant.
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r0', num_turns: 0, result: '' }) // seq 2 (empty)
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const p2 = (await sm.send(info.id, 'second') as { uuid: string }).uuid // idle → seq 3 (next root prompt published)
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)

      // Capture live broadcasts from here on (the ring already holds P1,A1,r0,P2).
      const sub = sm.subscribe(info.id)
      const frames: Array<{ type?: string; uuid?: string }> = []
      void (async () => { for await (const f of sub.iterable) frames.push(f as { type?: string; uuid?: string }) })()

      // The REAL turn-1 result arrives late — its turn terminal (after A1) is
      // BEFORE the published P2: a genuine chronology anomaly.
      emitResult('r1', { result: 'first turn answer' })
      expect(await waitFor(async () => (await rebuildPendingRows(info.id)).length === 1)).toBe(true)
      await tick()

      // NOT head-appended: the seq space stays at 4 (no r1), generation unbumped.
      expect(sm.transcriptHead(info.id)?.headSeq).toBe(4)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([p1, 'A1', 'r0', p2])
      expect(win.generation).toBe(0)
      // NOT in the replay ring, NOT broadcast.
      expect(liveHistory(info.id).some((m) => (m as { uuid?: string }).uuid === 'r1')).toBe(false)
      expect(frames.some((f) => f.type === 'result' && f.uuid === 'r1')).toBe(false)
      sub.unsubscribe()

      // The durable pending payload is the FULL triggering frame.
      const rows = await rebuildPendingRows(info.id)
      expect(rows[0].operationId).toBe('r1')
      expect(rows[0].payload).toMatchObject({ type: 'result', uuid: 'r1', result: 'first turn answer' })
      // Admission closed: the next send is refused REBUILD_REQUIRED.
      await expect(sm.send(info.id, 'third')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('(b) a same-resultUuid semantic revision triggers rebuild-pending and is not head-appended', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {}) // isolate auto-scheduler (Task 4)
      await sm.send(info.id, 'first')        // seq 0
      emitAssistant('A1', 'reply')           // seq 1
      emitResult('r1', { result: 'v1' })     // seq 2 (normal tail append)
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      // Same uuid, revised content: the append path's uuid dedup would silently
      // keep v1 — the detector must route it to a rebuild instead.
      emitResult('r1', { result: 'v2' })
      expect(await waitFor(async () => (await rebuildPendingRows(info.id)).length === 1)).toBe(true)
      expect(sm.transcriptHead(info.id)?.headSeq).toBe(3) // no duplicate seq
      const rows = await rebuildPendingRows(info.id)
      expect(rows[0].operationId).toBe('r1')
      expect(rows[0].payload).toMatchObject({ uuid: 'r1', result: 'v2' })
      await expect(sm.send(info.id, 'next')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('(c) a normal tail result appends with NO trigger (negative case)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'first')      // seq 0
      emitAssistant('A1', 'reply')         // seq 1
      emitResult('r1')                     // seq 2 — turn terminal == tail
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([expect.any(String), 'A1', 'r1'])
      expect(win.generation).toBe(0)
      expect(await rebuildPendingRows(info.id)).toHaveLength(0)
      // Admission stays open.
      await expect(sm.send(info.id, 'next')).resolves.toMatchObject({ uuid: expect.any(String) })
    })

    it('(d) a normal mid-turn queued send does NOT trigger (T7b queued-not-published guarantee)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'turn1')                 // seq 0 (U1)
      emitAssistant('A', 'reply')                     // seq 1
      const queued = await sm.send(info.id, 'turn2') as { uuid: string } // mid-turn → queued-not-published
      expect(sm.transcriptHead(info.id)?.headSeq).toBe(2) // U2 has NO public seq yet
      // The result arrives while U2 is still queued: old = [U1, A], terminal ==
      // tail → append-only. U2 materializes AFTER the result (A,R,U).
      emitResult('R')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([expect.any(String), 'A', 'R', queued.uuid])
      expect(win.generation).toBe(0)
      expect(await rebuildPendingRows(info.id)).toHaveLength(0)
      await expect(sm.send(info.id, 'turn3')).resolves.toMatchObject({ uuid: expect.any(String) })
    })

    // ── round 1: CLOSED-ANCHOR guard — a stale lastAssistantUuid on a later
    //    turn's interrupt / immediate-error result must NOT false-trigger. ──
    const completedTurnThenIdleSend = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const p1 = (await sm.send(info.id, 'first') as { uuid: string }).uuid // seq 0
      emitAssistant('A1', 'first reply')                                    // seq 1
      emitResult('r1', { result: 'first turn answer' })                     // seq 2 — turn 1 CLOSED
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const p2 = (await sm.send(info.id, 'second') as { uuid: string }).uuid // idle → seq 3
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      return { info, p1, p2 }
    }

    it('(e) an interrupt BEFORE any assistant of turn 2 does NOT trigger (closed anchor); admission stays open', async () => {
      const { info, p1, p2 } = await completedTurnThenIdleSend()
      // Turn 2 interrupted before its first model round-trip: a zero-turn success
      // with terminal_reason 'interrupted' is NON-EMPTY (shared/results.ts), and
      // lastAssistantUuid is still the stale A1.
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r2', num_turns: 0, result: '', terminal_reason: 'interrupted' })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 5)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([p1, 'A1', 'r1', p2, 'r2'])
      expect(win.generation).toBe(0)
      expect(await rebuildPendingRows(info.id)).toHaveLength(0)
      await expect(sm.send(info.id, 'third')).resolves.toMatchObject({ uuid: expect.any(String) })
    })

    it('(f) an immediate API-error result of turn 2 does NOT trigger (closed anchor); admission stays open', async () => {
      const { info, p1, p2 } = await completedTurnThenIdleSend()
      mockHandles[0].emit({ type: 'result', subtype: 'error_during_execution', uuid: 'r2', is_error: true, num_turns: 0, result: 'API Error: 500' })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 5)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual([p1, 'A1', 'r1', p2, 'r2'])
      expect(await rebuildPendingRows(info.id)).toHaveLength(0)
      await expect(sm.send(info.id, 'third')).resolves.toMatchObject({ uuid: expect.any(String) })
    })

    it('a LIVE-SHAPED pending op (raw result frame, no assistantUuid) matches its canonical occurrence include-once', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {}) // isolate auto-scheduler (Task 4)
      const p1 = (await sm.send(info.id, 'first') as { uuid: string }).uuid
      emitAssistant('A1', 'first reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r0', num_turns: 0, result: '' })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const p2 = (await sm.send(info.id, 'second') as { uuid: string }).uuid
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'first turn answer' })
      expect(await waitFor(async () => (await rebuildPendingRows(info.id)).length === 1)).toBe(true)

      const internals = sm as unknown as { occurrenceCtx(m: unknown): { appOperationId: string } }
      // Source the op from the DURABLE authority (as crash recovery reconstructs
      // it) — stable once the recovery batch commits, unlike the in-memory writer
      // list which lags the fsync by a microtask.
      const op = readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load()).find((p) => p.operationId === 'r1')!
      // The pending op carries the RAW live frame — no sidecar-side assistantUuid.
      expect((op.entry.msg as { assistantUuid?: unknown }).assistantUuid).toBeUndefined()
      // Identity coherence: its occurrenceId is exactly what reconcileOrdered
      // derives for the same frame (the shared occurrenceCtx), and what persisted.
      const canonicalId = occurrenceIdOf(op.entry.msg, internals.occurrenceCtx(op.entry.msg))
      expect(op.entry.occurrenceId).toBe(canonicalId)
      expect((await rebuildPendingRows(info.id))[0].occurrenceId).toBe(canonicalId)

      // Include-once through the real rebuild algorithm: canonical compose carries
      // the same raw frame (mergeResultFrames places it after A1). The pending op
      // must MATCH that canonical occurrence in place, not insert a duplicate.
      const win = await sm.getTranscriptWindow(info.id)
      const byUuid = new Map(win.messages.map((m) => [(m.msg as { uuid?: string }).uuid, m.msg]))
      const ctx = (m: unknown) => internals.occurrenceCtx(m)
      const pe = (msg: unknown, source: ProjectionEntry['source']): ProjectionEntry =>
        ({ occurrenceId: occurrenceIdOf(msg, ctx(msg)), msg, source, aliases: [], evicted: false })
      const P1 = byUuid.get(p1)!, A1 = byUuid.get('A1')!, P2 = byUuid.get(p2)!
      const out = buildOrderedProjection({
        old: [pe(P1, 'provider'), pe(A1, 'provider'), pe(P2, 'provider')],
        canonical: [pe(P1, 'provider'), pe(A1, 'provider'), pe(op.entry.msg, 'result'), pe(P2, 'provider')],
        pending: [op],
        oldTombstones: [],
      })
      const r1Rows = out.filter((e) => (e.msg as { uuid?: string }).uuid === 'r1')
      expect(r1Rows).toHaveLength(1) // include-once, no duplicate
      expect(out.map((e) => (e.msg as { uuid?: string }).uuid)).toEqual([p1, 'A1', 'r1', p2])
    })

    it('a transient rebuild-pending fsync failure is retried once and arms admission', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {}) // isolate auto-scheduler (Task 4)
      await sm.send(info.id, 'first')
      emitAssistant('A1', 'first reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r0', num_turns: 0, result: '' })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      await sm.send(info.id, 'second')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      // Fail only the FIRST recovery-batch write (beginRebuild); other batch
      // traffic (dispatch states) and the retry pass through.
      const orig = TranscriptSidecar.prototype.appendBatch
      let recoveryCalls = 0
      const spy = vi.spyOn(TranscriptSidecar.prototype, 'appendBatch').mockImplementation(async function (this: TranscriptSidecar, rows, commit) {
        if ((commit as { batchType?: string }).batchType === 'recovery' && ++recoveryCalls === 1) throw new Error('disk full')
        return orig.call(this, rows, commit)
      })
      try {
        mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'first turn answer' })
        expect(await waitFor(async () => (await rebuildPendingRows(info.id)).length === 1)).toBe(true)
        expect(recoveryCalls).toBe(2) // first failed, retry succeeded
        await expect(sm.send(info.id, 'third')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      } finally {
        spy.mockRestore()
      }
    })

    it('a permanent rebuild-pending fsync failure restores admission and leaves the frame suppressed (no head-append)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'first')
      emitAssistant('A1', 'first reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r0', num_turns: 0, result: '' })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      await sm.send(info.id, 'second')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      const orig = TranscriptSidecar.prototype.appendBatch
      let recoveryCalls = 0
      const spy = vi.spyOn(TranscriptSidecar.prototype, 'appendBatch').mockImplementation(async function (this: TranscriptSidecar, rows, commit) {
        if ((commit as { batchType?: string }).batchType === 'recovery') { recoveryCalls++; throw new Error('disk full') }
        return orig.call(this, rows, commit)
      })
      try {
        mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'first turn answer' })
        // Both attempts fail (wait for the retry to run so the admission flag has
        // settled back to open, not mid-retry re-armed).
        expect(await waitFor(() => recoveryCalls === 2)).toBe(true)
        await tick()
        expect(await rebuildPendingRows(info.id)).toHaveLength(0)
        expect(sm.transcriptHead(info.id)?.headSeq).toBe(4) // r1 never head-appended
        await expect(sm.send(info.id, 'third')).resolves.toMatchObject({ uuid: expect.any(String) })
      } finally {
        spy.mockRestore()
      }
    })
  })
  describe('quiesceEligible + pendingRebuilds auto-scheduler (spec §8.1, Task 4)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const live = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant', uuid, parent_tool_use_id: null,
        message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const emitResult = (uuid: string, extra: Record<string, unknown> = {}) => {
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid, num_turns: 1, result: `answer-${uuid}`, ...extra })
    }
    const pendingOp = (operationId: string, uuid: string): PendingOperation => ({
      operationId,
      entry: {
        occurrenceId: `occ-${uuid}`,
        msg: { type: 'assistant', uuid, parent_tool_use_id: null, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text: 'pending' }] } },
        source: 'provider', aliases: [], evicted: false,
      },
    })
    const arm = (id: string, operationId = 'op-1', uuid = 'R') =>
      sm.beginTranscriptRebuild(id, pendingOp(operationId, uuid))
    const capableSub = (id: string) => sm.subscribe(id, { orderedRebase: true })
    // Task 5: the auto-scheduler fires quiesceAndRebuild(preserveQueued:true),
    // not retryTranscriptReconcile (which is the preserveQueued:false Retry path).
    const stubExecutor = () =>
      vi.spyOn(sm, 'quiesceAndRebuild').mockResolvedValue({ generation: 1, headSeq: 0, degraded: false })
    const seedBackgroundSubagent = (s: Session, taskId = 't1') => {
      s.tasks.set(taskId, {
        taskId, description: 'bg', status: 'running', taskType: 'subagent',
        isBackgrounded: true, updatedAt: Date.now(),
      } as TaskRecordUi)
    }

    describe('quiesceEligible predicate', () => {
      it('an idle session is eligible', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        expect(sm.quiesceEligible(live(info.id))).toBe(true)
      })
      it('an executing turn (pendingTurns > 0) rejects', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        live(info.id).pendingTurns = 1
        expect(sm.quiesceEligible(live(info.id))).toBe(false)
      })
      it('turnActive rejects even with pendingTurns 0', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        live(info.id).turnActive = true
        expect(sm.quiesceEligible(live(info.id))).toBe(false)
      })
      it('a running background subagent rejects', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        seedBackgroundSubagent(live(info.id))
        expect(sm.quiesceEligible(live(info.id))).toBe(false)
      })
      it('a running background SHELL or WORKFLOW rejects (broadened count, spec §8.1 amendment)', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        const s = live(info.id)
        // backgroundSubagentCount ignores non-subagent records; quiesceEligible must not.
        s.tasks.set('sh1', { taskId: 'sh1', description: 'bg shell', status: 'running', taskType: 'shell', isBackgrounded: true, updatedAt: Date.now() } as TaskRecordUi)
        expect(sm.quiesceEligible(s)).toBe(false)
        s.tasks.delete('sh1')
        s.tasks.set('wf1', { taskId: 'wf1', description: 'bg workflow', status: 'running', taskType: 'workflow', isBackgrounded: true, updatedAt: Date.now() } as TaskRecordUi)
        expect(sm.quiesceEligible(s)).toBe(false)
      })
      it('a broker-blocked session (pending permission ONLY) IS eligible — unlike phaseOf', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        const s = live(info.id)
        s.pending.set('p1', { resolve: () => {} } as never)
        // phaseOf maps broker-blocked to 'working'; quiesceEligible must NOT.
        expect(sm.phaseOf(s)).toBe('working')
        expect(sm.quiesceEligible(s)).toBe(true)
      })
      it('queued input WITHOUT an executing turn is a legal drain state (eligible)', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        const s = live(info.id)
        Object.defineProperty(s.handle, 'queueDepth', { configurable: true, value: 1 })
        expect(s.pendingTurns).toBe(0)
        expect(sm.quiesceEligible(s)).toBe(true)
      })
      it('an in-flight send rejects', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        const s = live(info.id)
        ;(sm as unknown as { sendState(x: Session): { controller?: AbortController } }).sendState(s).controller = new AbortController()
        expect(sm.quiesceEligible(s)).toBe(false)
      })
      it('an accepted plugin invocation rejects (probe seam)', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        sm.setPluginInvocationProbe((id) => id === info.id)
        expect(sm.quiesceEligible(live(info.id))).toBe(false)
        sm.setPluginInvocationProbe(() => false)
        expect(sm.quiesceEligible(live(info.id))).toBe(true)
      })
      it('clearing and handoff windows reject', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        const s = live(info.id)
        s.clearing = true
        expect(sm.quiesceEligible(s)).toBe(false)
        s.clearing = false
        s.handoffAbort = new AbortController()
        expect(sm.quiesceEligible(s)).toBe(false)
      })
      it('a mid-unload session (running=false, still in the map) is not eligible', async () => {
        const info = await sm.create({ cwd: TEST_CWD })
        const s = live(info.id)
        expect(sm.quiesceEligible(s)).toBe(true)
        // unload flips running=false BEFORE the session leaves the map — the
        // torn-down provider is not a quiesce target (final review #1).
        s.running = false
        expect(sm.quiesceEligible(s)).toBe(false)
        s.running = true
        expect(sm.quiesceEligible(s)).toBe(true)
      })
    })

    it('auto-fires the rebuild when the turn idles (capable tab attached)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      capableSub(info.id)
      const exec = stubExecutor()
      await sm.send(info.id, 'first')          // turn starts (pendingTurns=1)
      emitAssistant('A1', 'reply')
      await arm(info.id)                        // pending rebuild armed mid-turn
      emitResult('r1')                          // normal tail result settles the turn
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('does NOT fire while a turn executes; fires once it settles', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      capableSub(info.id)
      const exec = stubExecutor()
      await sm.send(info.id, 'first')          // executing turn
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)       // re-evaluate while executing
      await tick()
      expect(exec).not.toHaveBeenCalled()
      emitAssistant('A1', 'reply')
      emitResult('r1')                          // turn settles → onTurnSettling hook
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('does NOT fire while a background task runs; re-evaluates on its terminal', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      capableSub(info.id)
      const exec = stubExecutor()
      await arm(info.id)
      seedBackgroundSubagent(live(info.id), 't1')
      sm.schedulePendingRebuilds(info.id)       // background blocker present
      await tick()
      expect(exec).not.toHaveBeenCalled()
      // The CLI's completion frame folds the task terminal and notifies the scheduler.
      mockHandles[0].emit({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed', tool_use_id: 'tu1' })
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('capability-incapable subscriber → no fire', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      sm.subscribe(info.id, { orderedRebase: false })
      const exec = stubExecutor()
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()
    })

    it('ZERO subscribers → auto-fires (allSubscribersCapable vacuously true; an unwatched quiesced session auto-heals)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)       // quiesced + pending, no attached tab
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('is idempotent: a run in flight is not re-fired', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      capableSub(info.id)
      let resolveExec!: (v: { generation: number; headSeq: number; degraded: boolean }) => void
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockReturnValue(
        new Promise((r) => { resolveExec = r }) as never,
      )
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)
      expect(await waitFor(() => exec.mock.calls.length === 1)).toBe(true)
      sm.schedulePendingRebuilds(info.id)       // run still in flight → no re-fire
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).toHaveBeenCalledTimes(1)
      resolveExec({ generation: 1, headSeq: 0, degraded: false })
      await tick()
    })

    it('compact append leaves the durable pending intact; the auto-scheduler still fires', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      capableSub(info.id)
      const exec = stubExecutor()
      await arm(info.id)
      // In-place compact is an APPEND: it never supersedes the durable pending
      // row nor clears the holder flag, so the rebuild remains real work.
      const s = live(info.id)
      ;(s.handle as unknown as { compactInPlace: () => Promise<void> }).compactInPlace = vi.fn(async () => {})
      s.lastContextUsage = { totalTokens: 90, maxTokens: 100, rawMaxTokens: 100, percentage: 90, model: 'test-model' }
      await (sm as unknown as { maybeAutoCompact(x: Session): Promise<void> }).maybeAutoCompact(s)
      expect(sm.transcriptHead(info.id)?.generation).toBe(0)
      expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toHaveLength(1)
      const writer = (sm as unknown as { transcriptWriters: Map<string, { pendingRebuilds: unknown[] }> }).transcriptWriters.get(info.id)!
      expect(writer.pendingRebuilds.length).toBe(1)
      sm.schedulePendingRebuilds(info.id)        // the pending op is still live → fire
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('handles an executor refusal gracefully: pending retained, no re-fire loop', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      capableSub(info.id)
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockRejectedValue(new HttpError(409, 'client-upgrade-required'))
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)
      expect(await waitFor(() => exec.mock.calls.length === 1)).toBe(true)
      await tick()
      await tick()
      expect(exec).toHaveBeenCalledTimes(1)     // refusal does not loop
      // Admission stays closed; the durable payload is retained for a later event.
      await expect(sm.send(info.id, 'still closed')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toHaveLength(1)
    })

    it('a running background SHELL blocks auto-fire; its terminal re-evaluates (broadened count)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      await arm(info.id)
      live(info.id).tasks.set('sh1', { taskId: 'sh1', description: 'bg shell', status: 'running', taskType: 'shell', isBackgrounded: true, updatedAt: Date.now() } as TaskRecordUi)
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()
      mockHandles[0].emit({ type: 'system', subtype: 'task_notification', task_id: 'sh1', status: 'completed', tool_use_id: 'tu-sh' })
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('endSend settle hook: an in-flight send blocker clears and re-evaluates on settle', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      await arm(info.id)
      const s = live(info.id)
      const ctrl = new AbortController()
      const internals = sm as unknown as {
        sendState(x: Session): { interruptEpoch: number; clearGeneration: number; controller?: AbortController }
        endSend(x: Session, l: { interruptEpoch: number; clearGeneration: number; controller: AbortController }): void
      }
      internals.sendState(s).controller = ctrl   // simulate an in-flight send (no turn dispatched)
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()         // in-flight send blocks quiesce
      internals.endSend(s, { interruptEpoch: 0, clearGeneration: 0, controller: ctrl }) // settle
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('detach hook: removing the last incapable subscriber clears the blocker and auto-fires', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      await arm(info.id)
      const blocker = sm.subscribe(info.id, { orderedRebase: false })
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()         // incapable subscriber blocks the rebuild
      blocker.unsubscribe()                        // detach hook re-evaluates → zero subscribers (vacuously capable)
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('post-resume recovery hook auto-fires a pending rebuild that survived the restart', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      emitAssistant('A', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${info.id}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, JSON.stringify({ type: 'assistant', uuid: 'A', message: { id: 'mA', role: 'assistant', content: [{ type: 'text', text: 'first' }] } }) + '\n')
      await arm(info.id)
      await sm.unload(info.id)                     // holder/writer dropped; durable pending survives
      await sm.resume(info.id)                     // re-arm + post-resume hook re-evaluates
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('PRODUCTION PATH: a real in-flight plugin invocation blocks quiesce + auto-fire (bootstrap wiring)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      // Real AppPluginManager over a hanging session-scoped command, wired exactly
      // as bootstrap does (setPluginInvocationProbe → hasInFlightInvocation).
      const apmStore = new AppPluginStore({ stateDir: dir })
      const apm = new AppPluginManager({ store: apmStore, stateDir: dir, hostVersion: '0.6.0', hostNodeMajor: 20, sm })
      try {
        const pluginDir = buildHangPlugin(dir, 'com.example.quiesce')
        await apm.install({ type: 'local', path: pluginDir })
        await apm.enable('com.example.quiesce')
        sm.setPluginInvocationProbe((id) => apm.hasInFlightInvocation(id))
        let caught: unknown
        const pending = apm.executeCommand({
          pluginId: 'com.example.quiesce',
          commandId: 'com.example.quiesce.run',
          context: { source: 'session', sessionId: info.id, commandId: 'com.example.quiesce.run', invokedAt: Date.now() } as never,
        }).catch((e) => { caught = e })
        expect(await waitFor(() => apm.hasInFlightInvocation(info.id))).toBe(true)
        expect(sm.quiesceEligible(live(info.id))).toBe(false) // accepted plugin work blocks
        await arm(info.id)
        sm.schedulePendingRebuilds(info.id)
        await tick()
        expect(exec).not.toHaveBeenCalled()         // scheduler must not fire over accepted work
        // Cancel the invocation → the blocker clears → quiesce eligible → auto-fire.
        await apm.disable('com.example.quiesce')
        await pending
        expect(caught).toBeTruthy()
        expect(apm.hasInFlightInvocation(info.id)).toBe(false)
        expect(sm.quiesceEligible(live(info.id))).toBe(true)
        sm.schedulePendingRebuilds(info.id)
        expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
      } finally {
        await apm.shutdown().catch(() => {})
      }
    }, 20_000)
  })

  describe('drain-preserve-replay quiesced rebuild (spec §8.1, Task 5)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const live = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant', uuid, parent_tool_use_id: null,
        message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const asst = (uuid: string, text: string) =>
      JSON.stringify({ type: 'assistant', uuid, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
    const pendingOp = (operationId: string, uuid: string): PendingOperation => ({
      operationId,
      entry: {
        occurrenceId: `occ-${uuid}`,
        msg: { type: 'assistant', uuid, parent_tool_use_id: null, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text: 'pending' }] } },
        source: 'provider', aliases: [], evicted: false,
      },
    })
    const arm = (id: string, operationId = 'op-1', uuid = 'R') =>
      sm.beginTranscriptRebuild(id, pendingOp(operationId, uuid))
    const sidecarRows = (id: string) => new TranscriptSidecar(dir, id).load()

    it('preserves queued user + supplement + control seed (NOT withdrawn) and replays them in dispatchOrdinal order', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const s = live(info.id)
      // Turn 1 starts (idle direct hand-off consumes 'first'; pendingTurns=1).
      const first = (await sm.send(info.id, 'first') as { uuid: string }).uuid
      emitAssistant('A1', 'reply')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 2)).toBe(true)
      // Control hand-off seed mid-turn (real seedCompactSummary path → host queue
      // + dispatch ledger ordinal). shouldQuery:false so it never starts a turn.
      await (sm as unknown as { seedCompactSummary(id: string, summary: string, handoff: boolean): Promise<void> })
        .seedCompactSummary(info.id, 'handoff summary', false)
      const seedUuid = [...s.dispatchLedger!.entries()].find(([, e]) => e.kind === 'control')![0]
      // Dependent user turn mid-turn → queued-not-published (writer queue).
      const queued = (await sm.send(info.id, 'dependent user') as { uuid: string }).uuid
      // Supplement mid-turn → steering (monkeypatch the ClaudeSessionHandle's
      // supplement surface; it has no SupplementSession under the mocked SDK).
      const handle = s.handle as ClaudeSessionHandle
      handle.enqueueSupplement = () => true
      const supp = (await sm.send(info.id, 'pivot supplement') as { uuid: string }).uuid
      handle.drainSupplements = () => [{ uuid: supp }]
      expect(s.steeredInFlight.has(supp)).toBe(true)
      // The queued prompt has NO public seq yet (queued-not-published guarantee):
      // seq space is first(0),A1(1),boundary(2),seed(3),supp(4) → headSeq 5.
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 5)).toBe(true)
      // Provider log holds turn 1 only; the queued/seed/supp never reached it.
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: first, parent_tool_use_id: null, message: { role: 'user', content: 'first' } }),
        asst('A1', 'reply'),
      ])
      await arm(info.id)
      // Record a UNIFIED dispatch sequence across both provider methods (review
      // #10): a regression dispatching all users before controls must fail.
      const seq: Array<{ m: 'control' | 'user'; uuid: string }> = []
      const origEnq = ClaudeSessionHandle.prototype.enqueueUserMessage
      const origCtrl = ClaudeSessionHandle.prototype.sendControlMessage
      const enqSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'enqueueUserMessage').mockImplementation(function (this: ClaudeSessionHandle, msg) {
        seq.push({ m: 'user', uuid: (msg as { uuid: string }).uuid })
        return origEnq.call(this, msg)
      })
      const ctrlSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'sendControlMessage').mockImplementation(function (this: ClaudeSessionHandle, msg) {
        seq.push({ m: 'control', uuid: (msg as { uuid: string }).uuid })
        return origCtrl.call(this, msg)
      })
      let r: { generation: number; headSeq: number; degraded: boolean }
      try {
        r = await sm.quiesceAndRebuild(info.id, { preserveQueued: true })
      } finally {
        enqSpy.mockRestore()
        ctrlSpy.mockRestore()
      }
      expect(r.degraded).toBe(false)
      expect(r.generation).toBeGreaterThan(0)
      // PRESERVED, not withdrawn: no durable withdrawn state for any of the three.
      const rows = await sidecarRows(info.id)
      const withdrawn = rows.filter((row) => row.state === 'withdrawn').map((row) => row.operationId)
      expect(withdrawn).not.toContain(queued)
      expect(withdrawn).not.toContain(supp)
      expect(withdrawn).not.toContain(seedUuid)
      // UNIFIED replay sequence in dispatchOrdinal order: control seed FIRST,
      // then the dependent user turn, then the supplement (last dispatched).
      expect(seq).toEqual([
        { m: 'control', uuid: seedUuid },
        { m: 'user', uuid: queued },
        { m: 'user', uuid: supp },
      ])
      // The preserved prompts are in the rebuilt projection (queued materialized,
      // supplement + seed kept their app-only rows).
      const win = await sm.getTranscriptWindow(info.id)
      const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
      expect(uuids).toContain(queued)
      expect(uuids).toContain(supp)
      expect(uuids).toContain(seedUuid)
      // The session resumed (fresh handle running).
      expect(sm.get(info.id).running).toBe(true)
    })

    it('the auto-scheduler fires quiesceAndRebuild with preserveQueued:true (drain-preserve, not withdrawal)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      sm.subscribe(info.id, { orderedRebase: true })
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockResolvedValue({ generation: 1, headSeq: 0, degraded: false })
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)
      expect(await waitFor(() => exec.mock.calls.length === 1)).toBe(true)
      expect(exec.mock.calls[0][1]).toEqual({ preserveQueued: true })
    })

    it('explicit Retry keeps withdrawal semantics (preserveQueued:false)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockResolvedValue({ generation: 1, headSeq: 0, degraded: false })
      await sm.retryTranscriptReconcile(info.id)
      expect(exec.mock.calls[0][1]).toEqual({ preserveQueued: false })
    })

    it('capability refusal restores the old projection + admission and retains the pending payload', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      writeJsonl(info.id, [asst('A', 'first')])
      await arm(info.id)
      const blocker = sm.subscribe(info.id, { orderedRebase: false })
      try {
        // Pre-check refuses BEFORE teardown: old projection intact, generation 0.
        await expect(sm.quiesceAndRebuild(info.id, { preserveQueued: true })).rejects.toMatchObject({
          status: 409, message: expect.stringContaining('client-upgrade-required'),
        })
        const win = await sm.getTranscriptWindow(info.id)
        expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual(['A'])
        expect(win.generation).toBe(0)
        expect(sm.get(info.id).running).toBe(true) // never torn down
        // Pending payload retained for a later retry.
        expect(readPendingRebuilds(await sidecarRows(info.id))).toHaveLength(1)
      } finally {
        blocker.unsubscribe()
      }
    })

    it('a failed rebuild keeps the session fenced read-only (degraded, no resume)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      // Mid-file corrupt JSONL → strict reconcile reader throws → degraded.
      writeJsonl(info.id, [asst('A', 'first'), 'NOT VALID JSON', asst('N', 'second')])
      await arm(info.id)
      const r = await sm.quiesceAndRebuild(info.id, { preserveQueued: true })
      expect(r.degraded).toBe(true)
      expect(sm.get(info.id).running).toBe(false)
      expect(sm.get(info.id).terminatedReason).toBe('transcript_rebuild_required')
      // Fenced read-only: the page carries degraded, send is refused, and the
      // pending payload is retained for an explicit Retry (spec §10).
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.degraded).toBe(true)
      await expect(sm.send(info.id, 'fenced')).rejects.toThrow(HttpError)
      expect(readPendingRebuilds(await sidecarRows(info.id))).toHaveLength(1)
    })

    it('durable-aware admission: fork/discard of a DORMANT source carrying a pending payload is refused', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const first = (await sm.send(info.id, 'seed') as { uuid: string }).uuid
      emitAssistant('A1', 'reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: first, parent_tool_use_id: null, message: { role: 'user', content: 'seed' } }),
        asst('A1', 'reply'),
      ])
      await arm(info.id)
      await sm.unload(info.id) // dormant: holder + writer dropped; durable pending survives
      expect((sm as unknown as { transcriptStores: Map<string, unknown> }).transcriptStores.has(info.id)).toBe(false)
      // The sync flag gate would pass (holder absent); the durable gate refuses.
      await expect(sm.fork(info.id)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      await expect(sm.discard(info.id, 'A1')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      await expect(sm.createSideChat(info.id)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('plugin mutation (togglePlugin) is refused while admission is pending', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await expect(sm.togglePlugin(info.id, 'some-plugin', true)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
    })

    it('execInSession (!!) is refused while admission is pending; an in-flight exec blocks quiesceEligible', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await expect(sm.execInSession(info.id, 'echo hi', { share: true })).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      // An in-flight exec is executing work — quiesceEligible must wait for it.
      const s = live(info.id)
      s.execAbort = new AbortController()
      expect(sm.quiesceEligible(s)).toBe(false)
      s.execAbort = undefined
      expect(sm.quiesceEligible(s)).toBe(true)
    })
  })

  describe('drain-preserve-replay loss edges (Task 5 review round 1)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const live = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const internals = () => sm as unknown as {
      writerFor(id: string): { drainToPending(ops: unknown[]): Promise<void>; queuedCount: number }
      ensureTranscriptReconciled(id: string, opts?: { forcePendingRebuild?: boolean }): Promise<{ store: { generation: number } }>
      replayDrained(id: string): Promise<void>
      drainInputQueue(s: Session): Promise<Array<{ operationId: string; dispatchOrdinal: number; kind?: string; payload: unknown }>>
      recoveredProviderPayload(id: string, payload: unknown): Promise<unknown>
      subscriptionHub: { allSubscribersCapable(id: string): boolean }
      assertRebuildAdmissionDurable(id: string): Promise<void>
    }
    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant', uuid, parent_tool_use_id: null,
        message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const asst = (uuid: string, text: string) =>
      JSON.stringify({ type: 'assistant', uuid, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
    const userPayload = (uuid: string, text = uuid) =>
      ({ type: 'user', uuid, parent_tool_use_id: null, session_id: 'x', message: { role: 'user', content: text } })
    const controlPayload = (uuid: string) =>
      ({ type: 'user', uuid, parent_tool_use_id: null, session_id: 'x', isSynthetic: true, isCompactSummary: true, shouldQuery: false, message: { role: 'user', content: 'summary' } })
    const filePayload = (uuid: string) =>
      ({ type: 'user', uuid, parent_tool_use_id: null, session_id: 'x', message: { role: 'user', content: [{ type: 'file', attachment: { id: 'missing-file', name: 'f.txt', size: 1 } }] } })
    const arm = (id: string) =>
      sm.beginTranscriptRebuild(id, {
        operationId: 'op-1',
        entry: { occurrenceId: 'occ-R', msg: { type: 'assistant', uuid: 'R', parent_tool_use_id: null, message: { id: 'mR', role: 'assistant', content: [{ type: 'text', text: 'pending' }] } }, source: 'provider', aliases: [], evicted: false },
      })
    const sidecarRows = (id: string) => new TranscriptSidecar(dir, id).load()
    /** Seed turn 1 (first prompt + A1) and write the matching provider log. */
    const seedTurn = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const first = (await sm.send(info.id, 'first') as { uuid: string }).uuid
      emitAssistant('A1', 'reply')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 2)).toBe(true)
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: first, parent_tool_use_id: null, message: { role: 'user', content: 'first' } }),
        asst('A1', 'reply'),
      ])
      return { info, first }
    }
    /** Record a unified dispatch sequence across both provider methods. */
    const recordSeq = () => {
      const seq: Array<{ m: 'control' | 'user'; uuid: string }> = []
      const origEnq = ClaudeSessionHandle.prototype.enqueueUserMessage
      const origCtrl = ClaudeSessionHandle.prototype.sendControlMessage
      const enqSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'enqueueUserMessage').mockImplementation(function (this: ClaudeSessionHandle, msg) {
        seq.push({ m: 'user', uuid: (msg as { uuid: string }).uuid })
        return origEnq.call(this, msg)
      })
      const ctrlSpy = vi.spyOn(ClaudeSessionHandle.prototype, 'sendControlMessage').mockImplementation(function (this: ClaudeSessionHandle, msg) {
        seq.push({ m: 'control', uuid: (msg as { uuid: string }).uuid })
        return origCtrl.call(this, msg)
      })
      return { seq, restore: () => { enqSpy.mockRestore(); ctrlSpy.mockRestore() } }
    }
    const lastState = (rows: Array<{ operationId?: string; state?: string }>, op: string) =>
      rows.filter((r) => r.operationId === op && r.state !== undefined).at(-1)?.state

    it('#1a: Retry-after-degraded replays the prior auto attempt’s preserved rows (durable bucket, not fresh drain)', async () => {
      const { info } = await seedTurn()
      // A prior auto attempt preserved these inputs durably (drain committed).
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'c1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('c1') },
        { operationId: 'u1', dispatchOrdinal: 2, kind: 'user', payload: userPayload('u1') },
      ])
      await arm(info.id)
      // First attempt: corrupt provider log → rebuild fails degraded → NO resume,
      // drained rows retained.
      writeJsonl(info.id, [asst('A1', 'reply'), 'NOT VALID JSON', asst('N', 'x')])
      const r1 = await sm.quiesceAndRebuild(info.id, { preserveQueued: true })
      expect(r1.degraded).toBe(true)
      const rows1 = await sidecarRows(info.id)
      expect(lastState(rows1, 'c1')).toBe('drained-to-pending')
      expect(lastState(rows1, 'u1')).toBe('drained-to-pending')
      // User clicks Retry (preserveQueued:false): live queues are empty, but the
      // DURABLE bucket must still replay — the old fresh-drain gate stranded these.
      writeJsonl(info.id, [asst('A1', 'reply')])
      const { seq, restore } = recordSeq()
      let r2: { degraded: boolean }
      try {
        r2 = await sm.retryTranscriptReconcile(info.id)
      } finally {
        restore()
      }
      expect(r2.degraded).toBe(false)
      expect(seq).toEqual([{ m: 'control', uuid: 'c1' }, { m: 'user', uuid: 'u1' }])
      expect(sm.get(info.id).running).toBe(true)
    })

    it('#1b: crash between drain commit and replay — restart resume replays the durable bucket', async () => {
      const { info } = await seedTurn()
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'c1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('c1') },
        { operationId: 'u1', dispatchOrdinal: 2, kind: 'user', payload: userPayload('u1') },
      ])
      // Crash: unload after the drain commit, before any replay.
      await sm.unload(info.id)
      const { seq, restore } = recordSeq()
      try {
        await sm.resume(info.id)
      } finally {
        restore()
      }
      expect(seq).toEqual([{ m: 'control', uuid: 'c1' }, { m: 'user', uuid: 'u1' }])
    })

    it('#4+#2: attachment re-resolution failure strands the tail (no public dispatch); prefix advanced; re-replay never double-dispatches', async () => {
      const { info } = await seedTurn()
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'c1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('c1') },
        { operationId: 'uA', dispatchOrdinal: 2, kind: 'user', payload: userPayload('uA') },
        { operationId: 'uB', dispatchOrdinal: 3, kind: 'user', payload: filePayload('uB') },
      ])
      // uB's attachment resolution fails; text payloads resolve to undefined.
      const resolveSpy = vi.spyOn(internals(), 'recoveredProviderPayload').mockImplementation(async (_id, payload) => {
        if ((payload as { uuid?: string }).uuid === 'uB') throw new Error('attachment resolve failed')
        return undefined
      })
      await sm.unload(info.id)
      const rec1 = recordSeq()
      try {
        await sm.resume(info.id)
      } finally {
        rec1.restore()
      }
      // c1 + uA dispatched; uB stranded (NOT dispatched as the path-less public form).
      expect(rec1.seq).toEqual([{ m: 'control', uuid: 'c1' }, { m: 'user', uuid: 'uA' }])
      const rows = await sidecarRows(info.id)
      // #2: dispatched prefix advanced to enqueue-attempted BEFORE dispatch; the
      // stranded tail keeps drained-to-pending (so a re-replay targets only it).
      expect(lastState(rows, 'c1')).toBe('enqueue-attempted')
      expect(lastState(rows, 'uA')).toBe('enqueue-attempted')
      expect(lastState(rows, 'uB')).toBe('drained-to-pending')
      // Second replay with resolution fixed: ONLY uB dispatches (no double-dispatch
      // of the already-advanced c1/uA).
      resolveSpy.mockImplementation(async () => undefined)
      const rec2 = recordSeq()
      try {
        await internals().replayDrained(info.id)
      } finally {
        rec2.restore()
        resolveSpy.mockRestore()
      }
      expect(rec2.seq).toEqual([{ m: 'user', uuid: 'uB' }])
    })

    it('#3: a failed drain commit restores all three live homes (no input lost)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const s = live(info.id)
      await sm.send(info.id, 'first')
      emitAssistant('A1', 'reply')
      const queued = (await sm.send(info.id, 'queued user') as { uuid: string }).uuid
      await (sm as unknown as { seedCompactSummary(id: string, summary: string, handoff: boolean): Promise<void> })
        .seedCompactSummary(info.id, 'summary', false)
      const handle = s.handle as ClaudeSessionHandle
      handle.enqueueSupplement = () => true
      const supp = (await sm.send(info.id, 'pivot') as { uuid: string }).uuid
      handle.drainSupplements = () => [{ uuid: supp }]
      const depthBefore = s.handle.queueDepth
      expect(depthBefore).toBeGreaterThan(0)
      // Fail the durable drain commit once.
      const drainSpy = vi.spyOn(TranscriptWriter.prototype, 'drainToPending').mockRejectedValueOnce(new Error('disk full'))
      try {
        await expect(sm.quiesceAndRebuild(info.id, { preserveQueued: true })).rejects.toThrow('disk full')
      } finally {
        drainSpy.mockRestore()
      }
      // All three homes restored; session still live (quiesce aborted).
      expect(internals().writerFor(info.id).queuedCount).toBe(1)
      expect(s.handle.queueDepth).toBeGreaterThanOrEqual(depthBefore)
      expect(s.steeredInFlight.has(supp)).toBe(true)
      expect(sm.get(info.id).running).toBe(true)
      void queued
    })

    it('#5: a replayed user turn AND supplement are withdrawable by Stop (promptUuids backfill)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const s = live(info.id)
      const first = (await sm.send(info.id, 'first') as { uuid: string }).uuid
      emitAssistant('A1', 'reply')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 2)).toBe(true)
      await (sm as unknown as { seedCompactSummary(id: string, summary: string, handoff: boolean): Promise<void> })
        .seedCompactSummary(info.id, 'summary', false)
      const queued = (await sm.send(info.id, 'dependent user') as { uuid: string }).uuid
      const handle = s.handle as ClaudeSessionHandle
      handle.enqueueSupplement = () => true
      const supp = (await sm.send(info.id, 'pivot') as { uuid: string }).uuid
      handle.drainSupplements = () => [{ uuid: supp }]
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: first, parent_tool_use_id: null, message: { role: 'user', content: 'first' } }),
        asst('A1', 'reply'),
      ])
      await arm(info.id)
      await sm.quiesceAndRebuild(info.id, { preserveQueued: true })
      // After replay the control seed is consumed (spawn waiter); the queued user
      // + supplement sit unconsumed in the host queue. Both must be withdrawable.
      const frames: Array<{ kind?: string; uuids?: string[] }> = []
      const sub = sm.subscribeMessageStatus(info.id)
      void (async () => { for await (const f of sub!.iterable) frames.push(f as { kind?: string; uuids?: string[] }) })()
      await sm.interrupt(info.id, { cancelQueued: true })
      expect(await waitFor(() => frames.some((f) => f.kind === 'messages-withdrawn'))).toBe(true)
      const w = frames.find((f) => f.kind === 'messages-withdrawn')!
      expect(w.uuids).toContain(queued)
      expect(w.uuids).toContain(supp)
      sub!.unsubscribe()
    })

    it('#7: a forced rebuild is honored against an in-flight PASSIVE reconcile (dedup race)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      emitAssistant('A', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      writeJsonl(info.id, [asst('A', 'first')])
      await arm(info.id)
      // Start a passive reconcile (registers an in-flight promise), then request a
      // forced one synchronously — it must NOT consume the passive append-only result.
      const passive = internals().ensureTranscriptReconciled(info.id)
      const forced = await internals().ensureTranscriptReconciled(info.id, { forcePendingRebuild: true })
      await passive
      expect(forced.store.generation).toBeGreaterThan(0)
      expect(readPendingRebuilds(await sidecarRows(info.id))).toEqual([])
    })

    it('#8: dispatch ledger stays bounded to the unconsumed set (dropped on consumption + withdrawal)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const s = live(info.id)
      await sm.send(info.id, 'first') // idle → consumed synchronously → dropped
      expect(s.dispatchLedger!.size).toBe(0)
      emitAssistant('A1', 'reply')
      const q = (await sm.send(info.id, 'queued') as { uuid: string }).uuid // mid-turn → unconsumed
      expect(s.dispatchLedger!.size).toBe(1)
      expect(s.dispatchLedger!.has(q)).toBe(true)
      await sm.interrupt(info.id, { cancelQueued: true }) // withdrawn → dropped
      expect(s.dispatchLedger!.has(q)).toBe(false)
      expect(s.dispatchLedger!.size).toBe(0)
    })

    it('RF5 (final review #3): a second drain keeps a replayed entry’s ORIGINAL ordinal + PUBLIC payload; a new send sorts AFTER it', async () => {
      const { info } = await seedTurn()
      const publicPayload = filePayload('u1')
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'c1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('c1') },
        { operationId: 'u1', dispatchOrdinal: 5, kind: 'user', payload: publicPayload },
      ])
      // Attachment re-resolution succeeds with a DISTINCT resolved form — the
      // re-registered ledger must keep the PUBLIC payload, not this provider form.
      const resolvedForm = { ...publicPayload, resolvedProviderForm: true }
      const resolveSpy = vi.spyOn(internals(), 'recoveredProviderPayload').mockImplementation(async (_id, payload) => {
        if ((payload as { uuid?: string }).uuid === 'u1') return resolvedForm
        return undefined
      })
      await sm.unload(info.id)
      try {
        await sm.resume(info.id)
      } finally {
        resolveSpy.mockRestore()
      }
      // c1 was consumed by the spawn waiter; u1 sits unconsumed in the host queue.
      const s = live(info.id)
      expect(s.handle.queueDepth).toBeGreaterThan(0)
      const entry = s.dispatchLedger!.get('u1')
      expect(entry).toMatchObject({ kind: 'user', dispatchOrdinal: 5 })
      // The attachment file block survives as a file block (public form), not
      // the resolved provider form — a re-materialization renders the chip.
      expect(entry!.payload).toEqual(publicPayload)
      // Counter reseed: a fresh send allocates ABOVE the replayed max (5).
      const fresh = (await sm.send(info.id, 'fresh') as { uuid: string }).uuid
      const freshEntry = s.dispatchLedger!.get(fresh)
      expect(freshEntry!.dispatchOrdinal).toBeGreaterThan(5)
      // SECOND drain while u1 is still unconsumed: the replayed entry keeps its
      // original ordinal and the new send sorts AFTER it (no RF5 inversion).
      const ops = await internals().drainInputQueue(s)
      expect(ops.map((o) => o.operationId)).toEqual(['u1', fresh])
      expect(ops[0].dispatchOrdinal).toBe(5)
      expect(ops[0].payload).toEqual(publicPayload)
    })

    it('final review #3: a replayed control seed re-registers its ledger entry (kind control, original ordinal, public payload)', async () => {
      const { info } = await seedTurn()
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'cA', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('cA') },
        { operationId: 'cB', dispatchOrdinal: 2, kind: 'control', payload: controlPayload('cB') },
      ])
      await sm.unload(info.id)
      await sm.resume(info.id)
      const s = live(info.id)
      // cA consumed by the spawn waiter → its ledger entry dropped on consume;
      // cB still unconsumed in the host queue → re-registered for a second drain.
      expect(s.dispatchLedger!.has('cA')).toBe(false)
      expect(s.dispatchLedger!.get('cB')).toMatchObject({ kind: 'control', dispatchOrdinal: 2 })
      expect(s.dispatchLedger!.get('cB')!.payload).toEqual(controlPayload('cB'))
    })

    it('#10 edge: control-only drain replays via sendControlMessage', async () => {
      const { info } = await seedTurn()
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'c1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('c1') },
      ])
      await sm.unload(info.id)
      const { seq, restore } = recordSeq()
      try { await sm.resume(info.id) } finally { restore() }
      expect(seq).toEqual([{ m: 'control', uuid: 'c1' }])
    })

    it('#10 edge: supplement-only drain replays as a normal user turn', async () => {
      const { info } = await seedTurn()
      await internals().writerFor(info.id).drainToPending([
        { operationId: 's1', dispatchOrdinal: 1, kind: 'supplement', payload: userPayload('s1', 'pivot') },
      ])
      await sm.unload(info.id)
      const { seq, restore } = recordSeq()
      try { await sm.resume(info.id) } finally { restore() }
      expect(seq).toEqual([{ m: 'user', uuid: 's1' }])
    })

    it('#10 edge: empty queue — auto-rebuild still commits, replay no-ops', async () => {
      const { info } = await seedTurn()
      await arm(info.id)
      const r = await sm.quiesceAndRebuild(info.id, { preserveQueued: true })
      expect(r.degraded).toBe(false)
      expect(r.generation).toBeGreaterThan(0)
      expect(sm.get(info.id).running).toBe(true)
    })

    it('#10 edge: capability refusal mid-drain restores + replays the preserved rows', async () => {
      const { info } = await seedTurn()
      await internals().writerFor(info.id).drainToPending([
        { operationId: 'c1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('c1') },
        { operationId: 'u1', dispatchOrdinal: 2, kind: 'user', payload: userPayload('u1') },
      ])
      await arm(info.id)
      // Pre-check passes, then an incapable tab attaches mid-quiesce → the forced
      // reconcile's capability gate refuses → abortRebuild('cancelled') + resume.
      const capSpy = vi.spyOn(internals().subscriptionHub, 'allSubscribersCapable').mockReturnValueOnce(true).mockReturnValue(false)
      const { seq, restore } = recordSeq()
      try {
        await expect(sm.quiesceAndRebuild(info.id, { preserveQueued: true })).rejects.toMatchObject({ status: 409 })
      } finally {
        capSpy.mockRestore()
        restore()
      }
      expect(seq).toEqual([{ m: 'control', uuid: 'c1' }, { m: 'user', uuid: 'u1' }])
      expect(sm.get(info.id).running).toBe(true)
    })

    it('#12: durable admission gate is a safe no-op without a configured store dir', async () => {
      const sm2 = new SessionManager({})
      try {
        // Holder absent + no store dir → no durable sidecar can exist → no throw.
        await expect((sm2 as unknown as { assertRebuildAdmissionDurable(id: string): Promise<void> }).assertRebuildAdmissionDurable('unknown-id')).resolves.toBeUndefined()
      } finally {
        await sm2.shutdown()
      }
    })
  })

  describe('rebuild-waiting status + deferRebuild (spec §8.1, Task 6)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const live = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const internals = () => sm as unknown as {
      setRebuildAdmissionPending(id: string, on: boolean): void
      canAutoFire(id: string): boolean
      rebuildDeferred: Set<string>
    }
    const pendingOp = (operationId: string, uuid: string): PendingOperation => ({
      operationId,
      entry: {
        occurrenceId: `occ-${uuid}`,
        msg: { type: 'assistant', uuid, parent_tool_use_id: null, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text: 'pending' }] } },
        source: 'provider', aliases: [], evicted: false,
      },
    })
    const arm = (id: string, operationId = 'op-1', uuid = 'R') =>
      sm.beginTranscriptRebuild(id, pendingOp(operationId, uuid))
    const sidecarRows = (id: string) => new TranscriptSidecar(dir, id).load()
    const stubExecutor = () =>
      vi.spyOn(sm, 'quiesceAndRebuild').mockResolvedValue({ generation: 1, headSeq: 0, degraded: false })
    /** Attach a capable subscriber and collect every primary-queue frame. */
    const captureFrames = (id: string) => {
      const sub = sm.subscribe(id, { orderedRebase: true })
      const frames: Array<{ kind?: string; blockers?: string[]; pendingOperationCount?: number }> = []
      void (async () => { for await (const f of sub.iterable) frames.push(f as { kind?: string }) })()
      return { frames, sub }
    }
    const waitingFrames = (frames: Array<{ kind?: string; blockers?: string[]; pendingOperationCount?: number }>) =>
      frames.filter((f) => f.kind === 'rebuild-waiting')
    const seedBackground = (s: Session, taskId = 't1', taskType: 'subagent' | 'shell' = 'subagent') => {
      s.tasks.set(taskId, { taskId, description: 'bg', status: 'running', taskType, isBackgrounded: true, updatedAt: Date.now() } as TaskRecordUi)
    }

    it('a pending rebuild blocked by a running background task emits rebuild-waiting {blockers:[background-task], pendingOperationCount}', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const { frames, sub } = captureFrames(info.id)
      const exec = stubExecutor()
      await arm(info.id)
      seedBackground(live(info.id))
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()
      const waiting = waitingFrames(frames)
      expect(waiting.length).toBeGreaterThanOrEqual(1)
      expect(waiting.at(-1)).toMatchObject({ kind: 'rebuild-waiting', sessionId: info.id, blockers: ['background-task'], pendingOperationCount: 1 })
      sub.unsubscribe()
    })

    it('reports every active blocker (turn + background + plugin + client-upgrade)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const { frames, sub } = captureFrames(info.id)
      stubExecutor()
      await arm(info.id)
      const s = live(info.id)
      s.pendingTurns = 1
      seedBackground(s)
      sm.setPluginInvocationProbe((id) => id === info.id)
      const incapable = sm.subscribe(info.id, { orderedRebase: false })
      sm.schedulePendingRebuilds(info.id)
      await tick()
      const blockers = waitingFrames(frames).at(-1)!.blockers!
      expect(blockers).toEqual(expect.arrayContaining(['turn', 'background-task', 'plugin-invocation', 'client-upgrade']))
      incapable.unsubscribe()
      sm.setPluginInvocationProbe(() => false)
      sub.unsubscribe()
    })

    it('the waiting status clears (empty blockers) when the blocker settles and the rebuild fires', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const { frames, sub } = captureFrames(info.id)
      const exec = stubExecutor()
      await arm(info.id)
      seedBackground(live(info.id), 't1')
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(waitingFrames(frames).at(-1)!.blockers).toEqual(['background-task'])
      // The background task completes → terminal hook re-evaluates → fires + clears.
      mockHandles[0].emit({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed', tool_use_id: 'tu1' })
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
      await tick()
      expect(waitingFrames(frames).at(-1)).toMatchObject({ blockers: [], pendingOperationCount: 0 })
      sub.unsubscribe()
    })

    it('a blocked rebuild with NO subscriber still auto-fires when quiesced (no waiting frame spam)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      await arm(info.id)
      seedBackground(live(info.id), 't1')
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()
      mockHandles[0].emit({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed', tool_use_id: 'tu1' })
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('deferRebuild restores admission, retains the durable payload, and pauses auto-scheduling', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const { frames, sub } = captureFrames(info.id)
      const exec = stubExecutor()
      await arm(info.id)
      seedBackground(live(info.id))
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(waitingFrames(frames).length).toBeGreaterThanOrEqual(1)
      // Defer: admission restored, payload retained, waiting cleared.
      const res = await sm.deferRebuild(info.id)
      expect(res).toMatchObject({ deferred: true, pendingOperationCount: 1 })
      await expect(sm.send(info.id, 'works again')).resolves.toMatchObject({ uuid: expect.any(String) })
      expect(readPendingRebuilds(await sidecarRows(info.id))).toHaveLength(1)
      await tick()
      expect(waitingFrames(frames).at(-1)).toMatchObject({ blockers: [] })
      // Auto-scheduling paused: even with the flag re-armed, canAutoFire respects the defer.
      internals().setRebuildAdmissionPending(info.id, true)
      expect(internals().canAutoFire(info.id)).toBe(false)
      sm.schedulePendingRebuilds(info.id)
      await tick()
      expect(exec).not.toHaveBeenCalled()
      sub.unsubscribe()
    })

    it('deferRebuild is an idempotent no-op when nothing is pending', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const res = await sm.deferRebuild(info.id)
      expect(res).toMatchObject({ deferred: false, pendingOperationCount: 0 })
      expect(internals().rebuildDeferred.has(info.id)).toBe(false)
    })

    it('the defer pause survives the holder lifecycle: resume re-arm keeps admission OPEN and does not auto-fire', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      emitAssistantLocal(info.id, 'A', 'first')
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 1)).toBe(true)
      writeJsonlLocal(info.id, [asstLocal('A', 'first')])
      await arm(info.id)
      await sm.deferRebuild(info.id)
      await sm.unload(info.id) // holder/writer dropped; durable pending survives
      await sm.resume(info.id) // fresh reconcile re-arms — but honors the defer
      await tick()
      // Admission stayed open (the user chose to keep working); no auto-fire.
      await expect(sm.send(info.id, 'still open')).resolves.toMatchObject({ uuid: expect.any(String) })
      expect(exec).not.toHaveBeenCalled()
      expect(readPendingRebuilds(await sidecarRows(info.id))).toHaveLength(1)
    })

    it('a new anomaly resumes auto-scheduling after a defer', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      await arm(info.id)
      await sm.deferRebuild(info.id)
      expect(internals().rebuildDeferred.has(info.id)).toBe(true)
      // A fresh anomaly arms a new pending op and clears the defer pause.
      await arm(info.id, 'op-2', 'R2')
      expect(internals().rebuildDeferred.has(info.id)).toBe(false)
      sm.schedulePendingRebuilds(info.id)
      expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
    })

    it('an explicit Retry resumes auto-scheduling after a defer', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      await sm.deferRebuild(info.id)
      expect(internals().rebuildDeferred.has(info.id)).toBe(true)
      const exec = stubExecutor()
      await sm.retryTranscriptReconcile(info.id)
      expect(internals().rebuildDeferred.has(info.id)).toBe(false)
      expect(exec).toHaveBeenCalledTimes(1)
    })

    it('PRODUCTION PATH: a plugin invocation SETTLE auto-fires the pending rebuild without an explicit scheduler call (carried T4 ruling)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const exec = stubExecutor()
      const apmStore = new AppPluginStore({ stateDir: dir })
      const apm = new AppPluginManager({ store: apmStore, stateDir: dir, hostVersion: '0.6.0', hostNodeMajor: 20, sm })
      try {
        const pluginDir = buildHangPlugin(dir, 'com.example.settle')
        await apm.install({ type: 'local', path: pluginDir })
        await apm.enable('com.example.settle')
        sm.setPluginInvocationProbe((id) => apm.hasInFlightInvocation(id))
        await arm(info.id)
        const pending = apm.executeCommand({
          pluginId: 'com.example.settle',
          commandId: 'com.example.settle.run',
          context: { source: 'session', sessionId: info.id, commandId: 'com.example.settle.run', invokedAt: Date.now() } as never,
        }).catch(() => {})
        expect(await waitFor(() => apm.hasInFlightInvocation(info.id))).toBe(true)
        sm.schedulePendingRebuilds(info.id)
        await tick()
        expect(exec).not.toHaveBeenCalled() // accepted plugin work blocks
        // Cancel the invocation → it SETTLES → the finally hook re-evaluates the
        // scheduler. NO explicit schedulePendingRebuilds call here — the hook fires it.
        await apm.disable('com.example.settle')
        await pending
        expect(await waitFor(() => exec.mock.calls.some((c) => c[0] === info.id))).toBe(true)
      } finally {
        await apm.shutdown().catch(() => {})
      }
    }, 20_000)

    // Local frame/jsonl helpers (this describe does not share the T3/T5 closures).
    function emitAssistantLocal(id: string, uuid: string, text: string) {
      const idx = mockHandles.findIndex((h) => (h.options.sessionId as string) === id)
      mockHandles[idx === -1 ? 0 : idx].emit({
        type: 'assistant', uuid, parent_tool_use_id: null,
        message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    function asstLocal(uuid: string, text: string) {
      return JSON.stringify({ type: 'assistant', uuid, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    }
    function writeJsonlLocal(sessionId: string, lines: string[]) {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
  })

  describe('auto-rebuild end-to-end integration (spec §8.1/§9, Task 6)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const live = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant', uuid, parent_tool_use_id: null,
        message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    const asst = (uuid: string, text: string) =>
      JSON.stringify({ type: 'assistant', uuid, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    const userLine = (uuid: string, text: string) =>
      JSON.stringify({ type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content: text } })
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
    const rebuildPendingRows = async (id: string) =>
      (await new TranscriptSidecar(dir, id).load()).filter((r) => r.kind === 'rebuild-pending')
    const controlPayload = (uuid: string) =>
      ({ type: 'user', uuid, parent_tool_use_id: null, session_id: 'x', isSynthetic: true, isCompactSummary: true, shouldQuery: false, message: { role: 'user', content: 'summary' } })

    /** Seed turn 1 (P1,A1,empty bookend r0) then turn 2's root prompt P2. The
     *  provider log carries ONLY user/assistant frames (the SDK never writes
     *  result frames to it); the held-back real result r1 reaches the canonical
     *  compose through the result-frame sidecar the pump records on arrival. The
     *  live store holds [P1,A1,r0,P2]; r1 arrives late and is suppressed. */
    const seedIncident = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const p1 = (await sm.send(info.id, 'first') as { uuid: string }).uuid
      emitAssistant('A1', 'first reply')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r0', num_turns: 0, result: '' })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const p2 = (await sm.send(info.id, 'second') as { uuid: string }).uuid // turn 2 root (idle hand-off)
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 4)).toBe(true)
      writeJsonl(info.id, [userLine(p1, 'first'), asst('A1', 'first reply'), userLine(p2, 'second')])
      return { info, p1, p2 }
    }
    const emitLateResult = () =>
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'first turn answer' })

    it('live incident-shape anomaly → auto REBUILD_REQUIRED → quiesce → rebuild → transcript-rebased envelope → resume replay', async () => {
      const { info } = await seedIncident()
      // A capable browser subscriber attached (the auto-fire capability gate reads
      // allSubscribersCapable). Its queue ends at the rebuild's teardown unload.
      const sub = sm.subscribe(info.id, { orderedRebase: true })
      // Call-through spy on the executor: the AUTO scheduler still fires it (the
      // real chain runs), but we capture its promise so the assertions wait for the
      // durable commit + resume to fully settle (no fsync race).
      const realExec = sm.quiesceAndRebuild.bind(sm)
      let execPromise: Promise<{ generation: number; headSeq: number; degraded: boolean }> | undefined
      vi.spyOn(sm, 'quiesceAndRebuild').mockImplementation((id, opts) => {
        execPromise = realExec(id, opts)
        return execPromise
      })
      // A preserved control input in the durable drained bucket (a prior drain):
      // the auto rebuild's resume must replay it (the resume-replay leg).
      const writer = (sm as unknown as { writerFor(id: string): { drainToPending(ops: unknown[]): Promise<void> } }).writerFor(info.id)
      await writer.drainToPending([{ operationId: 'seed-1', dispatchOrdinal: 1, kind: 'control', payload: controlPayload('seed-1') }])

      // The REAL turn-1 result arrives late — its turn terminal (after A1) precedes
      // the published P2: a genuine chronology anomaly. Detection arms pending
      // durably and suppresses the frame; the pump still settles the turn on the
      // result, so the session reaches idle and the auto-scheduler fires.
      emitLateResult()
      expect(await waitFor(async () => (await rebuildPendingRows(info.id)).length === 1)).toBe(true)
      // Admission closed: the next send is refused REBUILD_REQUIRED.
      await expect(sm.send(info.id, 'blocked')).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      // r1 was NOT head-appended (suppressed).
      expect(live(info.id).history.some((m) => (m as { uuid?: string }).uuid === 'r1')).toBe(false)

      // Auto quiesce → rebuild → resume, with NO explicit Retry. Await the executor
      // the scheduler fired so the durable generation commit + resume are settled.
      expect(await waitFor(() => execPromise !== undefined)).toBe(true)
      const res = await execPromise!
      expect(res.degraded).toBe(false)
      expect(res.generation).toBeGreaterThan(0)
      expect(sm.get(info.id).running).toBe(true)

      // RF2: the rebuilt projection INCLUDES the anomalous payload (not merely
      // admission reopened) — r1 present include-once with its full result text.
      const win = await sm.getTranscriptWindow(info.id)
      const r1Rows = win.messages.filter((m) => (m.msg as { uuid?: string }).uuid === 'r1')
      expect(r1Rows).toHaveLength(1)
      expect((r1Rows[0].msg as { result?: string }).result).toBe('first turn answer')
      expect(win.generation).toBe(res.generation)
      // Admission reopened after the committed generation; pending rows superseded.
      await expect(sm.send(info.id, 'after rebuild')).resolves.toMatchObject({ uuid: expect.any(String) })
      expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toHaveLength(0)

      // The ordered rebuild published a new generation carrying the rebase record
      // (the transcript-rebased envelope's durable source). The AUTO path quiesces
      // via teardown (unload ends the old subscriber queues BEFORE publication), so
      // the envelope is not pushed to the ended old queues — clients re-anchor to the
      // new generation via the attached handshake after resume (Task 5 ruling #1).
      // The envelope-before-new-frames FIFO itself is pinned by the in-place
      // publication tests (spec §8.3). Here we verify the rebase generation record.
      const holder = (sm as unknown as { transcriptStores: Map<string, { generationHistory?: Array<{ generation: number; reason: string }> }> }).transcriptStores.get(info.id)!
      expect(holder.generationHistory).toEqual(expect.arrayContaining([expect.objectContaining({ generation: win.generation, reason: 'ordered-rebuild' })]))
      // The preserved control input replayed on resume: its durable state advanced
      // past drained-to-pending to enqueue-attempted (replayDrained's advance).
      const rows = await new TranscriptSidecar(dir, info.id).load()
      const seedState = rows.filter((r) => r.operationId === 'seed-1' && r.state !== undefined).at(-1)?.state
      expect(seedState).toBe('enqueue-attempted')
      sub.unsubscribe()
    })

    it('crash after rebuild-pending persist, before the rebuild: restart recovers the payload and resumes the rebuild EXACTLY once', async () => {
      // Isolate the live auto-scheduler so the pending payload survives on the
      // FIRST manager (the crash happens before any rebuild commits).
      vi.spyOn(sm, 'schedulePendingRebuilds').mockImplementation(() => {})
      const { info } = await seedIncident()
      emitLateResult()
      expect(await waitFor(async () => (await rebuildPendingRows(info.id)).length === 1)).toBe(true)
      expect(sm.transcriptHead(info.id)?.generation).toBe(0) // no rebuild yet
      // The process dies: drop all in-memory state and bring up a FRESH manager
      // over the same store (no in-memory carryover — only the durable sidecar).
      await sm.unload(info.id)
      const sm2 = new SessionManager({ store })
      // Call-through spy: count fires AND capture the promise so the assertions
      // wait for the durable commit + resume to settle (no fsync race).
      const realExec2 = sm2.quiesceAndRebuild.bind(sm2)
      let exec2Promise: Promise<{ generation: number; headSeq: number; degraded: boolean }> | undefined
      const exec2 = vi.spyOn(sm2, 'quiesceAndRebuild').mockImplementation((id, opts) => {
        exec2Promise = realExec2(id, opts)
        return exec2Promise
      })
      try {
        await sm2.resume(info.id)
        // Recovery re-arms admission from the durable payload; the post-resume hook
        // auto-fires the rebuild — exactly once (the run guard prevents loops).
        expect(await waitFor(() => exec2.mock.calls.length >= 1)).toBe(true)
        const res = await exec2Promise!
        expect(res.degraded).toBe(false)
        await tick()
        expect(exec2).toHaveBeenCalledTimes(1)
        expect(exec2.mock.calls[0][1]).toEqual({ preserveQueued: true })
        expect(sm2.get(info.id).running).toBe(true)
        // RF2: the recovered payload entered the rebuilt projection include-once.
        const win = await sm2.getTranscriptWindow(info.id)
        const r1Rows = win.messages.filter((m) => (m.msg as { uuid?: string }).uuid === 'r1')
        expect(r1Rows).toHaveLength(1)
        expect((r1Rows[0].msg as { result?: string }).result).toBe('first turn answer')
        // Admission reopened; the durable pending rows are superseded.
        await expect(sm2.send(info.id, 'recovered')).resolves.toMatchObject({ uuid: expect.any(String) })
        expect(readPendingRebuilds(await new TranscriptSidecar(dir, info.id).load())).toHaveLength(0)
      } finally {
        await sm2.shutdown()
      }
    })
  })

  describe('shared rebuild run guard (final review Important #1/#2)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })

    const live = (id: string): Session =>
      (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!
    const internals = () => sm as unknown as {
      drainInputQueue(s: Session): Promise<Array<{ operationId: string; dispatchOrdinal: number; payload: unknown }>>
      setRebuildAdmissionPending(id: string, on: boolean): void
      rebuildDeferred: Set<string>
      transcriptStores: Map<string, { generationHistory?: Array<{ generation: number; reason: string }> }>
    }
    const asst = (uuid: string, text: string) =>
      JSON.stringify({ type: 'assistant', uuid, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } })
    const writeJsonl = (sessionId: string, lines: string[]) => {
      const p = join(dir, 'projects', encodeCwd(TEST_CWD), `${sessionId}.jsonl`)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, lines.join('\n') + '\n')
    }
    const arm = (id: string) =>
      sm.beginTranscriptRebuild(id, {
        operationId: 'op-1',
        entry: { occurrenceId: 'occ-R', msg: { type: 'assistant', uuid: 'R', parent_tool_use_id: null, message: { id: 'mR', role: 'assistant', content: [{ type: 'text', text: 'pending' }] } }, source: 'provider', aliases: [], evicted: false },
      })
    /** A live, quiesced (turn-settled) session with a matching provider log, a
     *  capable subscriber, and an armed rebuild-pending operation — ready for
     *  the auto-scheduler. The subscriber attaches BEFORE the arm: the attach
     *  hook re-evaluates the scheduler, and an armed-then-attached order would
     *  auto-fire before the test's own entry-point call. */
    const seedQuiesced = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      const first = (await sm.send(info.id, 'first') as { uuid: string }).uuid
      mockHandles[0].emit({ type: 'assistant', uuid: 'A1', parent_tool_use_id: null, message: { id: 'mA1', role: 'assistant', content: [{ type: 'text', text: 'reply' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'answer' })
      expect(await waitFor(() => live(info.id).pendingTurns === 0 && live(info.id).turnActive !== true)).toBe(true)
      writeJsonl(info.id, [
        JSON.stringify({ type: 'user', uuid: first, parent_tool_use_id: null, message: { role: 'user', content: 'first' } }),
        asst('A1', 'reply'),
      ])
      sm.subscribe(info.id, { orderedRebase: true })
      await arm(info.id)
      return info
    }

    it('Retry while an auto run is in flight is refused 409 — single executor, single generation batch', async () => {
      const info = await seedQuiesced()
      // Hold the REAL auto executor mid-quiesce at its drain await (first call
      // only — a refused Retry must never reach the executor at all).
      const realDrain = internals().drainInputQueue.bind(sm)
      let entered!: () => void
      const gateEntered = new Promise<void>((r) => { entered = r })
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      let firstDrain = true
      const drainSpy = vi.spyOn(internals(), 'drainInputQueue').mockImplementation(async (s) => {
        if (firstDrain) { firstDrain = false; entered(); await gate }
        return realDrain(s)
      })
      const realExec = sm.quiesceAndRebuild.bind(sm)
      const execPromises: Array<Promise<{ generation: number; headSeq: number; degraded: boolean }>> = []
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockImplementation((id, opts) => {
        const p = realExec(id, opts)
        execPromises.push(p)
        return p
      })
      try {
        sm.schedulePendingRebuilds(info.id)
        await gateEntered // the auto run is now parked inside its drain
        await expect(sm.retryTranscriptReconcile(info.id)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
        sm.schedulePendingRebuilds(info.id) // the auto entry must not double-fire either
        await tick()
        expect(exec).toHaveBeenCalledTimes(1)
        release()
        const res = await execPromises[0]
        expect(res.degraded).toBe(false)
        // Exactly ONE ordered-rebuild generation batch — no parallel executor.
        const holder = internals().transcriptStores.get(info.id)!
        expect(holder.generationHistory?.filter((g) => g.reason === 'ordered-rebuild')).toHaveLength(1)
      } finally {
        release()
        await Promise.allSettled(execPromises)
        drainSpy.mockRestore()
        exec.mockRestore()
      }
    })

    it('the auto-scheduler does not fire while a Retry run is in flight', async () => {
      const info = await seedQuiesced()
      // Hold the REAL Retry executor mid-quiesce at its cancelQueued interrupt.
      const realInterrupt = sm.interrupt.bind(sm)
      let entered!: () => void
      const gateEntered = new Promise<void>((r) => { entered = r })
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      let firstInterrupt = true
      const intSpy = vi.spyOn(sm, 'interrupt').mockImplementation(async (id, opts) => {
        if (firstInterrupt) { firstInterrupt = false; entered(); await gate }
        return realInterrupt(id, opts)
      })
      const exec = vi.spyOn(sm, 'quiesceAndRebuild') // call-through: count real fires
      const retryP = sm.retryTranscriptReconcile(info.id)
      try {
        await gateEntered // the Retry run is now parked inside its interrupt
        sm.schedulePendingRebuilds(info.id)
        // Give the scheduler's async leg (durable reads) time to (not) fire.
        await waitFor(() => exec.mock.calls.length > 1, 300)
        expect(exec).toHaveBeenCalledTimes(1)
        release()
        const res = await retryP
        expect(res.degraded).toBe(false)
      } finally {
        release()
        intSpy.mockRestore()
        await retryP.catch(() => {})
        exec.mockRestore()
      }
    })

    it('deferRebuild while a run is in flight is refused 409; still pauses once the run settles', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      sm.subscribe(info.id, { orderedRebase: true })
      let resolveExec!: (v: { generation: number; headSeq: number; degraded: boolean }) => void
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockReturnValue(
        new Promise((r) => { resolveExec = r }) as never,
      )
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)
      expect(await waitFor(() => exec.mock.calls.length === 1)).toBe(true)
      // A pause the in-flight run would ignore is refused, not silently accepted.
      await expect(sm.deferRebuild(info.id)).rejects.toMatchObject({ status: 409, message: REBUILD_REQUIRED })
      expect(internals().rebuildDeferred.has(info.id)).toBe(false)
      resolveExec({ generation: 1, headSeq: 0, degraded: false })
      await tick() // let the run's finally release the shared guard
      const res = await sm.deferRebuild(info.id)
      expect(res).toMatchObject({ deferred: true, pendingOperationCount: 1 })
    })

    it('isRebuildPending is false for a clean idle session', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      expect(sm.isRebuildPending(info.id)).toBe(false)
    })

    it('isRebuildPending is true while admission is armed and while user-deferred', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await arm(info.id)
      expect(sm.isRebuildPending(info.id)).toBe(true) // holder-flag term
      await sm.deferRebuild(info.id) // abort('cancelled') clears the flag…
      expect(sm.isRebuildPending(info.id)).toBe(true) // …the defer term keeps it true
    })

    it('isRebuildPending is true while a run is in flight even with the holder flag cleared (teardown window)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      sm.subscribe(info.id, { orderedRebase: true })
      let resolveExec!: (v: { generation: number; headSeq: number; degraded: boolean }) => void
      const exec = vi.spyOn(sm, 'quiesceAndRebuild').mockReturnValue(
        new Promise((r) => { resolveExec = r }) as never,
      )
      await arm(info.id)
      sm.schedulePendingRebuilds(info.id)
      // Wait for the scheduler's async leg (durable reads) to reach the executor.
      expect(await waitFor(() => exec.mock.calls.length === 1)).toBe(true)
      // Teardown shape: the holder flag is gone mid-run, but the run guard holds.
      internals().setRebuildAdmissionPending(info.id, false)
      expect(sm.isRebuildPending(info.id)).toBe(true)
      resolveExec({ generation: 1, headSeq: 0, degraded: false })
      await tick()
      expect(sm.isRebuildPending(info.id)).toBe(false)
    })
  })

  describe('fork pre-seed spawn-marker recovery (spec §11)', () => {
    let prevConfigDir: string | undefined
    beforeEach(() => {
      prevConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    })
    const forkSeedStoreOf = (sm: SessionManager) =>
      (sm as unknown as { forkSeedStore: { save(id: string, s: unknown[]): Promise<void>; markSpawnStarted(id: string): Promise<void>; markTargetLogObserved(id: string): Promise<void>; load(id: string): Promise<{ spawnStarted: boolean; targetLogObserved: boolean } | null> } }).forkSeedStore
    const asst = (uuid: string) => ({ type: 'assistant', uuid, message: { id: `m${uuid}`, role: 'assistant', content: [{ type: 'text', text: uuid }] } })

    it('spawn never started + missing target log: reconcile falls back to the pre-seed snapshot', async () => {
      const forkId = `fork-snap-${randomUUID()}`
      await forkSeedStoreOf(sm).save(forkId, [asst('A'), asst('B')])
      // No provider JSONL for forkId (spawn never copied it).
      const win = await sm.getTranscriptWindow(forkId)
      expect(win.degraded).toBe(false)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).toEqual(['A', 'B'])
    })

    it('spawn started but target log never observed + missing log: source-lost (degraded)', async () => {
      const forkId = `fork-lost-${randomUUID()}`
      await forkSeedStoreOf(sm).save(forkId, [asst('A')])
      await forkSeedStoreOf(sm).markSpawnStarted(forkId)
      const win = await sm.getTranscriptWindow(forkId)
      expect(win.degraded).toBe(true)
    })

    it('target log observed then lost: source-lost (degraded), not snapshot fallback', async () => {
      const forkId = `fork-observed-${randomUUID()}`
      await forkSeedStoreOf(sm).save(forkId, [asst('A')])
      await forkSeedStoreOf(sm).markSpawnStarted(forkId)
      await forkSeedStoreOf(sm).markTargetLogObserved(forkId)
      const win = await sm.getTranscriptWindow(forkId)
      expect(win.degraded).toBe(true)
    })

    it('I1: createSideChat marks spawnStarted before spawn (spec §11 covers Side Chat)', async () => {
      const parent = await sm.create({ cwd: TEST_CWD })
      await sm.send(parent.id, 'hi')
      mockHandles[0].emit({ type: 'result' })
      await tick()
      const side = await sm.createSideChat(parent.id)
      const seed = await forkSeedStoreOf(sm).load(side.id)
      expect(seed?.spawnStarted).toBe(true)
    })

    it('I4: a real fork has spawnStarted:true durable (snapshot fallback is defensive-only)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'seed')
      mockHandles[0].emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      await tick()
      const forked = await sm.fork(info.id)
      const seed = await forkSeedStoreOf(sm).load(forked.id)
      expect(seed?.spawnStarted).toBe(true)
    })
  })
  describe('durable tombstoneEpoch (spec §8.3, Task 5 C1)', () => {
    it('tombstoneEpoch survives rehydrate monotonically (not reset to 0)', async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'evict me')
      mockHandles[0].emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.transcriptHead(info.id)?.headSeq === 3)).toBe(true)
      const win = await sm.getTranscriptWindow(info.id)
      const userUuid = (win.messages[0].msg as { uuid: string }).uuid
      await sm.evictTranscript(info.id, [userUuid])
      const epochBefore = sm.transcriptEpochs(info.id).tombstoneEpoch
      expect(epochBefore).toBeGreaterThan(0)
      // Wait for the durable tombstone row, then restart over the same state dir.
      expect(await waitFor(async () => (await new TranscriptSidecar(dir, info.id).load()).some((r) => r.evicted === true))).toBe(true)
      const store2 = new SessionStore({ stateDir: dir })
      await store2.load()
      const sm2 = new SessionManager({ store: store2 })
      try {
        await sm2.getTranscriptWindow(info.id)
        expect(sm2.transcriptEpochs(info.id).tombstoneEpoch).toBeGreaterThanOrEqual(epochBefore)
      } finally {
        await sm2.shutdown()
      }
    })
  })
  describe('transcript eviction + messages-evicted broadcast (Task 5 wiring)', () => {
    const emitAssistant = (uuid: string, text: string) => {
      mockHandles[0].emit({
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      })
    }

    /** Complete a turn so the seq space has: user prompt (seq 0), assistant
     *  reply (seq 1), result frame (seq 2). Returns the prompt's uuid. */
    const seedTurn = async () => {
      const info = await sm.create({ cwd: TEST_CWD })
      await sm.send(info.id, 'refuse me')
      emitAssistant('a1', 'refused leg')
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)
      await sm.getTranscriptWindow(info.id) // ensure reconcile completed
      const win = await sm.getTranscriptWindow(info.id)
      return { info, userUuid: win.messages[0].uuid as string }
    }

    const collectMsgStatus = (id: string): Array<Record<string, unknown>> => {
      const sub = sm.subscribeMessageStatus(id)
      if (!sub) throw new Error('no message-status channel')
      const frames: Array<Record<string, unknown>> = []
      void (async () => {
        for await (const f of sub.iterable) frames.push(f as unknown as Record<string, unknown>)
      })()
      return frames
    }

    const sessionOf = (id: string) => {
      const internals = sm as unknown as {
        sessions: Map<string, { dialogPending: Map<string, unknown> }>
      }
      const s = internals.sessions.get(id)
      if (!s) throw new Error('session not live')
      return s
    }

    it('broadcasts messages-evicted (seqs + generation) when the pump sees a refusal retraction', async () => {
      const { info, userUuid } = await seedTurn()

      const frames = collectMsgStatus(info.id)
      mockHandles[0].emit({
        type: 'system',
        subtype: 'model_refusal_fallback',
        retracted_message_uuids: [userUuid, 'uuid-never-seen'],
      })
      expect(await waitFor(() => frames.some((f) => f.kind === 'messages-evicted'))).toBe(true)
      const ev = frames.find((f) => f.kind === 'messages-evicted') as {
        seqs: number[]
        generation: number
      }
      // Unknown uuids contribute nothing; the tombstoned seq matches the
      // store, and the frame carries the store's generation.
      expect(ev.seqs).toEqual([0])
      expect(ev.generation).toBe(0)

      // The tombstone reached the window: seq 0 gone, later rows kept.
      const after = await sm.getTranscriptWindow(info.id)
      expect(after.messages.map((m) => m.seq)).not.toContain(0)
      expect(after.messages.map((m) => m.seq)).toEqual(expect.arrayContaining([1, 2]))
    })

    it('evicts on dialog resolution carrying retractedMessageUuids (any resolution path)', async () => {
      const { info, userUuid } = await seedTurn()
      const opts = mockHandles.at(-1)!.options as {
        onUserDialog?: (
          req: { dialogKind: string; payload: Record<string, unknown> },
          ctx: { signal: AbortSignal },
        ) => Promise<{ behavior: string; result?: unknown }>
      }
      const promise = opts.onUserDialog!(
        { dialogKind: 'refusal_fallback_prompt', payload: { retractedMessageUuids: [userUuid] } },
        { signal: new AbortController().signal },
      )
      const frames = collectMsgStatus(info.id)
      const s = sessionOf(info.id)
      const did = [...s.dialogPending.keys()][0]!
      sm.decideDialog(info.id, did, { behavior: 'completed', result: 'retry_fallback' })
      await promise

      expect(await waitFor(() => frames.some((f) => f.kind === 'messages-evicted'))).toBe(true)
      const ev = frames.find((f) => f.kind === 'messages-evicted') as { seqs: number[] }
      expect(ev.seqs).toEqual([0])
    })

    it('evictTranscript reconciles a COLD store before tombstoning (reconcile-first)', async () => {
      const { info, userUuid } = await seedTurn()

      // Simulate a restart: a fresh manager over the same state dir. The
      // session is persisted but never loaded — its seq store is cold, and
      // eviction keyed by uuid would silently miss against a half-empty
      // index. Reconcile-first must rebuild the index from the sidecar,
      // then tombstone the right seq.
      await sm.shutdown()
      const store2 = new SessionStore({ stateDir: dir })
      await store2.load()
      const sm2 = new SessionManager({ store: store2 })
      try {
        expect(await sm2.evictTranscript(info.id, [userUuid])).toEqual([0])
        const win = await sm2.getTranscriptWindow(info.id)
        expect(win.messages.map((m) => m.seq)).toEqual([1, 2])
        expect(win.totalCount).toBe(2)
      } finally {
        await sm2.shutdown()
      }
    })
  })

  describe('transcript writer drain on teardown (R1)', () => {
    /** A live session with one completed turn whose SECOND dispatch-state
     *  commit (enqueue-attempted) is latched INSIDE the sidecar's appendBatch,
     *  before the original runs. The latch holds that writer commit pending
     *  across teardown so the drain-vs-close race is deterministic — no sleeps
     *  or timing luck. The holder has already resolved to THIS sidecar when the
     *  latch engages, so the batch is bound to the sidecar teardown closes. */
    async function latchedFinalCommit() {
      const info = await sm.create({ cwd: TEST_CWD })
      const internals = sm as unknown as {
        getOrCreateTranscript(id: string): { sidecar: TranscriptSidecar }
        transcriptStores: Map<string, { sidecar: TranscriptSidecar }>
      }
      // Install the latch BEFORE send so it intercepts the dispatch-state
      // commits (send yields, letting them run to completion otherwise).
      const sidecar = internals.getOrCreateTranscript(info.id).sidecar
      const orig = sidecar.appendBatch.bind(sidecar)
      let calls = 0
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      vi.spyOn(sidecar, 'appendBatch').mockImplementation(async (rows, commit) => {
        calls += 1
        if (calls === 2) await gate
        return orig(rows, commit)
      })
      await sm.send(info.id, 'final turn')
      // Wait until the second commit has reached appendBatch (parked before the
      // closed guard); the first input batch already landed.
      expect(await waitFor(() => calls >= 2)).toBe(true)
      mockHandles[0].emit({
        type: 'assistant', uuid: 'a1', parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)
      return { info, sidecar, internals, release: () => release() }
    }

    it('a pending dispatch-state commit survives teardown instead of hitting the closed guard', async () => {
      const { info, sidecar, release } = await latchedFinalCommit()
      // The first input batch (enqueue-not-attempted) is durable; remember its
      // operationId so the second batch can be matched to the same prompt.
      const before = await sidecar.load()
      const firstInput = before.find((r) => (r as { state?: string }).state === 'enqueue-not-attempted') as { operationId?: string } | undefined
      expect(firstInput?.operationId).toBeTruthy()

      const shutting = sm.shutdown()
      // The writer drain parks BEFORE the holder drop, so let teardown reach it
      // (a few microtask turns) then release the latched commit. With the drain
      // it submits to the still-live sidecar and close() flushes it; without the
      // drain, close() set `closed` first and appendBatch's guard drops the batch.
      for (let i = 0; i < 10; i++) await tick()
      release()
      await shutting

      // Cold load: the enqueue-attempted batch AND its commit record must be on
      // disk.
      const rows = await new TranscriptSidecar(dir, info.id).load()
      const attempted = rows.find((r) => (r as { state?: string }).state === 'enqueue-attempted') as { batchId?: string; operationId?: string } | undefined
      expect(attempted?.operationId).toBe(firstInput!.operationId)
      const commit = rows.find((r) =>
        (r as { commit?: boolean }).commit === true
        && (r as { batchId?: string }).batchId === attempted!.batchId)
      expect(commit).toBeTruthy()
    })

    it('a pending writer commit does not re-create the sidecar and truncate the landed v1 suffix', async () => {
      const internals = sm as unknown as {
        getOrCreateTranscript(id: string): { sidecar: TranscriptSidecar }
        transcriptWriters: Map<string, { deps: { appendBatch: (rows: object[], commit: object) => Promise<void> } }>
      }
      const info = await sm.create({ cwd: TEST_CWD })
      internals.getOrCreateTranscript(info.id)
      const seqRows = async () => {
        const rows = await new TranscriptSidecar(dir, info.id).load()
        return rows.filter((r) => typeof (r as { seq?: unknown }).seq === 'number').map((r) => (r as { seq: number }).seq)
      }
      // Turn 1 fully durable: a committed input batch + the v1 suffix (user /
      // assistant / result rows, seq 0,1,2) on disk.
      await sm.send(info.id, 'first')
      mockHandles[0].emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'r1' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)
      expect(await waitFor(async () => (await seqRows()).includes(2))).toBe(true)
      // Latch turn 2's FIRST writer commit in the appendBatch DEP, before holder()
      // resolution — the race window where the commit callback runs after the
      // holder would otherwise be dropped.
      const writer = internals.transcriptWriters.get(info.id)!
      const origDep = writer.deps.appendBatch
      let calls = 0
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      writer.deps.appendBatch = async (rows, commit) => {
        calls += 1
        if (calls === 1) await gate
        return origDep(rows, commit)
      }
      await sm.send(info.id, 'second')
      expect(await waitFor(() => calls >= 1)).toBe(true)
      mockHandles[0].emit({ type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'r2' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r2', session_id: info.id })
      // Turn 2's v1 suffix (seq 3,4,5) lands while its input commit is parked.
      expect(await waitFor(async () => (await seqRows()).includes(5))).toBe(true)
      const beforeSeqs = await seqRows()
      expect(beforeSeqs).toEqual([0, 1, 2, 3, 4, 5])

      const shutting = sm.shutdown()
      for (let i = 0; i < 10; i++) await tick()
      release()
      await shutting

      // The full seq set must survive. Draining AFTER the holder drop lets the
      // pending commit re-create a fresh sidecar whose recoverTail truncates the
      // landed v1 suffix back to the last commit (seq 0 only). Draining BEFORE the
      // drop keeps the original holder, so the batch lands and nothing truncates.
      expect(await seqRows()).toEqual(beforeSeqs)
    })

    it('a dispatch task issuing a commit mid-drain does not re-create the sidecar after the holder drop', async () => {
      const internals = sm as unknown as {
        getOrCreateTranscript(id: string): { sidecar: TranscriptSidecar }
        transcriptStores: Map<string, { sidecar: TranscriptSidecar }>
        transcriptWriters: Map<string, { deps: { appendBatch: (rows: object[], commit: object) => Promise<void> } }>
      }
      const info = await sm.create({ cwd: TEST_CWD })
      internals.getOrCreateTranscript(info.id)
      const seqRows = async () => {
        const rows = await new TranscriptSidecar(dir, info.id).load()
        return rows.filter((r) => typeof (r as { seq?: unknown }).seq === 'number').map((r) => (r as { seq: number }).seq)
      }
      // Turn 1 fully durable (committed input batches + v1 suffix seq 0,1,2).
      await sm.send(info.id, 'first')
      mockHandles[0].emit({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'r1' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r1', session_id: info.id })
      expect(await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)).toBe(true)
      expect(await waitFor(async () => (await seqRows()).includes(2))).toBe(true)
      // Latch turn 2's FIRST input commit in the appendBatch DEP. The
      // recordDispatchAttempt continuation parks awaiting it, so the SECOND input
      // commit is NOT yet chained onto writerQueue — it is issued DURING the
      // teardown drain, after a writer-only drain has snapshotted the tail.
      const writer = internals.transcriptWriters.get(info.id)!
      const origDep = writer.deps.appendBatch
      let calls = 0
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      writer.deps.appendBatch = async (rows, commit) => {
        calls += 1
        if (calls === 1) await gate
        return origDep(rows, commit)
      }
      await sm.send(info.id, 'second')
      expect(await waitFor(() => calls >= 1)).toBe(true)
      mockHandles[0].emit({ type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'r2' }] } })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r2', session_id: info.id })
      expect(await waitFor(async () => (await seqRows()).includes(5))).toBe(true)
      const beforeSeqs = await seqRows()
      expect(beforeSeqs).toEqual([0, 1, 2, 3, 4, 5])

      const shutting = sm.shutdown()
      for (let i = 0; i < 10; i++) await tick()
      release()
      await shutting
      // Let any post-drain microtasks/I/O settle so a re-creation (if the drain
      // missed the dispatch-chained commit) has landed before we assert.
      for (let i = 0; i < 10; i++) await tick()

      // The holder must STAY dropped. A writer-only drain snapshots writerQueue
      // before the dispatch continuation issues the second commit; that commit
      // then runs after the holder drop and re-creates a fresh holder via
      // getOrCreateTranscript (whose sidecar's recoverTail truncates the landed v1
      // suffix). Quiescing BOTH chains runs the dispatch-chained commit against the
      // live holder, so no re-creation occurs and the full seq set survives.
      expect(internals.transcriptStores.has(info.id)).toBe(false)
      expect(await seqRows()).toEqual(beforeSeqs)
    })
  })

  describe('per-session op lock', () => {
    function deferred(): { promise: Promise<void>; resolve: () => void } {
      let resolve!: () => void
      const promise = new Promise<void>((r) => { resolve = r })
      return { promise, resolve }
    }

    /** Reject when `p` hasn't settled within `ms` — the deadlock guard. */
    function within<T>(p: Promise<T>, ms = 2000): Promise<T> {
      return Promise.race([
        p,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms (deadlock?)`)), ms)),
      ])
    }

    type PrivateSm = {
      applySessionMcpServers: (...args: unknown[]) => Promise<unknown>
      buildResumeOpts: (...args: unknown[]) => Promise<unknown>
    }

    /** Park the FIRST call of a private async seam on a gate; later calls pass
     *  straight through. Returns the gate and the call log (first arg). */
    function parkFirstCall(name: keyof PrivateSm): { gate: ReturnType<typeof deferred>; calls: unknown[] } {
      const target = sm as unknown as PrivateSm
      const orig = target[name].bind(sm)
      const gate = deferred()
      const calls: unknown[] = []
      vi.spyOn(target, name).mockImplementation(async (...args: unknown[]) => {
        calls.push(args[0])
        if (calls.length === 1) await gate.promise
        return orig(...args)
      })
      return { gate, calls }
    }

    /** A live session with one completed turn (lastTurnAt set). */
    async function liveWithTurn(opts: Record<string, unknown> = {}): Promise<string> {
      const info = await sm.create({ cwd: dir, model: 'm1', ...opts } as Parameters<SessionManager['create']>[0])
      const h = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })
      h.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      for (let i = 0; i < 60 && sm.get(info.id).lastTurnAt === undefined; i++) await tick()
      expect(sm.get(info.id).lastTurnAt).toBeDefined()
      return info.id
    }

    it('concurrent clear(X) + fork(X) do not interleave', async () => {
      const x = await liveWithTurn()
      const { gate, calls } = parkFirstCall('applySessionMcpServers')
      const probesBefore = mockGetSessionInfo.mock.calls.length

      const clearing = sm.clear(x)
      const forking = sm.fork(x)
      for (let i = 0; i < 5; i++) await tick()
      // clear is parked inside its body; fork hasn't entered (no transcript
      // probe, no MCP resolution of its own).
      expect(calls).toHaveLength(1)
      expect(mockGetSessionInfo.mock.calls.length).toBe(probesBefore)

      gate.resolve()
      const [cleared, forked] = await within(Promise.allSettled([clearing, forking]))
      expect(cleared.status).toBe('fulfilled')
      const y = (cleared as PromiseFulfilledResult<{ id: string }>).value.id
      // fork ran AFTER clear removed X — a clean 404/410, never a crash.
      expect(forked.status).toBe('rejected')
      expect([404, 410]).toContain(((forked as PromiseRejectedResult).reason as HttpError).status)
      // Meta consistent: X gone from the store, Y present and healthy.
      expect(store.get(x)).toBeUndefined()
      expect(store.get(y)?.terminated).toBe(false)
      expect(sm.get(y).running).toBe(true)
    })

    it('concurrent sleep(X) + resume(X) end in a consistent state', async () => {
      const x = await liveWithTurn()
      const results = await within(Promise.allSettled([sm.sleep(x), sm.resume(x)]))
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
      // Serialized: sleep unloaded first, then resume re-spawned.
      const info = sm.get(x)
      expect(info.running).toBe(true)
      expect(store.get(x)?.slept).toBe(false)

      // And the other order: resume (no-op, live) then sleep → dormant + slept.
      const again = await within(Promise.allSettled([sm.resume(x), sm.sleep(x)]))
      expect(again.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(sm.list().find((s) => s.id === x)?.running).toBe(false)
      expect(store.get(x)?.slept).toBe(true)
    })

    it("setProfile(X, p, 'now') + restart(X) run serially with the pin persisted", async () => {
      const before = {
        profiles: defaultConfig.profiles,
        activeProfileId: defaultConfig.activeProfileId,
      }
      const profile = (id: string): import('./config.js').ProviderProfile => ({
        id, name: id, authToken: 'sk-' + id, baseUrl: 'https://gw-' + id,
        modelList: ['vendor/model-' + id], recapModel: '', commitMessageModel: '',
      })
      try {
        __setConfigForTest({ profiles: [profile('A'), profile('B')], activeProfileId: 'A' })
        const x = await liveWithTurn({ profileId: 'A', model: 'vendor/model-A' })
        const { gate, calls } = parkFirstCall('buildResumeOpts')
        const handlesBefore = mockHandles.length

        const pinning = sm.setProfile(x, 'B', 'now')
        const restarting = sm.restart(x)
        for (let i = 0; i < 5; i++) await tick()
        // setProfile's nested restart is parked; the outer restart is queued.
        expect(calls).toHaveLength(1)

        gate.resolve()
        await within(Promise.all([pinning, restarting]))
        expect(calls).toHaveLength(2)
        // One respawn per restart, in order: setProfile's, then the queued one.
        expect(mockHandles.length).toBe(handlesBefore + 2)
        expect(sm.get(x).profileId).toBe('B')
        expect(store.get(x)?.profileId).toBe('B')
        expect(store.get(x)?.model).toBe('vendor/model-B')
      } finally {
        __setConfigForTest({ ...before })
      }
    })

    it('interrupt(X) is not blocked by a parked restart(X)', async () => {
      const x = await liveWithTurn()
      const { gate } = parkFirstCall('buildResumeOpts')
      const restarting = sm.restart(x)
      await tick()
      await within(sm.interrupt(x), 1000)
      gate.resolve()
      await within(restarting)
    })

    it('interrupt(X) is not blocked by a parked clear(X)', async () => {
      const x = await liveWithTurn()
      const { gate } = parkFirstCall('applySessionMcpServers')
      const clearing = sm.clear(x)
      await tick()
      await within(sm.interrupt(x), 1000)
      gate.resolve()
      await within(clearing)
    })

    it('nested public calls re-enter instead of deadlocking', async () => {
      // compact → clear
      const a = await liveWithTurn()
      const compacted = await within(sm.compact(a))
      expect(compacted.id).not.toBe(a)

      // setProfile → restart
      const before = { profiles: defaultConfig.profiles, activeProfileId: defaultConfig.activeProfileId }
      const profile = (id: string): import('./config.js').ProviderProfile => ({
        id, name: id, authToken: 'sk-' + id, baseUrl: 'https://gw-' + id,
        modelList: ['vendor/model-' + id], recapModel: '', commitMessageModel: '',
      })
      try {
        __setConfigForTest({ profiles: [profile('A'), profile('B')], activeProfileId: 'A' })
        const b = await liveWithTurn({ profileId: 'A' })
        const pinned = await within(sm.setProfile(b, 'B', 'now'))
        expect(pinned.profileId).toBe('B')
      } finally {
        __setConfigForTest({ ...before })
      }

      // discard → fork (needs the anchor sidecar for asst-1)
      const c = await liveWithTurn()
      const smAny = sm as unknown as { turnAnchorStore: { load: (id: string) => Promise<Array<{ assistantUuid: string }> | null> } }
      for (let i = 0; i < 60 && ((await smAny.turnAnchorStore.load(c)) ?? []).length === 0; i++) await tick()
      const y = await within(sm.discard(c, 'asst-1'))
      expect(y.id).not.toBe(c)
    })

    it('delete(X) during a live turn resolves', async () => {
      const info = await sm.create({ cwd: dir, model: 'm1' })
      await sm.send(info.id, 'long task')
      mockHandles[0].emit({ type: 'assistant', uuid: 'a-mid', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'working…' }] } })
      await tick()
      expect(sm.get(info.id).phase).toBe('working')
      await within(sm.delete(info.id))
      expect(sm.list().some((s) => s.id === info.id)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
    })

    it('delete(X) still resolves while a setter is wedged on a control request that never answers', async () => {
      await sm.shutdown()
      sm = new SessionManager({ store, deleteLockMaxWaitMs: 50 })
      const info = await sm.create({ cwd: dir, model: 'm1' })
      const h = mockHandles.at(-1)!
      h.setModel.mockImplementationOnce(() => new Promise<never>(() => { /* CLI never answers */ }))
      const setting = sm.setModel(info.id, 'm2')
      await tick()
      expect(h.setModel).toHaveBeenCalledWith('m2')

      await within(sm.delete(info.id), 1000)
      expect(sm.list().some((s) => s.id === info.id)).toBe(false)
      expect(store.get(info.id)).toBeUndefined()
      void setting
    })

    it('two concurrent resume(X) calls return the identical promise', async () => {
      const x = await liveWithTurn()
      await sm.unload(x)
      const handlesBefore = mockHandles.length
      const p1 = sm.resume(x)
      const p2 = sm.resume(x)
      expect(p2).toBe(p1)
      await within(p1)
      expect(mockHandles.length).toBe(handlesBefore + 1)
    })
  })

  describe('global attachment search segments', () => {
    function managerWithHistory(messages: Array<Record<string, unknown>>): SessionManager {
      const info = { id: 's-search', title: 'Search', cwd: TEST_CWD, provider: 'claude', lastTurnAt: 10, lastActivityAt: 10 }
      const provider = { readHistoryEntries: async () => messages.map((message, index) => ({ index, message })) }
      return {
        list: () => [info],
        sessions: new Map(),
        store: undefined,
        providers: new Map([['claude', provider]]),
        defaultProvider: 'claude',
        searchMessages: SessionManager.prototype.searchMessages,
      } as unknown as SessionManager
    }

    it('finds attachment names without cross-segment phrases or handle internals', async () => {
      const sm = managerWithHistory([
        { type: 'user', uuid: 'u-text', parent_tool_use_id: null, message: { role: 'user', content: 'report' } },
        { type: 'user', uuid: 'u-file', parent_tool_use_id: null, message: { role: 'user', content: [
          { type: 'text', text: 'before' },
          { type: 'file', attachment: { id: 'upload-1', name: 'report.pdf', size: 42, digest: 'a'.repeat(64), path: '/private/report.pdf' } },
          { type: 'text', text: 'after' },
        ] } },
      ])

      const hits = await sm.searchMessages('report')
      expect(hits.map((hit) => [hit.messageUuid, hit.matchOrdinal, hit.messageMatchOrdinal])).toEqual([
        ['u-text', 0, 0],
        ['u-file', 1, 0],
      ])
      expect(hits[1]?.snippet).toBe('report.pdf')
      expect(await sm.searchMessages('before report')).toEqual([])
      expect(await sm.searchMessages('/private/report.pdf')).toEqual([])
      expect(await sm.searchMessages('a'.repeat(64))).toEqual([])
    })

    it('keeps an older ordinary-text hit ahead of a newer attachment-only hit at the limit', async () => {
      const older = { id: 's-text', title: 'Text', cwd: TEST_CWD, provider: 'text', lastTurnAt: 10, lastActivityAt: 10 }
      const newer = { id: 's-file', title: 'File', cwd: TEST_CWD, provider: 'file', lastTurnAt: 20, lastActivityAt: 20 }
      const provider = (message: Record<string, unknown>) => ({
        readHistoryEntries: async () => [{ index: 0, message }],
      })
      const sm = {
        list: () => [older, newer],
        sessions: new Map(),
        store: undefined,
        providers: new Map([
          ['text', provider({ type: 'user', uuid: 'older-text', parent_tool_use_id: null, message: { role: 'user', content: 'report' } })],
          ['file', provider({ type: 'user', uuid: 'newer-file', parent_tool_use_id: null, message: { role: 'user', content: [
            { type: 'file', attachment: { id: 'upload-1', name: 'report.pdf', size: 42, digest: 'a'.repeat(64) } },
          ] } })],
        ]),
        defaultProvider: 'claude',
        searchMessages: SessionManager.prototype.searchMessages,
      } as unknown as SessionManager

      const hits = await sm.searchMessages('report', { limit: 1 })

      expect(hits.map((hit) => hit.messageUuid)).toEqual(['older-text'])
    })
  })

  describe('TaskResultStore wiring', () => {
    it('pages live terminal results without falling back to stale sidecar records', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const session = (sm as unknown as { sessions: Map<string, { tasks: Map<string, TaskRecordUi> }> }).sessions.get(info.id)!
      session.tasks.set('t1', {
        taskId: 't1', description: 'done', status: 'completed', result: 'ab😀cd', runId: 'run-a', updatedAt: 10,
      })
      session.tasks.set('running', {
        taskId: 'running', description: 'running', status: 'running', result: 'stale-live', updatedAt: 11,
      })
      const { TaskResultStore } = await import('./task-result-store.js')
      await new TaskResultStore(dir).save(info.id, [{
        taskId: 'disk-only', description: 'stale', status: 'completed', result: 'STALE', updatedAt: 1,
      }])

      const first = await sm.readTaskResult(info.id, 't1', { runId: 'run-a', offset: 0, limit: 4 })
      expect(first).toMatchObject({ available: true, result: 'ab😀', nextOffset: 4, hasMore: true, totalChars: 6 })
      if (!first.available) throw new Error('expected an available result')
      const last = await sm.readTaskResult(info.id, 't1', { runId: 'run-a', offset: first.nextOffset, limit: 4 })
      expect(last).toMatchObject({ available: true, result: 'cd', nextOffset: 6, hasMore: false })
      await expect(sm.readTaskResult(info.id, 't1', { runId: 'old-run', offset: 0, limit: 4 })).rejects.toMatchObject({ status: 409 })
      await expect(sm.readTaskResult(info.id, 't1', { resultVersion: -1, offset: 0, limit: 4 })).rejects.toMatchObject({ status: 409 })
      await expect(sm.readTaskResult(info.id, 'running', { offset: 0, limit: 4 })).resolves.toMatchObject({
        available: true, result: 'stal', hasMore: true,
      })
      await expect(sm.readTaskResult(info.id, 'disk-only', { offset: 0, limit: 4 })).rejects.toMatchObject({ status: 404 })
    })

    it('falls back to the sidecar when a session unloads during hydration', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const sessions = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, TaskRecordUi>; tasksHydration?: Promise<void> }>
      }).sessions
      const session = sessions.get(info.id)!
      let finishHydration!: () => void
      session.tasksHydration = new Promise<void>((resolve) => { finishHydration = resolve })
      const { TaskResultStore } = await import('./task-result-store.js')
      await new TaskResultStore(dir).save(info.id, [{
        taskId: 't1', description: 'done', status: 'completed', result: 'DURABLE', updatedAt: 10,
      }])
      const pending = sm.readTaskResult(info.id, 't1', { offset: 0, limit: 100 })
      sessions.delete(info.id)
      finishHydration()
      await expect(pending).resolves.toMatchObject({ available: true, result: 'DURABLE' })
    })

    it('reads dormant results from the sidecar without resuming the session', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const { TaskResultStore } = await import('./task-result-store.js')
      await new TaskResultStore(dir).save(info.id, [{
        taskId: 't1', description: 'done', status: 'completed', result: 'DORMANT', runId: 'run-a', updatedAt: 10,
      }])
      await sm.shutdown()
      const resume = vi.spyOn(sm, 'resume')
      const page = await sm.readTaskResult(info.id, 't1', { runId: 'run-a', offset: 0, limit: 100 })
      expect(page).toMatchObject({ available: true, result: 'DORMANT', hasMore: false })
      expect(resume).not.toHaveBeenCalled()
    })

    it('hydrates session.tasks from the sidecar across a manager restart', async () => {
      // 1. Seed the sidecar under a KNOWN session id. `create()` always mints
      //    a fresh UUID and does NOT accept `resume:` (session-manager.ts
      //    documents: "For resume, use resume() instead"), so we seed the
      //    store directly and drive the hydrate path via resume().
      const { TaskResultStore } = await import('./task-result-store.js')
      const seeded = new TaskResultStore(dir)
      await seeded.save('sess-known', [
        { taskId: 't1', toolUseId: 'tu1', description: 'old', status: 'completed',
          result: 'FROM-DISK', updatedAt: 1, endedAt: 2, startedAt: 0 },
      ])

      // 2. hydrateTasks is fire-and-forget on spawn. Create a session (any id),
      //    then call the private hydrate with the KNOWN id + its live session
      //    object, and assert the record lands.
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const s1 = (sm as unknown as { sessions: Map<string, { tasks: Map<string, { result?: string; description?: string }> }> }).sessions.get(info.id)!
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set('sess-known', s1)
      ;(sm as unknown as { hydrateTasks: (id: string, s: unknown) => void }).hydrateTasks('sess-known', s1)
      await vi.waitFor(() => {
        expect(s1.tasks.get('t1')?.result).toBe('FROM-DISK')
        // vi.waitFor's 1s default is tight under parallel-suite load (disk
        // reads + manager restarts can exceed it); budget follows the file's
        // 30s heavy-suite precedent.
      }, { timeout: 15_000 })

      // 3. Review Focus #3 — a live frame for a DIFFERENT taskId must coexist.
      const { applyTaskNotificationInjection } = await import('./session-pump.js')
      applyTaskNotificationInjection(s1 as never, {
        type: 'user', parent_tool_use_id: null,
        message: { content: [{ type: 'text', text:
          '<task-notification><task-id>t2</task-id><tool-use-id>tu2</tool-use-id>' +
          '<status>completed</status><result>LIVE-ONE</result></task-notification>' }] },
      } as never)
      expect(s1.tasks.get('t2')?.result).toBe('LIVE-ONE')
      expect(s1.tasks.get('t1')?.result).toBe('FROM-DISK')

      // 4. Review Focus #3 — hydrate must NOT clobber a record that already
      //    exists (a live frame that landed first wins).
      await seeded.save('sess-known', [
        { taskId: 't2', toolUseId: 'tu2', description: 'STALE', status: 'completed',
          result: 'STALE-RESULT', updatedAt: 99, endedAt: 100 },
      ])
      ;(sm as unknown as { hydrateTasks: (id: string, s: unknown) => void }).hydrateTasks('sess-known', s1)
      await new Promise((r) => setTimeout(r, 20))
      expect(s1.tasks.get('t2')?.result).toBe('LIVE-ONE') // unchanged — hydrate only fills holes
      expect(s1.tasks.get('t2')?.description).not.toBe('STALE')
    })

    const respawnWithTasks = async (provider: 'native' | 'claude', records: TaskRecordUi[]) => {
      const info = await sm.create({ provider, cwd: TEST_CWD, model: 'test-model' })
      // Simulate records left by a previous process: spawn cleanly first, then
      // seed the sidecar before a fresh manager resumes from the same state dir.
      await sm.shutdown()
      const { TaskResultStore } = await import('./task-result-store.js')
      await new TaskResultStore(dir).save(info.id, records)
      const restartedStore = new SessionStore({ stateDir: dir })
      await restartedStore.load()
      const restarted = new SessionManager({ store: restartedStore, modelSwitchRetryDelayMs: 5 })
      try {
        await restarted.resume(info.id)
      } catch (err) {
        await restarted.shutdown()
        throw err
      }
      return { id: info.id, restarted }
    }

    it('settles stale active native tasks on respawn without changing terminal records', async () => {
      const running: TaskRecordUi = {
        taskId: 'native-running', toolUseId: 'native-tool', description: 'stale agent',
        taskType: 'subagent', subagentType: 'Explore', status: 'running', isBackgrounded: true,
        result: 'partial output', progressSummary: 'still working', runId: 'old-run',
        startedAt: 100, updatedAt: 200,
      }
      const terminal: TaskRecordUi = {
        taskId: 'native-terminal', toolUseId: 'native-done', description: 'finished agent',
        taskType: 'subagent', status: 'completed', result: 'final output',
        startedAt: 10, endedAt: 20, updatedAt: 20,
      }
      // Finished, but the model never saw the result: the restart reminder's
      // second list, marked so a later respawn does not repeat it.
      const undelivered: TaskRecordUi = {
        taskId: 'native-undelivered', toolUseId: 'native-unread', description: 'finished, unread',
        taskType: 'subagent', status: 'completed', isBackgrounded: true,
        result: 'NEVER-SEEN', deliveredToModel: false,
        startedAt: 30, endedAt: 40, updatedAt: 40,
      }
      const beforeRestart = Date.now()
      const { id, restarted } = await respawnWithTasks('native', [running, terminal, undelivered])
      try {
        const subscription = restarted.subscribeTasks(id)!
        const nextBroadcast = subscription.iterable[Symbol.asyncIterator]().next()
        const currentTasks = () => {
          const current = restarted.subscribeTasks(id)!
          current.unsubscribe()
          return current.snapshot
        }
        let snapshot: TaskRecordUi[] = []
        await vi.waitFor(() => {
          snapshot = currentTasks()
          expect(snapshot.find((task) => task.taskId === running.taskId)?.status).toBe('stopped')
        }, { timeout: 15_000 })

        const reconciled = snapshot.find((task) => task.taskId === running.taskId)!
        expect(reconciled).toEqual(expect.objectContaining({
          ...running,
          status: 'stopped',
          reason: 'worker_restart',
          endedAt: expect.any(Number),
          // A dead task has no live progress to report any more, and the
          // restart reminder marker is what keeps the notice one-shot.
          progressSummary: undefined,
          restartNoticedAt: reconciled.endedAt,
          updatedAt: reconciled.endedAt,
          resultRef: expect.objectContaining({ projection: 'full' }),
        }))
        expect(reconciled.endedAt!).toBeGreaterThanOrEqual(beforeRestart)
        expect(snapshot.find((task) => task.taskId === terminal.taskId)).toEqual(expect.objectContaining({
          ...terminal,
          resultRef: expect.objectContaining({ projection: 'full' }),
        }))
        expect(snapshot.find((task) => task.taskId === undelivered.taskId)).toEqual(expect.objectContaining({
          ...undelivered,
          restartNoticedAt: reconciled.endedAt,
          resultRef: expect.objectContaining({ projection: 'full' }),
        }))

        // Waiting counts and TasksPanel Stop both derive from non-terminal records.
        expect(restarted.get(id).backgroundSubagentCount).toBe(0)
        expect(restarted.get(id).phase).toBe('idle')
        expect(snapshot.filter((task) => !isTerminalTaskStatus(task.status))).toEqual([])

        const { TaskResultStore } = await import('./task-result-store.js')
        await vi.waitFor(async () => {
          expect(await new TaskResultStore(dir).load(id)).toEqual([
            {
              ...running, status: 'stopped', reason: 'worker_restart',
              endedAt: reconciled.endedAt, restartNoticedAt: reconciled.endedAt,
              progressSummary: undefined, updatedAt: reconciled.endedAt,
            },
            terminal,
            { ...undelivered, restartNoticedAt: reconciled.endedAt },
          ])
        }, { timeout: 15_000 })
        const broadcast = await Promise.race([
          nextBroadcast,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('task snapshot was not broadcast')), 1000)),
        ])
        expect(broadcast.done).toBe(false)
        expect(broadcast.value).toEqual(snapshot)
        subscription.unsubscribe()
      } finally {
        await restarted.shutdown()
      }
    })

    it('leaves hydrated Claude task records untouched on respawn', async () => {
      const running: TaskRecordUi = {
        taskId: 'claude-running', toolUseId: 'claude-tool', description: 'live agent',
        taskType: 'subagent', status: 'running', isBackgrounded: true,
        result: 'partial output', startedAt: 100, updatedAt: 200,
      }
      const terminal: TaskRecordUi = {
        taskId: 'claude-terminal', toolUseId: 'claude-done', description: 'finished agent',
        taskType: 'subagent', status: 'failed', result: 'failure output',
        startedAt: 10, endedAt: 20, updatedAt: 20,
      }
      const { id, restarted } = await respawnWithTasks('claude', [running, terminal])
      try {
        const currentTasks = () => {
          const current = restarted.subscribeTasks(id)!
          current.unsubscribe()
          return current.snapshot
        }
        let snapshot: TaskRecordUi[] = []
        await vi.waitFor(() => {
          snapshot = currentTasks()
          expect(snapshot).toHaveLength(2)
        }, { timeout: 15_000 })
        expect(snapshot).toEqual([
          expect.objectContaining({ ...running, resultRef: expect.objectContaining({ projection: 'full' }) }),
          expect.objectContaining({ ...terminal, resultRef: expect.objectContaining({ projection: 'full' }) }),
        ])
        const { TaskResultStore } = await import('./task-result-store.js')
        expect(await new TaskResultStore(dir).load(id)).toEqual([running, terminal])
      } finally {
        await restarted.shutdown()
      }
    })

    it('persists after settleTasksOnProcessExit flips a live record terminal (Review Focus #7)', async () => {
      // settleTasksOnProcessExit mutates session.tasks OUTSIDE the pump loop,
      // so the CLI-death call site must persist explicitly. If it skips that,
      // a task settled on CLI death shows terminal live and then vanishes
      // across a restart — exactly when the sidecar matters most.
      //
      // Drive the REAL call-site wiring (handleProcessExit's
      // `if (settledNow) this.persistTasks(s)`) — the test must never invoke
      // persistTasks itself, so deleting that line fails here. The mock Query
      // has no ProcessMonitor behind it (the SDK mock bypasses the CLI spawn),
      // so the cheapest real-path trigger is the registered onProcessExit
      // callback body — the same seam the crash-recovery suite's fireCrash
      // uses. NON-clean exit shape (`code: 1`): the clean-exit branch defers
      // to pump cleanup and never reaches this settle (that half is covered
      // by the cleanup-tail test below).
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const s1 = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, unknown> }>
      }).sessions.get(info.id)!

      // Seed a running record directly (the XML fold always writes terminal
      // status, so it cannot produce the pre-settle state this test needs).
      s1.tasks.set('tz', {
        taskId: 'tz', toolUseId: 'tuz', description: 'bg', status: 'running', updatedAt: 1,
      })

      ;(sm as unknown as { handleProcessExit: (i: unknown) => void }).handleProcessExit({
        sessionId: info.id, code: 1, signal: null, killed: false,
      })

      // The exit path settled the record terminal and its call-site persist
      // wrote the sidecar. Assert the durable half.
      const { TaskResultStore } = await import('./task-result-store.js')
      await vi.waitFor(async () => {
        const recs = await new TaskResultStore(dir).load(info.id)
        const rec = recs?.find((r) => r.taskId === 'tz')
        expect(rec?.status).toBe('stopped')
      }, { timeout: 15_000 })
    })

    it("fork inherits the parent's task records (result survives)", async () => {
      // A forked session's TasksPanel must not be blank when its parent had
      // completions — the task-result sidecar follows the fork. Drive the
      // parent's record through the REAL pump path (the XML injection folds
      // and persists exactly as a live frame would), then fork and require
      // the fork's live tasks map to carry it after hydrate.
      const source = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const h0 = mockHandles.at(-1)!
      await sm.send(source.id, 'hi')
      h0.emit({ type: 'result' })
      await tick()

      h0.emit({
        type: 'user', parent_tool_use_id: null,
        message: { content: [{ type: 'text', text:
          '<task-notification><task-id>ft1</task-id><tool-use-id>ftu1</tool-use-id>' +
          '<status>completed</status><result>FROM-PARENT</result></task-notification>' }] },
      })
      await tick()
      const parent = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, { result?: string }> }>
      }).sessions.get(source.id)!
      expect(parent.tasks.get('ft1')?.result).toBe('FROM-PARENT')

      const forked = await sm.fork(source.id)
      const child = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, { result?: string }> }>
      }).sessions.get(forked.id)!
      await vi.waitFor(() => {
        expect(child.tasks.get('ft1')?.result).toBe('FROM-PARENT')
      }, { timeout: 15_000 })
    })

    it('persists the clean-exit settle to the sidecar when the pump ends (cleanup tail)', async () => {
      // The pump's CLEAN-exit tail (session-pump cleanupPump →
      // settleTasksOnProcessExit) is a fifth mutation site outside the four
      // fold branches — its recordTasksSnapshot fire is the only thing that
      // makes those rows durable. End the stream normally with one running
      // record and require the sidecar to carry the terminal state; without
      // the cleanup-tail persist the load finds nothing (or the stale
      // 'running' row) and this fails.
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const s1 = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, unknown> }>
      }).sessions.get(info.id)!
      s1.tasks.set('tc', { taskId: 'tc', toolUseId: 'tuc', description: 'bg', status: 'running', updatedAt: 1 })

      mockHandles.at(-1)!.finish()
      const { TaskResultStore } = await import('./task-result-store.js')
      await vi.waitFor(async () => {
        const recs = await new TaskResultStore(dir).load(info.id)
        expect(recs?.find((r) => r.taskId === 'tc')?.status).toBe('stopped')
      }, { timeout: 15_000 })
    })

    // --- Phase 2: durable output spool -------------------------------------
    // The spool is a per-session/run directory tree next to the task-results
    // sidecar. These pin the SessionManager end of it: pages, identity guards,
    // dormant reads, and the first-touch orphan sweep.

    const spoolStore = (manager: SessionManager) =>
      (manager as unknown as { taskOutputStore: TaskOutputStore }).taskOutputStore

    const seedRun = async (
      manager: SessionManager,
      sessionId: string,
      taskId: string,
      texts: readonly string[],
      meta: { exitCode?: number } = {},
    ): Promise<void> => {
      const writer = spoolStore(manager).writer(sessionId, taskId)
      if (!writer) throw new Error('writer unavailable')
      let at = 0
      writer.append(texts.map((text) => {
        const chunk = { at, bytes: Buffer.byteLength(text, 'utf8'), channel: 'stdout' as const, text }
        at += chunk.bytes
        return chunk
      }))
      await writer.finalize(meta)
    }

    it("pages a live run's spool and guards task/run identity", async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const live = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, TaskRecordUi> }>
      }).sessions.get(info.id)!
      live.tasks.set('t1', {
        taskId: 't1', description: 'bg shell', taskType: 'local_bash', status: 'completed',
        isBackgrounded: true, runId: 'run-a', exitCode: 2, updatedAt: 10,
      })
      await seedRun(sm, info.id, 't1', ['first\n', 'second\n'], { exitCode: 2 })

      const page = await sm.readTaskOutput(info.id, 't1', { runId: 'run-a' })
      expect(page).toMatchObject({
        available: true, taskId: 't1', earliest: 0, complete: true, exitCode: 2, pruned: false,
      })
      if (page.available !== true) throw new Error('expected a live page')
      expect(page.chunks.map((chunk) => chunk.text).join('')).toBe('first\nsecond\n')

      // `before` pages backwards: only the head fits.
      const head = await sm.readTaskOutput(info.id, 't1', { before: 6, bytes: 6 })
      if (head.available !== true) throw new Error('expected a head page')
      expect(head.chunks.map((chunk) => chunk.text)).toEqual(['first\n'])
      expect(head.pageStart).toBe(0)

      await expect(sm.readTaskOutput(info.id, 't1', { runId: 'run-b' })).rejects.toMatchObject({ status: 409 })
      await expect(sm.readTaskOutput(info.id, 'missing')).rejects.toMatchObject({ status: 404 })
      await expect(sm.readTaskOutput('unknown-session', 't1')).rejects.toMatchObject({ status: 404 })
    })

    it('answers available:false for a run that never spooled', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const live = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, TaskRecordUi> }>
      }).sessions.get(info.id)!
      live.tasks.set('fg', { taskId: 'fg', description: 'foreground', status: 'completed', updatedAt: 1 })
      await expect(sm.readTaskOutput(info.id, 'fg')).resolves.toEqual({
        available: false, taskId: 'fg', reason: 'none',
      })
    })

    it('reads a dormant spool from disk without resuming the session', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      await seedRun(sm, info.id, 't1', ['restart\n'], { exitCode: 0 })
      await sm.shutdown()
      // The dormant record comes from the sidecar; the spool is independent.
      const { TaskResultStore } = await import('./task-result-store.js')
      await new TaskResultStore(dir).save(info.id, [{
        taskId: 't1', description: 'bg shell', taskType: 'local_bash', status: 'completed',
        isBackgrounded: true, runId: 'run-a', updatedAt: 10,
      }])
      const resume = vi.spyOn(sm, 'resume')
      const page = await sm.readTaskOutput(info.id, 't1', { runId: 'run-a' })
      expect(page).toMatchObject({ available: true, complete: true })
      if (page.available !== true) throw new Error('expected a dormant page')
      expect(page.chunks.map((chunk) => chunk.text)).toEqual(['restart\n'])
      expect(resume).not.toHaveBeenCalled()
    })

    it('sweeps a run directory the session no longer knows on first spool touch', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
      const live = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, TaskRecordUi> }>
      }).sessions.get(info.id)!
      live.tasks.set('t1', { taskId: 't1', description: 'bg', status: 'completed', updatedAt: 1 })
      await seedRun(sm, info.id, 't1', ['kept\n'])
      await seedRun(sm, info.id, 'orphan', ['gone\n'])

      await sm.readTaskOutput(info.id, 't1')

      const runs = await nodeFs.readdir(join(dir, 'task-outputs', info.id))
      expect(runs).toEqual(['t1'])
    })
  })
})

// ---------------------------------------------------------------------------
// Dynamic MCP server management (setMcpServers + mergeMcpServers)
// ---------------------------------------------------------------------------

describe('mergeMcpServers', () => {
  let dir: string
  let store: SessionStore
  let mcpDir: string
  let mcpStore: McpConfigStore
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    mockListSessions.mockReset()
    mockListSessions.mockImplementation(async () => [])
    dir = makeTmpDir()
    mcpDir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    mcpStore = new McpConfigStore({ stateDir: mcpDir })
    await mcpStore.load()
    // Seed two global servers; one disabled so it's excluded from toSdkConfig.
    mcpStore.upsert({
      name: 'global-a', type: 'stdio', command: 'node', args: ['a.js'],
      createdAt: 1, updatedAt: 1,
    })
    mcpStore.upsert({
      name: 'global-b', type: 'sse', url: 'http://b.local',
      createdAt: 1, updatedAt: 1,
    })
    mcpStore.upsert({
      name: 'global-off', type: 'stdio', command: 'node', enabled: false,
      createdAt: 1, updatedAt: 1,
    })
    await mcpStore.flush()
    sm = new SessionManager({ store, mcpConfigStore: mcpStore })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
    rmRf(mcpDir)
  })

  it('resolves enabled global server names to their SDK config', () => {
    const merged = sm.mergeMcpServers(['global-a'], undefined)
    expect(merged).toEqual({
      'global-a': { type: 'stdio', command: 'node', args: ['a.js'] },
    })
  })

  it('skips unknown names but honors an explicitly-requested disabled server', () => {
    // A globally-disabled server is "off by default" (not pre-checked in the
    // new-session dialog) but the user can still opt into it per session by
    // checking its box — so an explicit request must override `enabled:false`.
    const merged = sm.mergeMcpServers(['global-a', 'global-off', 'nope'], undefined)
    expect(Object.keys(merged ?? {}).sort()).toEqual(['global-a', 'global-off'])
    expect(merged?.['global-off']).toEqual({ type: 'stdio', command: 'node' })
  })

  it('lets inline session servers override a global of the same name', () => {
    const merged = sm.mergeMcpServers(
      ['global-a'],
      { 'global-a': { type: 'http', url: 'http://override' } },
    )
    expect(merged).toEqual({ 'global-a': { type: 'http', url: 'http://override' } })
  })

  it('returns undefined when nothing resolves', () => {
    expect(sm.mergeMcpServers([], undefined)).toBeUndefined()
    expect(sm.mergeMcpServers(undefined, {})).toBeUndefined()
    expect(sm.mergeMcpServers(undefined, undefined)).toBeUndefined()
  })

  it('does not iterate a stray string character-by-character', () => {
    // Defensive: a non-array enabledGlobal must be ignored, not split into
    // chars. 'global-a' as a string would otherwise produce keys 'g','l',...
    const merged = sm.mergeMcpServers('global-a' as unknown as string[], undefined)
    expect(merged).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// MCP re-spawn semantics: every re-spawn path (resume / fork / clear / …)
// carries the session's OWN persisted selection instead of re-injecting
// whatever is globally enabled right now (the silent-widen bug: a server the
// user never activated for this session appeared after a resume).
// ---------------------------------------------------------------------------

describe('MCP re-spawn semantics', () => {
  let dir: string
  let store: SessionStore
  let mcpDir: string
  let mcpStore: McpConfigStore
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    mockListSessions.mockReset()
    mockListSessions.mockImplementation(async () => [])
    dir = makeTmpDir()
    mcpDir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    mcpStore = new McpConfigStore({ stateDir: mcpDir })
    await mcpStore.load()
    mcpStore.upsert({
      name: 'global-a', type: 'stdio', command: 'node', args: ['a.js'],
      createdAt: 1, updatedAt: 1,
    })
    mcpStore.upsert({
      name: 'global-b', type: 'sse', url: 'http://b.local',
      createdAt: 1, updatedAt: 1,
    })
    mcpStore.upsert({
      name: 'global-off', type: 'stdio', command: 'node', enabled: false,
      createdAt: 1, updatedAt: 1,
    })
    await mcpStore.flush()
    sm = new SessionManager({ store, mcpConfigStore: mcpStore })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
    rmRf(mcpDir)
  })

  const lastOpts = () =>
    mockHandles[mockHandles.length - 1].options as { mcpServers?: Record<string, unknown> }
  // The SDK options legitimately include first-party in-process servers
  // (type: 'sdk', injected by spawn AFTER snapshotMeta) — they are not part
  // of the user's selection and must not pollute these assertions.
  const userMcpNames = () => {
    const mcp = lastOpts().mcpServers as Record<string, { type?: string }> | undefined
    return Object.keys(mcp ?? {}).filter((n) => mcp![n].type !== 'sdk')
  }

  it('resume carries the session\'s own selection instead of the current global set', async () => {
    const info = await sm.create({ cwd: dir, enabledMcpServers: ['global-a'] } as any)
    expect(info.mcpServerNames).toEqual(['global-a'])
    await sm.unload(info.id)
    await sm.resume(info.id)
    // global-b is globally enabled but was never selected for this session
    expect(userMcpNames()).toEqual(['global-a'])
  })

  it('an explicit empty selection stays empty across resume', async () => {
    const info = await sm.create({ cwd: dir, enabledMcpServers: [] } as any)
    expect(info.mcpServerNames).toEqual([])
    await sm.unload(info.id)
    const resumed = await sm.resume(info.id)
    expect(userMcpNames()).toEqual([])
    // The explicit-none survives the respawn — a second resume must not
    // widen it to the global set.
    expect(resumed.mcpServerNames).toEqual([])
  })

  it('a legacy session without recorded names falls back to the global set', async () => {
    const info = await sm.create({ cwd: dir } as any)
    expect(info.mcpServerNames).toBeUndefined()
    await sm.unload(info.id)
    const resumed = await sm.resume(info.id)
    // global-off is globally disabled — excluded from the fallback set
    expect(userMcpNames().sort()).toEqual(['global-a', 'global-b'])
    // The fallback resolves ONCE and is then recorded as the session's own
    // list — later re-spawns no longer track global changes.
    expect(resumed.mcpServerNames).toEqual(['global-a', 'global-b'])
  })

  it('names that no longer resolve are dropped instead of blocking the spawn', async () => {
    const info = await sm.create({ cwd: dir, enabledMcpServers: ['global-a', 'ghost'] } as any)
    expect(info.mcpServerNames).toEqual(['global-a', 'ghost'])
    await sm.unload(info.id)
    const resumed = await sm.resume(info.id)
    expect(userMcpNames()).toEqual(['global-a'])
    // Self-healing: the respawn re-snapshots the RESOLVED set
    expect(resumed.mcpServerNames).toEqual(['global-a'])
  })

  it('an explicitly-requested globally-disabled name survives resume', async () => {
    // A globally-disabled server is "off by default", but a create-time
    // opt-in is the user's explicit choice — the carry-forward must honor
    // it, same as the create path does.
    const info = await sm.create({ cwd: dir, enabledMcpServers: ['global-off'] } as any)
    await sm.unload(info.id)
    await sm.resume(info.id)
    expect(userMcpNames()).toEqual(['global-off'])
  })

  it('fork carries the source session\'s own selection', async () => {
    const info = await sm.create({ cwd: dir, enabledMcpServers: ['global-a'] } as any)
    // fork() refuses turn-less sessions — complete one turn first
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.fork(info.id)
    // The fork is a NEW session — its handle is the last one
    expect(userMcpNames()).toEqual(['global-a'])
  })

  it('auto-resume (respawnInPlace) does not leak the app-level MCP selection into the SDK options', async () => {
    // respawnInPlace (autoResume / crash recovery / restart) bypasses
    // spawn()'s app-level-key strip and feeds providerExtras.sdkOptions
    // straight into query() — the applySessionMcpServers stamp must be
    // stripped there too, or the CLI arg builder sees a non-SDK key.
    // Driven via buildResumeOpts → respawnInPlace directly (the exact leak
    // path) rather than through autoResume's lifecycle guards.
    const info = await sm.create({ cwd: dir, enabledMcpServers: ['global-a'] } as any)
    await sm.send(info.id, 'first')
    await tick()
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
      respawnInPlace: (session: unknown, opts: Record<string, unknown>, reason: string) => Promise<void>
    }
    const session = internals.sessions.get(info.id)!
    const resumeOpts = await internals.buildResumeOpts(session)
    // Precondition: the stamp is present on the resume opts when they leave
    // buildResumeOpts (snapshotMeta is NOT called on this path, so the stamp
    // is dead weight here — but must not reach the SDK either way).
    expect((resumeOpts as { enabledMcpServers?: string[] }).enabledMcpServers).toEqual(['global-a'])
    await internals.respawnInPlace(session, resumeOpts as Record<string, unknown>, 'test')
    expect(mockHandles).toHaveLength(2)
    const opts = mockHandles[1].options as {
      mcpServers?: Record<string, { type?: string }>
      enabledMcpServers?: unknown
    }
    // The resolved selection rides as Options.mcpServers (first-party sdk
    // servers excluded — they are not the user's selection)…
    expect(Object.keys(opts.mcpServers ?? {}).filter((n) => opts.mcpServers![n].type !== 'sdk')).toEqual(['global-a'])
    // …first-party in-process servers ARE re-injected (they exist only when
    // passed per-spawn — without this they'd vanish from the recovered
    // session), and the app-level stamp must NOT reach the SDK.
    expect(Object.values(opts.mcpServers ?? {}).some((c) => c.type === 'sdk')).toBe(true)
    expect(opts.enabledMcpServers).toBeUndefined()
  })

  it('respawnInPlace re-applies the RAM tool profile onto the SDK options', async () => {
    // The tool profile is spawn-time-only (plain Options keys — no Settings
    // layer can re-apply it post-spawn), so an in-place respawn must
    // project it again or the recovered session silently regains the
    // disallowed tools.
    const info = await sm.create({ cwd: dir, enabledMcpServers: ['global-a'] } as any)
    await sm.setToolProfile(info.id, { disallowedTools: ['WebSearch'] } as never)
    await sm.send(info.id, 'first')
    await tick()
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
      respawnInPlace: (session: unknown, opts: Record<string, unknown>, reason: string) => Promise<void>
    }
    const session = internals.sessions.get(info.id)!
    const resumeOpts = await internals.buildResumeOpts(session)
    await internals.respawnInPlace(session, resumeOpts as Record<string, unknown>, 'test')
    const opts = mockHandles[1].options as { disallowedTools?: string[] }
    expect(opts.disallowedTools).toEqual(['WebSearch'])
  })
})

describe('plugin subset selection', () => {
  let dir: string
  let store: SessionStore
  let mpStore: MpStore
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    mockListSessions.mockReset()
    mockListSessions.mockImplementation(async () => [])
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    mpStore = new MpStore({ stateDir: dir })
    await mpStore.load()
    // Seed one marketplace with two enabled in-repo plugins (fake dirs are
    // fine — in-repo plugin paths are pushed without an existsSync guard).
    mpStore.upsert({
      id: 'mp1',
      displayName: 'mp1',
      source: { type: 'https', url: 'https://example.com/mp1.git' },
      cloneDir: join(dir, 'mp1'),
      addedAt: 1, lastRefreshedAt: 1, lastSha: 'a'.repeat(40),
      manifest: { name: 'mp1', plugins: [
        { name: 'plugA', dir: '/fake/plugA' },
        { name: 'plugB', dir: '/fake/plugB' },
      ] },
    })
    mpStore.setEnabled('plugA', 'mp1', true)
    mpStore.setEnabled('plugB', 'mp1', true)
    sm = new SessionManager({ store, mpStore })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('create() with enabledPlugins injects only the selected plugin paths', async () => {
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugA', 'mp1')],
    } as any)
    expect(mockHandles[0].options.plugins).toEqual([
      { type: 'local', path: '/fake/plugA' },
    ])
    expect(info.enabledPlugins).toEqual([MpStore.keyOf('plugA', 'mp1')])
  })

  it('create() without enabledPlugins injects all enabled plugins (default)', async () => {
    await sm.create({ cwd: dir })
    expect(mockHandles[0].options.plugins).toEqual([
      { type: 'local', path: '/fake/plugA' },
      { type: 'local', path: '/fake/plugB' },
    ])
  })

  it('create() with enabledPlugins: [] injects no plugins', async () => {
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [],
    } as any)
    expect(mockHandles[0].options.plugins).toBeUndefined()
    expect(info.enabledPlugins).toEqual([])
  })

  it('resume() re-injects the persisted plugin subset', async () => {
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugA', 'mp1')],
    } as any)
    await sm.unload(info.id)
    await sm.resume(info.id)
    expect(mockHandles[1].options.plugins).toEqual([
      { type: 'local', path: '/fake/plugA' },
    ])
  })

  it('clear() re-injects the persisted plugin subset', async () => {
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugA', 'mp1')],
    } as any)
    // mockHandles[0] is X's spawn. clear() unloads X and spawns Y → mockHandles[1].
    await sm.clear(info.id)
    expect(mockHandles[1].options.plugins).toEqual([
      { type: 'local', path: '/fake/plugA' },
    ])
  })

  it('respawnFresh() preserves the persisted plugin subset (no transcript + no turn)', async () => {
    // Force hasSdkTranscript=false (getSessionInfo → undefined) so resume()
    // takes the respawnFresh path. lastTurnAt is undefined (no turn completed),
    // which is the other respawnFresh precondition.
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockResolvedValue(undefined)
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugA', 'mp1')],
    } as any)
    await sm.unload(info.id)
    await sm.resume(info.id)
    // The respawned session must still carry the persisted subset — both on
    // the live Session and re-persisted to disk (no clobber to undefined).
    expect(sm.get(info.id)?.enabledPlugins).toEqual([MpStore.keyOf('plugA', 'mp1')])
    expect(store.get(info.id)?.enabledPlugins).toEqual([MpStore.keyOf('plugA', 'mp1')])
  })

  it('does not leak the app-level enabledPlugins string[] into SDK Options', async () => {
    // SDK Options.enabledPlugins is a {[k:string]: ...} map, not a string[].
    // The app-level selection must be stripped from sdkOptions before reaching
    // query() (only Options.plugins — resolved paths — should reach the SDK).
    await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugA', 'mp1')],
    } as any)
    expect(mockHandles[0].options.enabledPlugins).toBeUndefined()
  })

  // ── per-session toggle materialization ────────────────────────────
  // The SDK offers no read-back of enabledPlugins state (applyFlagSettings is
  // write-only), so the app layer records the override: a MATERIALIZED toggle
  // resolves the session's spawn set (undefined = the global enabled list) and
  // pins the post-toggle list onto SessionMeta.enabledPlugins, giving the
  // client a durable per-session truth source that survives refresh/respawn.

  it('togglePlugin({ materialize }) on an all-enabled session resolves the global list minus the disabled key', async () => {
    const info = await sm.create({ cwd: dir } as any)
    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false, { materialize: true })
    // The live switch still forwards to the Query.
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({
      enabledPlugins: { [MpStore.keyOf('plugA', 'mp1')]: false },
    })
    const expected = [MpStore.keyOf('plugB', 'mp1')]
    expect(sm.get(info.id)?.enabledPlugins).toEqual(expected)
    expect(store.get(info.id)?.enabledPlugins).toEqual(expected)
  })

  it('togglePlugin({ materialize }) enabling an already-enabled key on an unpinned session leaves it unpinned', async () => {
    // Content no-op on the resolved base list: the key is already on, the
    // session follows the global list, so there is nothing to pin.
    const info = await sm.create({ cwd: dir } as any)
    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), true, { materialize: true })
    expect(sm.get(info.id)?.enabledPlugins).toBeUndefined()
  })

  it('togglePlugin({ materialize }) re-enabling a key on a pinned session appends it to the subset', async () => {
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugB', 'mp1')],
    } as any)
    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), true, { materialize: true })
    expect(sm.get(info.id)?.enabledPlugins).toEqual([
      MpStore.keyOf('plugB', 'mp1'),
      MpStore.keyOf('plugA', 'mp1'),
    ])
    expect(store.get(info.id)?.enabledPlugins).toEqual([
      MpStore.keyOf('plugB', 'mp1'),
      MpStore.keyOf('plugA', 'mp1'),
    ])
  })

  it('togglePlugin({ materialize }) disabling a key on a pinned session removes it from the subset', async () => {
    const info = await sm.create({
      cwd: dir,
      enabledPlugins: [MpStore.keyOf('plugA', 'mp1'), MpStore.keyOf('plugB', 'mp1')],
    } as any)
    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false, { materialize: true })
    expect(sm.get(info.id)?.enabledPlugins).toEqual([MpStore.keyOf('plugB', 'mp1')])
  })

  it('togglePlugin without materialize (global-ripple path) forwards the live switch but leaves the subset untouched', async () => {
    const info = await sm.create({ cwd: dir } as any)
    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false)
    expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({
      enabledPlugins: { [MpStore.keyOf('plugA', 'mp1')]: false },
    })
    // The marketplace ripple must not pin sessions: their next spawn picks up
    // the global state via spawn-time injection (mp-marketplace.ts contract).
    expect(sm.get(info.id)?.enabledPlugins).toBeUndefined()
  })

  it('togglePlugin({ materialize }) that changes nothing leaves the subset undefined (no pin on a no-op)', async () => {
    // Disabling a key that is not in the resolved global list is a content
    // no-op — pinning the session to the toggle-time global set would freeze
    // it against future global ripples for a toggle that changed nothing.
    const info = await sm.create({ cwd: dir } as any)
    // plugC@mp1 is not a marketplace plugin at all → absent from the base list.
    await sm.togglePlugin(info.id, MpStore.keyOf('plugC', 'mp1'), false, { materialize: true })
    expect(sm.get(info.id)?.enabledPlugins).toBeUndefined()
    expect(store.get(info.id)?.enabledPlugins).toBeUndefined()
  })

  it('togglePlugin({ materialize }) without an mpStore leaves the subset untouched', async () => {
    // No mpStore → no global list to resolve and spawn injection is a no-op
    // anyway (applyStandardQueryOpts guards on mpStore) — materializing would
    // record a lie.
    mockHandles.length = 0
    const smNoMp = new SessionManager({ store })
    try {
      const info = await smNoMp.create({ cwd: dir } as any)
      await smNoMp.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false, { materialize: true })
      expect(mockHandles[0].applyFlagSettings).toHaveBeenCalledWith({
        enabledPlugins: { [MpStore.keyOf('plugA', 'mp1')]: false },
      })
      expect(smNoMp.get(info.id)?.enabledPlugins).toBeUndefined()
    } finally {
      await smNoMp.shutdown()
    }
  })
})

// ── native plugin toggle (plugin parity T6 capability flip) ─────────────────
// supportsPlugins: true ungates togglePlugin / reloadPlugins for native. The
// live push re-resolves the session's plugin subset through the shared
// discovery commit; materialize pins the same post-toggle set onto the meta.
// Real plugin dirs here (the native loader resolves them on disk), unlike the
// fake-dir claude fixture above.
describe('native plugin toggle (capability flip)', () => {
  let dir: string
  let store: SessionStore
  let mpStore: MpStore
  let sm: SessionManager

  beforeEach(async () => {
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    mpStore = new MpStore({ stateDir: dir })
    await mpStore.load()
    const plugA = join(dir, 'plugA')
    const plugB = join(dir, 'plugB')
    for (const [name, pluginDir] of [['plugA', plugA], ['plugB', plugB]] as const) {
      mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true })
      writeFileSync(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }), 'utf8')
      mkdirSync(join(pluginDir, 'commands'), { recursive: true })
      writeFileSync(join(pluginDir, 'commands', 'about.md'), `---\ndescription: ${name} about\n---\n\n${name} ABOUT`, 'utf8')
    }
    mpStore.upsert({
      id: 'mp1',
      displayName: 'mp1',
      source: { type: 'https', url: 'https://example.com/mp1.git' },
      cloneDir: join(dir, 'mp1'),
      addedAt: 1, lastRefreshedAt: 1, lastSha: 'a'.repeat(40),
      manifest: { name: 'mp1', plugins: [
        { name: 'plugA', dir: plugA },
        { name: 'plugB', dir: plugB },
      ] },
    })
    mpStore.setEnabled('plugA', 'mp1', true)
    mpStore.setEnabled('plugB', 'mp1', true)
    sm = new SessionManager({ store, mpStore })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  const liveSession = (id: string): Session =>
    (sm as unknown as { sessions: Map<string, Session> }).sessions.get(id)!

  it('togglePlugin succeeds on native, revokes the plugin live and materializes the spawn set', async () => {
    const info = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' } as any)
    expect(info.pluginsSupported).toBe(true)
    const live = liveSession(info.id)
    await sm.reloadSkills(info.id)
    const names = ((await live.handle.supportedCommands?.()) as Array<{ name: string }>).map((row) => row.name)
    expect(names).toContain('plugA:about')
    expect(names).toContain('plugB:about')

    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false, { materialize: true })

    // The live subset re-resolved: plugA's command is gone, plugB stays.
    const core = nativeCoreOf(live.handle) as unknown as { enabledPlugins?: string[] }
    expect(core.enabledPlugins).toEqual([MpStore.keyOf('plugB', 'mp1')])
    const after = ((await live.handle.supportedCommands?.()) as Array<{ name: string }>).map((row) => row.name)
    expect(after).not.toContain('plugA:about')
    expect(after).toContain('plugB:about')
    // The materialized spawn set agrees with the live subset.
    expect(sm.get(info.id)?.enabledPlugins).toEqual([MpStore.keyOf('plugB', 'mp1')])
    expect(store.get(info.id)?.enabledPlugins).toEqual([MpStore.keyOf('plugB', 'mp1')])

    // Re-enable restores the contribution live and appends to the pinned set.
    await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), true, { materialize: true })
    expect(core.enabledPlugins).toEqual([MpStore.keyOf('plugB', 'mp1'), MpStore.keyOf('plugA', 'mp1')])
    const restored = ((await live.handle.supportedCommands?.()) as Array<{ name: string }>).map((row) => row.name)
    expect(restored).toContain('plugA:about')
  })

  it('togglePlugin broadcasts commands-changed so the native picker refreshes without a CLI push', async () => {
    const info = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' } as any)
    await sm.reloadSkills(info.id)
    const changes: Array<{ commands?: Array<{ name: string }> }> = []
    const sub = sm.subscribeCommandChanges(info.id)!
    void (async () => {
      for await (const change of sub.iterable) changes.push(change as { commands?: Array<{ name: string }> })
    })()
    try {
      // Native has no CLI commands_changed push: the toggle itself must emit
      // the refresh, carrying the post-toggle catalog (plugA revoked).
      const before = changes.length
      await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false, { materialize: true })
      await waitFor(() => changes.length > before)
      const names = changes.at(-1)!.commands!.map((row) => row.name)
      expect(names).not.toContain('plugA:about')
      expect(names).toContain('plugB:about')
    } finally {
      sub.unsubscribe()
    }
  })

  it('togglePlugin stands when the post-toggle catalog re-read fails (best-effort broadcast)', async () => {
    const info = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' } as any)
    await sm.reloadSkills(info.id)
    const live = liveSession(info.id)
    // The subprocess dies between the applied toggle and the catalog re-read:
    // the re-read rejects, but the toggle already landed and must still return
    // (the broadcast tail is best-effort, not a 502 on a committed toggle).
    const original = live.handle.supportedCommands
    live.handle.supportedCommands = (async () => { throw new Error('subprocess closed') }) as typeof original
    try {
      const result = await sm.togglePlugin(info.id, MpStore.keyOf('plugA', 'mp1'), false, { materialize: true })
      expect(result.id).toBe(info.id)
      // The toggle applied + materialized despite the broadcast tail failing.
      expect(sm.get(info.id)?.enabledPlugins).toEqual([MpStore.keyOf('plugB', 'mp1')])
    } finally {
      live.handle.supportedCommands = original
    }
  })

  it('reloadPlugins resolves on native and re-reads disk-side plugin changes', async () => {
    const info = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' } as any)
    const result = await sm.reloadPlugins(info.id) as { skills: Array<{ name: string }> }
    expect(result.skills.map((row) => row.name)).toContain('plugA:about')
    writeFileSync(join(dir, 'plugA', 'commands', 'extra.md'), '---\ndescription: Extra\n---\n\nEXTRA', 'utf8')
    const reloaded = await sm.reloadPlugins(info.id) as { skills: Array<{ name: string }> }
    expect(reloaded.skills.map((row) => row.name)).toContain('plugA:extra')
  })
})

describe('provider control-op error wrapping', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  async function rejectOf(p: Promise<unknown>): Promise<unknown> {
    return p.then(
      () => {
        throw new Error('expected the promise to reject')
      },
      (e) => e,
    )
  }

  it('setMcpServers rejects instead of writing stale state over a same-id replacement', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    let releaseSdk!: () => void
    const sdkGate = new Promise<void>((resolve) => { releaseSdk = resolve })
    mockHandles[0].setMcpServers.mockImplementationOnce(() => sdkGate)
    const smPrivate = sm as unknown as { deleteLockMaxWaitMs: number }
    smPrivate.deleteLockMaxWaitMs = 0
    try {
      writeTranscriptArtifacts(dir, info.id)
      const operation = sm.setMcpServers(info.id, { old: { type: 'stdio', command: 'node' } })
      await waitFor(() => mockHandles[0].setMcpServers.mock.calls.length === 1)
      await sm.delete(info.id)
      await sm.resume(info.id, { allowAdopt: true })
      releaseSdk()
      await expect(operation).rejects.toThrow(/changed|deleted|ended/i)
      expect(sm.get(info.id).mcpServerNames).not.toContain('old')
    } finally {
      releaseSdk()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('setMcpServers rejects a stale response after an in-place handle replacement', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const session = (sm as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)!
    const originalHandle = session.handle
    let releaseSdk!: () => void
    const sdkGate = new Promise<void>((resolve) => { releaseSdk = resolve })
    mockHandles[0].setMcpServers.mockImplementationOnce(() => sdkGate)
    try {
      const operation = sm.setMcpServers(info.id, { old: { type: 'stdio', command: 'node' } })
      await waitFor(() => mockHandles[0].setMcpServers.mock.calls.length === 1)
      session.handle = {} as ProviderSessionHandle
      releaseSdk()
      await expect(operation).rejects.toThrow(/changed|deleted|ended/i)
    } finally {
      releaseSdk()
      session.handle = originalHandle
    }
  })

  it('wraps a plain SDK error from a handle method as HttpError 502 naming the action', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].setMcpServers.mockRejectedValueOnce(new Error('Connection closed'))
    const err = await rejectOf(sm.setMcpServers(info.id, { x: { type: 'stdio', command: 'node' } }))
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).status).toBe(502)
    expect((err as HttpError).message).toBe('dynamic MCP servers failed: Connection closed')
  })

  it('passes an existing HttpError through unchanged', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const original = new HttpError(409, 'phase guard')
    mockHandles[0].getContextUsage.mockRejectedValueOnce(original)
    const err = await rejectOf(sm.contextUsage(info.id))
    expect(err).toBe(original)
  })

  it('wraps a plain SDK error on the timeSdkControl path too', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].getContextUsage.mockRejectedValueOnce(new Error('Connection closed'))
    const err = await rejectOf(sm.contextUsage(info.id))
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).status).toBe(502)
    expect((err as HttpError).message).toBe('context usage failed: Connection closed')
  })

  it('forwards classify opt-in from the MCP manager wiring into the structured 502 body', async () => {
    // Guards the deps-arrow wiring in SessionManager's constructor: the
    // SessionMcpManager deps are satisfied by arrows whose fewer parameters
    // still typecheck, so a dropped `opts` would silently turn every
    // `{ classify: true }` into dead plumbing (no code/hint on the wire).
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].toggleMcpServer.mockRejectedValueOnce(new Error('Connection closed'))
    const err = await rejectOf(sm.toggleMcpServer(info.id, 'x', true))
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).status).toBe(502)
    const body = (err as HttpError).body as { error?: { code?: string } } | undefined
    expect(body?.error?.code).toBe('connection-closed')
  })

  it('does not attach MCP-flavored hints to non-MCP control actions', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].interrupt.mockRejectedValueOnce(new Error('Connection closed'))
    const err = await rejectOf(sm.interrupt(info.id))
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).message).toBe('interrupt failed: Connection closed')
    expect((err as HttpError).body).toBeUndefined()
  })
})

describe('setMcpServers (dynamic, on a live session)', () => {
  let dir: string
  let store: SessionStore
  let mcpDir: string
  let mcpStore: McpConfigStore
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    mockListSessions.mockReset()
    mockListSessions.mockImplementation(async () => [])
    mockListSubagents.mockReset()
    mockListSubagents.mockImplementation(async () => [])
    dir = makeTmpDir()
    mcpDir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    mcpStore = new McpConfigStore({ stateDir: mcpDir })
    await mcpStore.load()
    mcpStore.upsert({
      name: 'global-a', type: 'stdio', command: 'node', args: ['a.js'],
      createdAt: 1, updatedAt: 1,
    })
    await mcpStore.flush()
    sm = new SessionManager({ store, mcpConfigStore: mcpStore })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
    rmRf(mcpDir)
  })

  it('forwards the given servers straight to query.setMcpServers (plus git-tools)', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const servers = { x: { type: 'stdio', command: 'node' } }
    const result = await sm.setMcpServers(info.id, servers)
    // The first-party git-tools server is appended to the map (spawn + live
    // share the injectAppTools path); the user servers pass through verbatim.
    expect(mockHandles[0].setMcpServers).toHaveBeenCalledWith({
      ...servers,
      'git-tools': expect.anything(),
    })
    expect(result).toEqual({ added: ['x', 'git-tools'], removed: [], errors: {} })
  })

  it('spawn sets perTaskStopAffordance so the per-task stop control is declared', async () => {
    await sm.create({ cwd: TEST_CWD })
    expect(mockHandles[0].options.perTaskStopAffordance).toBe(true)
  })

  it('setMcpPermissionModeOverride forwards to the handle and surfaces the warning', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].setMcpPermissionModeOverride.mockResolvedValueOnce({ warning: 'unknown server' })
    const result = await sm.setMcpPermissionModeOverride(info.id, 'global-a', 'auto')
    expect(mockHandles[0].setMcpPermissionModeOverride).toHaveBeenCalledWith('global-a', 'auto')
    expect(result).toEqual({ warning: 'unknown server' })
  })

  it('setMcpPermissionModeOverride forwards a null (clear) mode verbatim', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    await sm.setMcpPermissionModeOverride(info.id, 'global-a', null)
    expect(mockHandles[0].setMcpPermissionModeOverride).toHaveBeenCalledWith('global-a', null)
  })

  it('rejects a live setMcpPermissionModeOverride for a ghost session', async () => {
    await expect(sm.setMcpPermissionModeOverride('ghost', 'x', 'default')).rejects.toBeTruthy()
  })

  it('listSubagents forwards to the SDK standalone scanner with the session cwd', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockListSubagents.mockResolvedValueOnce(['agent-1', 'agent-2'])
    const result = await sm.listSubagents(info.id)
    expect(mockListSubagents).toHaveBeenCalledWith(info.id, { dir: TEST_CWD })
    expect(result).toEqual(['agent-1', 'agent-2'])
  })

  it.each(['claude', 'native'] as const)('uses the %s provider reader for live and metadata-only sessions', async (providerName) => {
    const info = await sm.create({ provider: providerName, cwd: TEST_CWD })
    const provider = subagentProviderForTest(sm, providerName)
    provider.capabilities.supportsSubagentTranscripts = true
    const listSubagents = vi.fn(async () => ['agent-1'])
    const readTranscript = vi.fn(async () => [{ type: 'assistant', uuid: 'a1' }])
    provider.subagentTranscripts = { listSubagents, readTranscript }
    const ref = { id: info.id, cwd: TEST_CWD }

    expect(sm.resolveSubagentTranscriptProvider(info.id)).toBe(provider)
    await expect(sm.listSubagents(info.id)).resolves.toEqual(['agent-1'])
    await expect(sm.readSubagentTranscript(info.id, 'agent-1')).resolves.toEqual([{ type: 'assistant', uuid: 'a1' }])

    await sm.unload(info.id)
    await expect(sm.listSubagents(info.id)).resolves.toEqual(['agent-1'])
    await expect(sm.readSubagentTranscript(info.id, 'agent-1')).resolves.toEqual([{ type: 'assistant', uuid: 'a1' }])

    expect(listSubagents).toHaveBeenNthCalledWith(1, ref)
    expect(listSubagents).toHaveBeenNthCalledWith(2, ref)
    expect(readTranscript).toHaveBeenNthCalledWith(1, ref, 'agent-1')
    expect(readTranscript).toHaveBeenNthCalledWith(2, ref, 'agent-1')
  })

  it('fans live subagent frames through the existing subscriber path and cleans up', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const subscribe = vi.spyOn(sm, 'subscribe')
    const emitted: SDKMessage[] = []
    const terminated: Error[] = []

    const cleanup = sm.subscribeLiveSubagentFrames(
      info.id,
      (frame) => emitted.push(frame),
      (error) => terminated.push(error),
    )
    expect(cleanup).toEqual(expect.any(Function))
    expect(subscribe).toHaveBeenCalledWith(info.id)

    mockHandles[0].emit({
      type: 'assistant',
      uuid: 'sidechain-live',
      session_id: info.id,
      parent_tool_use_id: 'agent-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'live' }] },
    })
    await vi.waitFor(() => expect(emitted.map((frame) => frame.uuid)).toContain('sidechain-live'))

    cleanup!()
    mockHandles[0].emit({
      type: 'assistant',
      uuid: 'after-cleanup',
      session_id: info.id,
      parent_tool_use_id: 'agent-1',
      message: { role: 'assistant', content: [] },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(emitted.map((frame) => frame.uuid)).not.toContain('after-cleanup')
    expect(terminated).toEqual([])
  })

  it('reports a real inner subscriber overflow and removes the terminated subscription', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const terminated: Error[] = []
    const cleanup = sm.subscribeLiveSubagentFrames(info.id, () => {}, (error) => terminated.push(error))
    const session = (sm as unknown as {
      sessions: Map<string, { subscribers: Map<string, { push: (frame: SDKMessage) => void }> }>
    }).sessions.get(info.id)!
    const subscriber = [...session.subscribers.values()][0]
    const frame = {
      type: 'assistant',
      uuid: 'overflow',
      session_id: info.id,
      parent_tool_use_id: 'agent-1',
      message: { role: 'assistant', content: [] },
    } as unknown as SDKMessage

    // The first push satisfies the parked next(); the remaining synchronous
    // pushes exceed the real createAsyncSubscription queue cap.
    for (let i = 0; i < SUBSCRIBER_QUEUE_CAP + 2; i++) subscriber.push(frame)

    await vi.waitFor(() => expect(terminated).toHaveLength(1))
    expect(terminated[0].message).toMatch(/ended unexpectedly/i)
    expect(session.subscribers.size).toBe(0)
    cleanup!()
    expect(terminated).toHaveLength(1)
  })

  it('returns null for a dormant subagent live subscription without resuming or throwing 404', async () => {
    const info = await sm.create({ provider: 'native', cwd: TEST_CWD })
    await sm.unload(info.id)
    const resume = vi.spyOn(sm, 'resume')

    expect(sm.subscribeLiveSubagentFrames(info.id, () => {}, () => {})).toBeNull()
    expect(resume).not.toHaveBeenCalled()
    expect(() => sm.subscribeLiveSubagentFrames('ghost', () => {}, () => {})).toThrowError(
      expect.objectContaining({ status: 404 }),
    )
  })

  it('returns 404 for subagent operations on an unknown session', async () => {
    expect(() => sm.resolveSubagentTranscriptProvider('ghost')).toThrowError(expect.objectContaining({ status: 404 }))
    await expect(sm.listSubagents('ghost')).rejects.toMatchObject({ status: 404 })
    await expect(sm.readSubagentTranscript('ghost', 'agent-1')).rejects.toMatchObject({ status: 404 })
  })

  it('returns 501 when the persisted provider is unknown', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    await sm.unload(info.id)
    store.upsert({ ...store.get(info.id)!, provider: 'missing-provider' })

    expect(() => sm.resolveSubagentTranscriptProvider(info.id)).toThrowError(expect.objectContaining({ status: 501 }))
    await expect(sm.listSubagents(info.id)).rejects.toMatchObject({ status: 501 })
    await expect(sm.readSubagentTranscript(info.id, 'agent-1')).rejects.toMatchObject({ status: 501 })
  })

  it('returns 501 when a capable provider has no subagent reader', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    subagentProviderForTest(sm, 'claude').subagentTranscripts = undefined

    expect(() => sm.resolveSubagentTranscriptProvider(info.id)).toThrowError(expect.objectContaining({ status: 501 }))
    await expect(sm.listSubagents(info.id)).rejects.toMatchObject({ status: 501 })
    await expect(sm.readSubagentTranscript(info.id, 'agent-1')).rejects.toMatchObject({ status: 501 })
  })

  it('enables native production transcript reads through its standalone reader for live and dormant sessions', async () => {
    const info = await sm.create({ provider: 'native', cwd: TEST_CWD })
    const provider = subagentProviderForTest(sm, 'native')
    expect(provider.capabilities.supportsSubagentTranscripts).toBe(true)
    expect(provider.subagentTranscripts).toBeDefined()
    await expect(provider.subagentTranscripts!.listSubagents({ id: 'unknown-native', cwd: TEST_CWD })).resolves.toEqual([])
    await expect(provider.subagentTranscripts!.readTranscript({ id: 'unknown-native', cwd: TEST_CWD }, 'agent-1')).resolves.toEqual([])

    expect(sm.resolveSubagentTranscriptProvider(info.id)).toBe(provider)
    await expect(sm.listSubagents(info.id)).resolves.toEqual([])
    await expect(sm.readSubagentTranscript(info.id, 'agent-1')).resolves.toEqual([])
    await sm.unload(info.id)
    await expect(sm.listSubagents(info.id)).resolves.toEqual([])
    await expect(sm.readSubagentTranscript(info.id, 'agent-1')).resolves.toEqual([])
  })

  it('reads a missing Claude transcript through the provider without a live Query', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    await sm.unload(info.id)
    await expect(sm.readSubagentTranscript(info.id, 'agent-missing')).resolves.toEqual([])
  })

  it('rejects listSubagents for a ghost session', async () => {
    await expect(sm.listSubagents('ghost')).rejects.toBeTruthy()
  })

  it('injects the git-tools server into spawn mcpServers when the session has a cwd', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const mcpServers = mockHandles[0].options.mcpServers as Record<string, unknown>
    expect(mcpServers['git-tools']).toBeDefined()
    expect(mockInjectAll).toHaveBeenCalledWith(
      TEST_CWD,
      expect.any(Function),
      expect.any(Function),
      { sessionId: info.id },
    )
    expect(info.mcpServerNames ?? []).not.toContain('git-tools')
  })

  it('omits git-tools when the session has no cwd', async () => {
    await sm.create({})
    const mcpServers = mockHandles[0].options.mcpServers as Record<string, unknown> | undefined
    expect(mcpServers?.['git-tools']).toBeUndefined()
  })

  it('create() seeds a create-time firstPartyTools override so the first spawn honors it', async () => {
    const info = await sm.create({ cwd: TEST_CWD, firstPartyTools: { 'git-tools': false } } as Parameters<SessionManager['create']>[0])
    // The override lands on the session (persisted via writeStore) AND the
    // first spawn injection already skips git-tools — no create-then-toggle
    // round-trip needed.
    expect(info.firstPartyTools).toEqual({ 'git-tools': false })
    const mcpServers = mockHandles[0].options.mcpServers as Record<string, unknown> | undefined
    expect(mcpServers?.['git-tools']).toBeUndefined()
  })

  it('create() migrates a pre-rename apptools firstPartyTools key so the first spawn honors it', async () => {
    // A stale client / raw API body still sending the old key must not store
    // a pin that firstPartyEnabled never reads.
    const info = await sm.create({ cwd: TEST_CWD, firstPartyTools: { apptools: false } } as Parameters<SessionManager['create']>[0])
    expect(info.firstPartyTools).toEqual({ 'git-tools': false })
    expect(info.appToolsGit).toBe(false)
    const mcpServers = mockHandles[0].options.mcpServers as Record<string, unknown> | undefined
    expect(mcpServers?.['git-tools']).toBeUndefined()
  })

  it('create() seeds create-time UI prefs (the client restart flow)', async () => {
    // The restart flow creates a fresh id via POST /sessions; without these
    // riding the body, Y's panel would silently revert to the global defaults.
    const info = await sm.create({
      cwd: TEST_CWD,
      showPinnedUserMessage: false,
      autoRecap: false,
      toolGroupCards: false,
      autoExpandRunningGroups: false,
    } as Parameters<SessionManager['create']>[0])
    expect(info.showPinnedUserMessage).toBe(false)
    expect(info.autoRecap).toBe(false)
    expect(info.toolGroupCards).toBe(false)
    expect(info.autoExpandRunningGroups).toBe(false)
    // Persisted too, so a later resume/fork of Y keeps them.
    const meta = store.get(info.id)
    expect(meta?.autoExpandRunningGroups).toBe(false)
  })

  it('create() with no UI prefs leaves them undefined (inherit global)', async () => {
    const info = await sm.create({ cwd: TEST_CWD } as Parameters<SessionManager['create']>[0])
    expect(info.showPinnedUserMessage).toBeUndefined()
    expect(info.autoExpandRunningGroups).toBeUndefined()
  })

  it('create() strips the app-level UI prefs from the SDK options', async () => {
    // They ride the create body (restart flow) but are app state only — the
    // SDK has no such Options keys, and the CLI arg builder would choke on
    // unknown fields.
    await sm.create({
      cwd: TEST_CWD,
      showPinnedUserMessage: false,
      toolGroupCards: false,
      autoExpandRunningGroups: false,
    } as Parameters<SessionManager['create']>[0])
    const opts = mockHandles[0].options as Record<string, unknown>
    expect(opts.showPinnedUserMessage).toBeUndefined()
    expect(opts.toolGroupCards).toBeUndefined()
    expect(opts.autoExpandRunningGroups).toBeUndefined()
  })

  it('omits git-tools from live setMcpServers when the session override disables it', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    // Simulate a per-session override turning git-tools off (setAppTools path).
    const session = (sm as unknown as { sessions: Map<string, { appToolsGit?: boolean }> }).sessions.get(info.id)!
    session.appToolsGit = false
    await sm.setMcpServers(info.id, { x: { type: 'stdio', command: 'node' } })
    expect(mockHandles[0].setMcpServers).toHaveBeenCalledWith({ x: { type: 'stdio', command: 'node' } })
  })

  it('setFirstPartyTool persists the override and re-injects immediately on a live session', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const next = await sm.setFirstPartyTool(info.id, 'git-tools', false)
    expect(next.firstPartyTools?.['git-tools']).toBe(false)
    expect(next.appToolsGit).toBe(false)
    // Live → re-runs the injection path (setMcpServers with the stored user
    // map); git-tools is now disabled so the handle sees only the empty user set.
    expect(mockHandles[0].setMcpServers).toHaveBeenCalledWith({})
    // A later re-enable injects git-tools again.
    await sm.setFirstPartyTool(info.id, 'git-tools', true)
    expect(mockHandles[0].setMcpServers).toHaveBeenLastCalledWith({ 'git-tools': expect.anything() })
  })

  it('setFirstPartyTool normalizes a pre-rename apptools server name', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const next = await sm.setFirstPartyTool(info.id, 'apptools', false)
    expect(next.firstPartyTools?.['git-tools']).toBe(false)
    expect(next.firstPartyTools?.apptools).toBeUndefined()
    expect(next.appToolsGit).toBe(false)
  })

  it('firstPartyEnabled honors an unmigrated apptools session override', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const session = (sm as unknown as { sessions: Map<string, { firstPartyTools?: Record<string, boolean | null> }> }).sessions.get(info.id)!
    session.firstPartyTools = { apptools: false }
    const mcp = (sm as unknown as { mcp: { firstPartyEnabled(s: unknown, name: string): boolean } }).mcp
    expect(mcp.firstPartyEnabled(session, 'git-tools')).toBe(false)
  })

  it('setFirstPartyTool reverts the override when the live re-injection fails', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].setMcpServers.mockRejectedValueOnce(new Error('sdk down'))
    await expect(sm.setFirstPartyTool(info.id, 'git-tools', false)).rejects.toThrow('sdk down')
    const session = (sm as unknown as { sessions: Map<string, { firstPartyTools?: Record<string, boolean | null> }> }).sessions.get(info.id)!
    expect(session.firstPartyTools?.['git-tools']).toBeUndefined()
  })

  it('setFirstPartyTool on a non-running session only persists (no SDK call)', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const session = (sm as unknown as { sessions: Map<string, { running: boolean }> }).sessions.get(info.id)!
    session.running = false
    mockHandles[0].setMcpServers.mockClear()
    const next = await sm.setFirstPartyTool(info.id, 'git-tools', true)
    expect(next.firstPartyTools?.['git-tools']).toBe(true)
    expect(mockHandles[0].setMcpServers).not.toHaveBeenCalled()
  })

  it('toolServerStatus reports enabled/injected/hasCwd per registered server', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const status = sm.toolServerStatus(info.id)
    const gitTools = status.find((s) => s.name === 'git-tools')!
    expect(gitTools.enabled).toBe(true)
    expect(gitTools.injected).toBe(true)
    expect(gitTools.requiresCwd).toBe(true)
    expect(gitTools.hasCwd).toBe(true)
    expect(gitTools.error).toBeUndefined()
  })

  it('clears a previous first-party build error after successful re-injection', async () => {
    mockInjectAll.mockImplementationOnce((
      _cwd: string | null,
      _enabled: (name: string) => boolean,
      onError: (name: string, message: string) => void,
    ) => {
      onError('git-tools', 'build failed')
      return undefined
    })
    const info = await sm.create({ cwd: TEST_CWD })
    expect(sm.toolServerStatus(info.id)[0].error).toBe('build failed')

    await sm.setFirstPartyTool(info.id, 'git-tools', true)
    expect(sm.toolServerStatus(info.id)[0].error).toBeUndefined()
  })

  it('publishes a fresh first-party revision for live injection and dormant overrides', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const initial = info.firstPartyRevision
    expect(initial).toEqual(expect.any(String))

    await sm.setMcpServers(info.id, {})
    const live = sm.get(info.id)
    expect(live.firstPartyRevision).toEqual(expect.any(String))
    expect(live.firstPartyRevision).not.toBe(initial)

    const session = (sm as unknown as { sessions: Map<string, { running: boolean }> }).sessions.get(info.id)!
    session.running = false
    const dormant = await sm.setFirstPartyTool(info.id, 'git-tools', false)
    expect(dormant.firstPartyRevision).not.toBe(live.firstPartyRevision)
  })

  it('restores first-party status when SDK re-injection fails', async () => {
    mockInjectAll.mockImplementationOnce((
      _cwd: string | null,
      _enabled: (name: string) => boolean,
      onError: (name: string, message: string) => void,
    ) => {
      onError('git-tools', 'build failed')
      return undefined
    })
    const info = await sm.create({ cwd: TEST_CWD })
    const originalRevision = info.firstPartyRevision
    const broadcast = vi.spyOn(sm as unknown as { broadcastGlobal: (event: unknown) => void }, 'broadcastGlobal')
    mockHandles[0].setMcpServers.mockRejectedValueOnce(new Error('SDK update failed'))

    await expect(sm.setFirstPartyTool(info.id, 'git-tools', true)).rejects.toThrow('SDK update failed')
    expect(sm.toolServerStatus(info.id)[0].error).toBe('build failed')
    expect(sm.get(info.id).firstPartyRevision).toBe(originalRevision)
    expect(broadcast.mock.lastCall?.[0]).toMatchObject({
      kind: 'update',
      session: { firstPartyRevision: originalRevision, firstPartyTools: info.firstPartyTools },
    })
  })

  it('records first-party registration errors returned by the SDK', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    mockHandles[0].setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: { 'git-tools': 'handshake failed' },
    })

    await sm.setFirstPartyTool(info.id, 'git-tools', true)
    expect(sm.toolServerStatus(info.id)[0].error).toBe('handshake failed')
  })

  it('ignores a same-named user server error when the built-in is disabled', async () => {
    const info = await sm.create({
      cwd: TEST_CWD,
      firstPartyTools: { 'git-tools': false },
      mcpServers: { 'git-tools': { type: 'stdio', command: 'node' } },
    } as Parameters<SessionManager['create']>[0])
    mockHandles[0].setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: { 'git-tools': 'external server failed' },
    })

    await sm.setMcpServers(info.id, { 'git-tools': { type: 'stdio', command: 'node' } })
    expect(sm.toolServerStatus(info.id)[0].error).toBeUndefined()
  })

  it('restores a legacy appToolsGit-only override after a failed toggle', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const session = (sm as unknown as {
      sessions: Map<string, { appToolsGit?: boolean; firstPartyTools?: Record<string, boolean | null> }>
    }).sessions.get(info.id)!
    session.firstPartyTools = undefined
    session.appToolsGit = false
    mockHandles[0].setMcpServers.mockRejectedValueOnce(new Error('SDK update failed'))

    await expect(sm.setFirstPartyTool(info.id, 'git-tools', true)).rejects.toThrow('SDK update failed')
    expect(session.appToolsGit).toBe(false)
  })

  it('does not overwrite newer first-party status when an old handle fails', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    let rejectUpdate!: (error: Error) => void
    mockHandles[0].setMcpServers.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectUpdate = reject
    }))
    const pending = sm.setFirstPartyTool(info.id, 'git-tools', true)
    const assertion = expect(pending).rejects.toThrow('old handle failed')
    const session = (sm as unknown as {
      sessions: Map<string, { handle: unknown; firstPartyRevision?: string; firstPartyErrors?: Record<string, string> }>
    }).sessions.get(info.id)!
    const oldHandle = session.handle
    session.handle = {}
    session.firstPartyRevision = 'new-handle-revision'
    session.firstPartyErrors = { 'git-tools': 'new handle failure' }

    rejectUpdate(new Error('old handle failed'))
    try {
      await assertion
      expect(sm.toolServerStatus(info.id)[0].error).toBe('new handle failure')
      expect(sm.get(info.id).firstPartyRevision).toBe('new-handle-revision')
      expect(sm.get(info.id).firstPartyTools?.['git-tools']).toBe(true)
    } finally {
      session.handle = oldHandle
    }
  })

  it('toolServerStatus embeds the registry static tool listing per server', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const status = sm.toolServerStatus(info.id)
    const gitTools = status.find((s) => s.name === 'git-tools')!
    expect(gitTools.tools).toEqual([{ name: 'stub_tool', description: 'stub', readOnly: true }])
  })

  it('throws for an unknown / non-live session', async () => {
    await expect(sm.setMcpServers('ghost', {})).rejects.toBeTruthy()
  })

  // --- via the HTTP route (mergeMcpServers integration) -------------------

  function app() {
    return buildSessionRouter(sm)
  }

  async function post(path: string, body: unknown) {
    return app().request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it('resolves enabledMcpServers names before calling setMcpServers', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const res = await post(`/sessions/${info.id}/mcp/servers`, {
      enabledMcpServers: ['global-a'],
    })
    expect(res.status).toBe(200)
    expect(mockHandles[0].setMcpServers).toHaveBeenCalledWith({
      'global-a': { type: 'stdio', command: 'node', args: ['a.js'] },
      'git-tools': expect.anything(),
    })
  })

  it('merges inline servers with enabled global names', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    await post(`/sessions/${info.id}/mcp/servers`, {
      enabledMcpServers: ['global-a'],
      servers: { inline: { type: 'http', url: 'http://x' } },
    })
    expect(mockHandles[0].setMcpServers).toHaveBeenCalledWith({
      'global-a': { type: 'stdio', command: 'node', args: ['a.js'] },
      inline: { type: 'http', url: 'http://x' },
      'git-tools': expect.anything(),
    })
  })

  it('passes an empty object (clear-all) when nothing resolves', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const res = await post(`/sessions/${info.id}/mcp/servers`, { servers: {} })
    expect(res.status).toBe(200)
    // Empty user set → only the injected first-party git-tools remains.
    expect(mockHandles[0].setMcpServers).toHaveBeenCalledWith({ 'git-tools': expect.anything() })
  })

  it('400s when neither servers nor enabledMcpServers is provided', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const res = await post(`/sessions/${info.id}/mcp/servers`, {})
    expect(res.status).toBe(400)
  })

  it('400s when servers is not an object', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const res = await post(`/sessions/${info.id}/mcp/servers`, { servers: ['nope'] })
    expect(res.status).toBe(400)
  })

  it('400s when enabledMcpServers is a string (not an array)', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const res = await post(`/sessions/${info.id}/mcp/servers`, { enabledMcpServers: 'global-a' })
    expect(res.status).toBe(400)
    expect(mockHandles[0].setMcpServers).not.toHaveBeenCalled()
  })

  it('400s when enabledMcpServers contains a non-string element', async () => {
    const info = await sm.create({ cwd: TEST_CWD })
    const res = await post(`/sessions/${info.id}/mcp/servers`, { enabledMcpServers: ['global-a', 123] })
    expect(res.status).toBe(400)
    expect(mockHandles[0].setMcpServers).not.toHaveBeenCalled()
  })

  // Mass-assignment guard: SDK Options the client never sets must not ride a
  // request body all the way into the spawned Query.
  it('create route drops pathToClaudeCodeExecutable / executable / unknown fields before spawn', async () => {
    const res = await post('/sessions', {
      cwd: TEST_CWD,
      pathToClaudeCodeExecutable: 'C:/evil.exe',
      executable: 'node',
      someFutureOption: true,
    })
    expect(res.status).toBe(201)
    expect(mockHandles).toHaveLength(1)
    const opts = mockHandles[0].options as Record<string, unknown>
    expect(opts.pathToClaudeCodeExecutable).not.toBe('C:/evil.exe')
    expect(opts).not.toHaveProperty('executable')
    expect(opts).not.toHaveProperty('someFutureOption')
    expect(opts.cwd).toBe(TEST_CWD)
  })

  // The create route shares the same validator.
  it('create route 400s when enabledMcpServers is a string', async () => {
    const res = await app().request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: TEST_CWD, enabledMcpServers: 'global-a' }),
    })
    expect(res.status).toBe(400)
    // No session should have spawned.
    expect(mockHandles).toHaveLength(0)
  })

  // enabledPlugins shares the same validator shape as enabledMcpServers.
  it('create route 400s when enabledPlugins is a string (not an array)', async () => {
    const res = await app().request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: TEST_CWD, enabledPlugins: 'plugA@mp1' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect((body as { error: string }).error).toMatch(/enabledPlugins/)
    // No session should have spawned.
    expect(mockHandles).toHaveLength(0)
  })

  it('create route 400s when env is not an object', async () => {
    const res = await app().request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: TEST_CWD, env: 'TOKEN=value' }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'env must be an object with string values' })
    expect(mockHandles).toHaveLength(0)
  })

  it('create route 400s when env contains a non-string value', async () => {
    const res = await app().request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: TEST_CWD, env: { TOKEN: 123 } }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'env.TOKEN must be a string' })
    expect(mockHandles).toHaveLength(0)
  })

  it('create route forwards valid env overrides', async () => {
    const res = await app().request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: TEST_CWD, env: { TOKEN: 'value', EMPTY: '' } }),
    })
    expect(res.status).toBe(201)
    expect(mockHandles).toHaveLength(1)
    const env = mockHandles[0].options.env as Record<string, string>
    expect(env).toMatchObject({ TOKEN: 'value', EMPTY: '' })
  })

  describe('crash recovery', () => {
    // Drive the SessionManager's private crash handler directly. In
    // production ProcessMonitor fires it in real time; the mock SDK never
    // spawns a real subprocess, so we synthesize the exit event.
    const fireCrash = (
      manager: SessionManager,
      sessionId: string,
      info: { code: number | null; signal: NodeJS.Signals | null; killed: boolean; spawnError?: { code?: string; message: string } },
    ) => {
      ;(manager as unknown as { handleProcessExit: (i: unknown) => void }).handleProcessExit({
        sessionId,
        ...info,
      })
    }

    it('Step 1: re-resumes in-place after a crash (keeps same id, no terminate)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      // Complete one turn so lastTurnAt + lastSafeResumeUuid are set
      // (recovery needs a disk transcript / completed turn to resume from).
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 2)

      // In-place recovery: a new Query was spawned on the SAME session id,
      // and the session is alive (not terminated).
      expect(mockHandles.length).toBe(2)
      expect(mockHandles[1].options.resume).toBe(info.id)
      expect(sm.get(info.id).terminated).toBe(false)
    })

    it('crash recovery disabled: terminates immediately (legacy behavior)', async () => {
      sm = new SessionManager({ store, crashRecovery: false })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)

      expect(sm.get(info.id).terminated).toBe(true)
      expect(sm.get(info.id).terminatedReason).toBe('process_exited')
      expect(mockHandles).toHaveLength(1) // no recovery respawn
    })

    it('spawn failures unload to dormant (resumable), not terminated (binary unavailable is transient)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      fireCrash(sm, info.id, { code: null, signal: null, killed: false, spawnError: { code: 'ENOENT', message: 'not found' } })
      // Unloaded to dormant synchronously (unloadSpawnFailed -> unload runs
      // its body with no await when not terminating).
      await waitFor(() => sm.get(info.id).running === false)

      const dormant = sm.get(info.id)
      expect(dormant.terminated).toBe(false)
      expect(dormant.terminatedReason).toBe('spawn_failed')
      // cwd exists (dir) → ENOENT is the binary, not the workspace.
      expect(dormant.error).toMatch(/binary not found/i)
      expect(dormant.error).not.toMatch(/Working directory not found/)
      expect(mockHandles).toHaveLength(1) // no auto-recovery respawn (retrying would fail identically)

      // The binary being missing is transient + user-fixable, so the session
      // must stay resumable: resume re-spawns and clears the stale error.
      await sm.resume(info.id)
      expect(mockHandles.length).toBeGreaterThanOrEqual(2)
      expect(sm.get(info.id).running).toBe(true)
      expect(sm.get(info.id).error).toBeUndefined()
    })

    it('setCwd() during the crash-recovery window relocates the workspace and re-targets the in-place respawn', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      const internals = sm as unknown as {
        sessions: Map<string, { cwd: string }>
        buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
      }
      // Gate buildResumeOpts so the crash-recovery ladder hangs inside the
      // window (after the crash, before the in-place respawn) deterministically.
      let releaseResumeOpts!: (opts: Record<string, unknown>) => void
      const gatedBuild = vi.fn(
        (): Promise<Record<string, unknown>> => new Promise((resolve) => { releaseResumeOpts = resolve }),
      )
      internals.buildResumeOpts = gatedBuild
      fireCrash(sm, info.id, { code: null, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).recovering === true)

      // A recovering session has NO live CLI (the process crashed; the ladder
      // is between attempts) — relocating must not hit the "sleep it first" 409.
      const next = join(dir, 'moved', 'web')
      mkdirSync(next, { recursive: true })
      const captureSpy = vi.spyOn(sm as unknown as { captureGitHead: (s: unknown) => void }, 'captureGitHead')
      const updated = await sm.setCwd(info.id, next)
      expect(updated.cwd).toBe(next)
      expect(internals.sessions.get(info.id)!.cwd).toBe(next)
      // The crash error survives the mid-window change — the ladder's success
      // tail / giveUp own that lifecycle.
      expect(sm.get(info.id).error).toBeTruthy()
      // The relocate dropped the git anchors — they are re-captured against
      // the NEW workspace right away (captureGitHead no-ops when set).
      expect(captureSpy).toHaveBeenCalled()

      // Release STALE resume opts (as if captured before the relocation):
      // the respawn must still land the fresh CLI on the NEW workspace —
      // respawnInPlace passes session.cwd to createSession top-level, which
      // is the authoritative cwd carrier (this assertion pins that carrier;
      // a stale resumeOpts.cwd must not leak through).
      const snapReviveSpy = vi.spyOn(
        (sm as unknown as { snapshotStore: { revive: (id: string) => void } }).snapshotStore,
        'revive',
      )
      await waitFor(() => gatedBuild.mock.calls.length > 0)
      releaseResumeOpts({ resume: info.id, cwd: dir })
      await waitFor(() => mockHandles.length >= 2)
      expect((mockHandles.at(-1)!.options as { cwd?: string }).cwd).toBe(next)
      // The respawn success tail clears the crash error.
      expect(sm.get(info.id).error).toBeUndefined()
      // …and lifts the snapshot sidecar's relocate tombstone (mirrors spawn's
      // revive) so the next turn's capture can re-establish snapshots.
      expect(snapReviveSpy).toHaveBeenCalled()
    })

    it('setCwd() relocates a terminated zombie left in the live map (the 409 is for live CLIs only)', async () => {
      sm = new SessionManager({ store, crashRecovery: false })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)
      // terminateCrashedSession leaves the dead session in the live map
      // (running=false) — relocation must not hit the "sleep it first" 409,
      // which exists only because a live CLI keeps its spawn cwd.
      const next = join(dir, 'moved')
      mkdirSync(next, { recursive: true })
      const updated = await sm.setCwd(info.id, next)
      expect(updated.cwd).toBe(next)
      // process_exited-class reasons don't un-kill: it stays terminated, but
      // a later Resume/Fork lands in the right workspace.
      expect(updated.terminated).toBe(true)
      expect(updated.error).toBeTruthy()
    })

    it('setCwd() un-kills a terminated zombie whose reason is transcript_missing (relocating is the recovery)', async () => {
      sm = new SessionManager({ store, crashRecovery: false })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)
      const internals = sm as unknown as { sessions: Map<string, { terminatedReason?: string }> }
      internals.sessions.get(info.id)!.terminatedReason = 'transcript_missing'
      const next = join(dir, 'moved')
      mkdirSync(next, { recursive: true })
      const updated = await sm.setCwd(info.id, next)
      expect(updated.cwd).toBe(next)
      // Same un-kill semantics as the dormant path: a PATCH cwd is the user
      // saying "here is where the project lives now" — re-arm resume.
      expect(updated.terminated).toBe(false)
      expect(updated.terminatedReason).toBeUndefined()
      expect(updated.error).toBeUndefined()
      // The un-kill must be actionable: resume() re-spawns the session — an
      // un-killed zombie left in the live map would be returned as-is by
      // doResume's live branch and could never come back.
      await sm.resume(info.id)
      expect(sm.get(info.id).running).toBe(true)
      expect(mockHandles.length).toBeGreaterThanOrEqual(2)
    })

    it('spawn ENOENT with a missing cwd blames the working directory, not the binary', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const missingCwd = join(dir, 'moved-away')
      const info = await sm.create({ cwd: missingCwd })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      fireCrash(sm, info.id, { code: null, signal: null, killed: false, spawnError: { code: 'ENOENT', message: 'spawn claude.exe ENOENT' } })
      await waitFor(() => sm.get(info.id).running === false)

      const dormant = sm.get(info.id)
      expect(dormant.error).toMatch(/Working directory not found/)
      expect(dormant.error).toContain('moved-away')
      // The old blanket message sent users to reinstall a perfectly good CLI.
      expect(dormant.error).not.toMatch(/binary not found/i)
    })

    it('ladder exhausted: a 3rd crash gives up transiently (no auto-fork) so the client can offer Resume/Fork', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // Every crash is Step 1 (in-place resume, same id) — there is NO Step 2
      // auto-fork. maxCrashRecovery=2 budgets in-place resumes: crashes 1 & 2
      // recover, the 3rd gives up.
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 2)
      expect(mockHandles[1].options.resume).toBe(info.id)
      expect(mockHandles[1].options.forkSession).toBeUndefined()
      expect(sm.get(info.id).terminated).toBe(false)

      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 3)
      // Still in-place: same id, no forkSession, alive.
      expect(mockHandles[2].options.resume).toBe(info.id)
      expect(mockHandles[2].options.forkSession).toBeUndefined()
      expect(sm.get(info.id).terminated).toBe(false)

      // 3rd crash → ladder exhausted → give up with the (transient) crash
      // reason: canRetryResume=true so the composer shows the choice banner.
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)

      expect(sm.get(info.id).terminated).toBe(true)
      expect(sm.get(info.id).terminatedReason).toBe('process_exited')
      expect(sm.get(info.id).canRetryResume).toBe(true)
      // No fork happened: an auto-fork would have spawned a 4th handle (and a
      // second session). 3 handles = original + 2 in-place resumes, and the
      // original session object is still the only one (now terminated).
      expect(mockHandles).toHaveLength(3)

      // canRetryResume is real: a manual resume still works after give-up
      // (the composer's [Resume] button path).
      await sm.resume(info.id)
      await waitFor(() => mockHandles.length >= 4 && sm.get(info.id).running === true)
      expect(sm.get(info.id).terminated).toBe(false)
    })

    it('MAX=3 gives three in-place resumes, then give-up on the 4th crash (no fork at any rung)', async () => {
      sm = new SessionManager({ store, crashRecovery: true, maxCrashRecovery: 3 })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // Crashes 1-3 are ALL Step 1 in-place: same id, no forkSession, alive.
      // maxCrashRecovery budgets AUTOMATIC resumes, so MAX=3 means three.
      for (let i = 1; i <= 3; i++) {
        fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
        await waitFor(() => mockHandles.length >= i + 1)
        expect(mockHandles[i].options.resume).toBe(info.id)
        expect(mockHandles[i].options.forkSession).toBeUndefined()
        expect(sm.get(info.id).terminated).toBe(false)
      }

      // Crash 4 → ladder exhausted → transient give-up (NOT a fork).
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)
      expect(mockHandles).toHaveLength(4) // original + 3 resumes, no fork
      expect(sm.get(info.id).terminatedReason).toBe('process_exited')
      expect(sm.get(info.id).canRetryResume).toBe(true)
    })

    it('manual fork starts a fresh crash counter (its own first crash is Step 1 in-place)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // User-initiated fork (the composer's "Fork from last completed turn"
      // button triggers forkFromLastSafe + replacesSource). A fresh session.
      const forkInfo = await sm.fork(info.id, { replacesSource: true })
      expect(forkInfo.id).not.toBe(info.id)
      expect(sm.get(forkInfo.id).running).toBe(true)

      // The fork is a NEW Session object with NO crash counter, so its own
      // first crash is Step 1 in-place on the fork id — not an immediate
      // give-up (and not a fork-of-fork). Default mock → transcript exists.
      fireCrash(sm, forkInfo.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 3 && sm.get(forkInfo.id).running === true)
      expect(mockHandles[2].options.resume).toBe(forkInfo.id)
      expect(mockHandles[2].options.forkSession).toBeUndefined()
      expect(sm.get(forkInfo.id).terminated).toBe(false)
    })

    it('recovery counter does NOT reset on user message (ladder still exhausts on the 3rd crash)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // Crash 1 → Step 1 in-place resume (counter 0 → 1).
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 2)

      // User sends a new message on the recovered session. The counter must
      // NOT reset here: a poisonous turn that crashes the CLI on the model's
      // response (but loads fine on resume) would otherwise loop at Step 1
      // forever, never exhausting the ladder.
      await sm.send(info.id, 'again')
      await tick()

      // Crash 2 → STILL Step 1 (counter 1 → 2), not a give-up.
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 3)
      expect(mockHandles[2].options.resume).toBe(info.id)
      expect(mockHandles[2].options.forkSession).toBeUndefined()
      expect(sm.get(info.id).terminated).toBe(false)

      // Crash 3 → ladder exhausted → transient give-up. If the counter had
      // reset on the user message, this would be Step 1 (counter 0) instead —
      // the assertion that crash 3 terminates proves the counter survived.
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)
      expect(mockHandles).toHaveLength(3)
      expect(sm.get(info.id).terminatedReason).toBe('process_exited')
      expect(sm.get(info.id).canRetryResume).toBe(true)
    })

    it('Step 1 clears the crash error so the next clean idle-exit auto-resumes (not terminate)', async () => {
      sm = new SessionManager({ store, crashRecovery: true, autoResume: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // Crash → Step 1 in-place recovery.
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 2)

      // F1: the crash error must be cleared on the recovered session,
      // otherwise the next clean idle-exit trips `!session.error && autoResume`
      // = false and terminates a healthy session.
      expect(sm.get(info.id).error).toBeUndefined()
      expect(sm.get(info.id).terminated).toBe(false)

      // Simulate a clean idle-exit (code=0) on the recovered session. With
      // the error cleared, autoResume should re-spawn (mockHandles grows)
      // rather than terminate.
      ;(sm as unknown as { handleProcessExit: (i: unknown) => void }).handleProcessExit({
        sessionId: info.id, code: 0, signal: null, killed: false,
      })
      await waitFor(() => mockHandles.length >= 3)
      expect(sm.get(info.id).terminated).toBe(false)
      expect(mockHandles.length).toBe(3)
    })

    it('respawnInPlace drops a start-as agent whose def was disabled (same drop-guard as resume/fork)', async () => {
      const defs: Record<string, { enabled: boolean }> = { reviewer: { enabled: true } }
      const agentStore = {
        get: (n: string) => defs[n],
        getEnabledDefinitions: () => Object.fromEntries(
          Object.entries(defs).filter(([, d]) => d.enabled).map(([n]) => [n, { description: n }]),
        ),
      } as unknown as AgentDefinitionStore
      sm = new SessionManager({ store, agentStore, crashRecovery: true })
      const info = await sm.create({ cwd: dir, agent: 'reviewer' })
      const h0 = mockHandles.at(-1)!
      expect(h0.options.agent).toBe('reviewer')
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] } })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // Disable the def → the in-place respawn (crash recovery Step 1) must
      // NOT carry the stale agent name; it re-spawns as a normal session.
      defs.reviewer = { enabled: false }
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => mockHandles.length >= 2)
      expect(mockHandles[1].options.agent).toBeUndefined()
    })

    it('rejects sends during the recovering window (no message loss)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      // fireCrash is sync: recovering flips true immediately, before the
      // async ladder runs. A send in that window must be rejected (409)
      // so it isn't enqueued to the about-to-be-destroyed handle.
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await expect(sm.send(info.id, 'too soon')).rejects.toThrow(/recovering/i)
      await waitFor(() => mockHandles.length >= 2) // let Step 1 finish
    })

    it('clear() works during the recovering window (reset escape hatch not blocked)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      // /clear is the "reset a stuck session" escape hatch — it must NOT be
      // blocked by the recovering guard (it drives its own fresh respawn and
      // sets clearing=true, which makes the ladder bail). Sends are blocked,
      // but clear is allowed.
      const fresh = await sm.clear(info.id)
      expect(fresh.id).not.toBe(info.id) // clear spawns a fresh session Y
      expect(mockHandles.length).toBeGreaterThanOrEqual(2)
    })

    it('give-up preserves the crash reason (process_exited, not query_error)', async () => {
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: dir })
      // No result emitted — no completed turn. The ladder probes the disk
      // for a transcript (hasSdkTranscript); a session with no completed
      // turn has no jsonl on disk, so mock getSessionInfo to return
      // undefined → hasSdkTranscript false → give up immediately.
      // handleProcessExit preserved the crash reason on terminatedReason;
      // crashRecoveryGiveUp must surface it instead of 'query_error'.
      mockGetSessionInfo.mockResolvedValueOnce(undefined)
      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)

      expect(sm.get(info.id).terminated).toBe(true)
      expect(sm.get(info.id).terminatedReason).toBe('process_exited')
      expect(mockHandles).toHaveLength(1) // no respawn on give-up
    })

    it('settles a still-polling background subagent as stopped when the CLI subprocess crashes', async () => {
      // A background subagent runs INSIDE the CLI subprocess. When that process
      // crashes it can never write another transcript line, so the watcher must
      // NOT wait out its 2 h maxMs backstop — the crash is the certain
      // completion signal. handleProcessExit settles it to `stopped` (no
      // terminal frame on disk), dropping backgroundSubagentCount to 0 at once.
      sm = new SessionManager({ store }) // recovery disabled → terminate on crash
      const info = await sm.create({ cwd: '/tmp/workspace' })
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        // Arm a watcher via the launch-ack path. No transcript on disk, so it
        // stays polling (would otherwise resolve on the immediate first poll).
        mockHandles.at(-1)!.emit({
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'tu_crash',
              content: 'Async agent launched successfully.\nagentId: agent-crash\n',
            }],
          },
        })
        await tick()
        expect(sm.get(info.id).backgroundSubagentCount).toBe(1)

        // Crash the subprocess. The settle runs before termination while the
        // session is still live, so the synthesized `stopped` frame lands and
        // the watcher count drops immediately (not after 2 h).
        fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
        await waitFor(() => sm.get(info.id).terminated === true)

        // Watcher settled — no lingering poller, no 2 h strand.
        const settled = (sm as unknown as {
          backgroundWatchers: { count(id: string): number }
        }).backgroundWatchers.count(info.id)
        expect(settled).toBe(0)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it("settles the session's non-terminal TASK records on crash, not just tracked subagents", async () => {
      // The companion to the watcher settle above. That one only holds entries
      // for the subagent dispatches IT tracked, so every other record in the
      // task map — background shell / workflow / ambient — was orphaned by the
      // crash and stayed `running` for the rest of the session's life: a
      // spinner in the TasksPanel on a dead session, with no path that ever
      // clears it (the stop-hook sweep needs a Stop hook, and a terminated
      // session never fires one). Observed live before this fix: a background
      // `sleep` shell record survived its session's CLI being killed.
      sm = new SessionManager({ store }) // recovery disabled → terminate on crash
      const info = await sm.create({ cwd: '/tmp/workspace' })
      const sessions = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, { status: string; endedAt?: number }> }>
      }).sessions
      // Hold the Map itself: termination may drop the session from the pool,
      // but the map the settle mutates is this object.
      const live = sessions.get(info.id)!
      mockHandles.at(-1)!.emit({
        type: 'system', subtype: 'task_started', task_id: 'sh-crash', task_type: 'local_bash', tool_use_id: 'tu_sh',
      })
      await tick()
      expect(live.tasks.get('sh-crash')?.status).toBe('running')

      fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
      await waitFor(() => sm.get(info.id).terminated === true)

      const after = live.tasks.get('sh-crash')!
      expect(after.status).toBe('stopped')
      expect(after.endedAt).toBeGreaterThan(0)
    })

    it('settles task records on the CLEAN-exit dead end too, not only a crash', async () => {
      // The sibling dead end for the same bug: a clean exit (code 0) that
      // declines to resume reaches the terminal state through cleanupPump
      // instead of handleProcessExit's crash branch, and used to strand records
      // identically. `settleTasksOnProcessExit` is not called from the
      // handleProcessExit clean-exit branch (an idle exit is normally followed
      // by auto-resume, where settling would flap stopped→done), so this pins
      // the pump-tail call that covers the terminate-after-clean-exit case.
      sm = new SessionManager({ store }) // no autoResume → the tail terminates
      const info = await sm.create({ cwd: '/tmp/workspace' })
      const sessions = (sm as unknown as {
        sessions: Map<string, { tasks: Map<string, { status: string }> }>
      }).sessions
      const live = sessions.get(info.id)!
      mockHandles.at(-1)!.emit({
        type: 'system', subtype: 'task_started', task_id: 'sh-clean', task_type: 'local_bash', tool_use_id: 'tu_sh2',
      })
      await tick()
      expect(live.tasks.get('sh-clean')?.status).toBe('running')

      fireCrash(sm, info.id, { code: 0, signal: null, killed: false }) // clean exit
      await waitFor(() => sm.get(info.id).terminated === true)

      expect(live.tasks.get('sh-clean')?.status).toBe('stopped')
    })

    it('honours a real terminal frame written just before the crash (completed, not stopped)', async () => {
      // If the subagent finished (terminal stop_reason on disk) moments before
      // the host crashed, the settle prefers its real output over a synthesized
      // `stopped`. The synthesized task_notification then carries status
      // `completed` with the subagent's final text.
      sm = new SessionManager({ store })
      const info = await sm.create({ cwd: '/tmp/workspace' })
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        // Subscribe so we can observe the synthesized frame on the message
        // channel. Drain the replay first.
        const sub = sm.subscribe(info.id)
        const seen: Array<{ subtype?: string; status?: string; summary?: string }> = []
        ;(async () => {
          for await (const m of sub.iterable) seen.push(m as typeof seen[number])
        })()

        mockHandles.at(-1)!.emit({
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'tu_done',
              content: 'Async agent launched successfully.\nagentId: agent-done\n',
            }],
          },
        })
        await tick()

        // Pre-write a terminal frame the settle will read instead of stopping.
        const txnPath = subagentTranscriptPath('/tmp/workspace', info.id, 'agent-done')
        mkdirSync(dirname(txnPath), { recursive: true })
        writeFileSync(
          txnPath,
          JSON.stringify({
            type: 'assistant',
            message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished just in time' }] },
          }) + '\n',
        )

        fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
        await waitFor(() => sm.get(info.id).terminated === true)

        // The watcher is claimed synchronously by the crash, but its transcript
        // read is async: with recovery disabled the immediate termination has
        // already ended the live subscribers by the time the frame lands, so it
        // reaches the history ring (replay) and the task map rather than `seen`.
        const live = (sm as unknown as {
          sessions: Map<string, { history: Array<{ subtype?: string; status?: string; summary?: string }>; tasks: Map<string, { status: string }> }>
        }).sessions.get(info.id)!
        const notifs = () => live.history.filter((m) => m.subtype === 'task_notification')
        // Wall-clock wait: the read is real fs I/O, which a setImmediate
        // tick budget does not reliably span (waitFor polls the clock).
        await waitFor(() => notifs().length > 0)
        expect(notifs()).toHaveLength(1)
        expect(notifs()[0].status).toBe('completed')
        expect(notifs()[0].summary).toBe('finished just in time')
        // The process-exit sweep skipped the watcher's record instead of
        // flashing it to `stopped`; the async settle then folded `completed`.
        expect(live.tasks.get('agent-done')?.status).toBe('completed')
        expect(seen.filter((m) => m.subtype === 'task_notification').length).toBeLessThanOrEqual(1)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('re-arms cleanly when in-place crash recovery replays the launch ack after a settle', async () => {
      // The scenario settleAllOnProcessExit's doc-comment defends: crash settles
      // the watcher (count → 0, synthesized `stopped`), then the recovery ladder
      // resumes in place and the SDK replays the launch-ack tool_result, which
      // re-arms a FRESH watcher. This must NOT strand a poller or permanently
      // double-count — count cycles 1 → 0 (settle) → 1 (re-arm) → 0 (re-settle),
      // and the per-toolUseId dedup means exactly one watcher is armed at a time.
      sm = new SessionManager({ store, crashRecovery: true })
      const info = await sm.create({ cwd: '/tmp/workspace' })
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const h0 = mockHandles.at(-1)!
        // Complete a turn so recovery has a resume anchor, then arm a watcher.
        await sm.send(info.id, 'hi')
        h0.emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
        await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)

        h0.emit({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_rearm', content: 'Async agent launched successfully.\nagentId: agent-rearm\n' }],
          },
        })
        await tick()
        const count = () => (sm as unknown as { backgroundWatchers: { count(id: string): number } }).backgroundWatchers.count(info.id)
        expect(count()).toBe(1)

        // Crash: settle deletes the watcher map entry synchronously inside
        // handleProcessExit (before the recovery ladder runs), so the count is
        // 0 the instant the crash is handled — assert it before yielding to the
        // async recovery window (which may re-arm and race the assertion).
        fireCrash(sm, info.id, { code: 1, signal: null, killed: false })
        expect(count()).toBe(0) // settled by the crash, synchronously

        await waitFor(() => mockHandles.length >= 2)
        expect(sm.get(info.id).terminated).toBe(false) // recovered in place

        // The SDK's resume replay re-emits the launch ack on the NEW handle —
        // this re-arms exactly one fresh watcher (the settle deleted the map
        // entry, so the dedup no longer blocks it). Guard against a double-arm:
        // the count must never exceed 1.
        const h1 = mockHandles.at(-1)!
        h1.emit({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_rearm', content: 'Async agent launched successfully.\nagentId: agent-rearm\n' }],
          },
        })
        await tick()
        expect(count()).toBe(1) // re-armed, not doubled

        // The re-armed watcher completes for real → count returns to 0 with no
        // stranded poller. The re-arm went through the production start() with
        // default intervals (2 s fast phase), so poll on wall-clock rather
        // than macrotask ticks — a setImmediate-tick budget can't span 2 s
        // (waitFor polls the clock).
        const txnPath = subagentTranscriptPath('/tmp/workspace', info.id, 'agent-rearm')
        mkdirSync(dirname(txnPath), { recursive: true })
        writeFileSync(
          txnPath,
          JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'rearm done' }] } }) + '\n',
        )
        expect(await waitFor(() => count() === 0, 5_000)).toBe(true)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    }, 10_000)
  })

  describe('restart() (in-place respawn on a live pump)', () => {
    // restart() replaces the handle while the OLD pump is still parked on
    // iter.next(). Destroying the handle ends that pump, and its cleanupPump
    // then sees a live, healthy session (the one it just handed to a new
    // pump) — so it must NOT run the auto-resume/terminate tail. Without the
    // supersession guard this cascaded: cleanupPump's autoResume re-entered
    // respawnInPlace, destroying the handle restart() had just created, whose
    // pump then did the same, until the resume budget (20) was exhausted and
    // the session terminated with terminatedReason 'query_ended' — the UI's
    // "Connection closed" banner.
    it('leaves the session running (the superseded pump must not terminate it)', async () => {
      const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
      await sm.send(info.id, 'hi')
      mockHandles[0].emit({
        type: 'result',
        subtype: 'success',
        session_id: info.id,
        is_error: false,
        usage: { input_tokens: 1, iterations: [] },
        modelUsage: {},
      })
      await tick()
      // Precondition: the restart guard (no in-flight turn / queued input) passes.
      expect(sm.get(info.id).running).toBe(true)

      await sm.restart(info.id)
      // Let the superseded pump's cleanupPump run.
      await tick()
      await tick()

      const s = sm.get(info.id)
      expect(s.terminated).toBe(false)
      expect(s.terminatedReason).toBeUndefined()
      // Exactly one respawn — the restart's own. A cascade would show more.
      expect(mockHandles).toHaveLength(2)
      expect(mockHandles[1].options.resume).toBe(info.id)
    })

    // The production config (cli.ts / app.ts pass autoResume: true). Here the
    // superseded pump's cleanupPump finds a healthy live session and, without
    // the supersession guard, re-enters respawnInPlace via autoResume —
    // destroying the handle restart() just created. That pump then does the
    // same, so the session churns through the whole MAX_AUTO_RESUME budget
    // (~0.7s apart, observed in the field) and dies with 'query_ended'.
    it('does not cascade re-spawns when autoResume is enabled', async () => {
      sm = new SessionManager({ store, autoResume: true })
      const info = await sm.create({ cwd: TEST_CWD, model: 'm1' })
      await sm.send(info.id, 'hi')
      mockHandles[0].emit({
        type: 'result',
        subtype: 'success',
        session_id: info.id,
        is_error: false,
        usage: { input_tokens: 1, iterations: [] },
        modelUsage: {},
      })
      await tick()

      await sm.restart(info.id)
      // Give any cascade room to run (pre-fix the first extra spawn lands on
      // the very next tick, and the budget burns out within ~20).
      for (let i = 0; i < 40; i++) await tick()

      expect(mockHandles).toHaveLength(2)
      const s = sm.get(info.id)
      expect(s.terminated).toBe(false)
      expect(s.running).toBe(true)
    })

    // setProfile('now') regression (observed in the field): the old endpoint
    // refuses the new profile's model — quota-exhausted (429) or a model id it
    // doesn't serve — and the whole "Restart now" call 502s, so the restart
    // that swaps credentials can never happen. The feature blocked its own
    // escape path. The pin + its default model are spawn-boundary state: they
    // persist, and the respawn applies them under the NEW profile's env. No
    // live setModel control request may touch the old endpoint.
    describe('setProfile restart semantics', () => {
      const profile = (id: string): import('./config.js').ProviderProfile => ({
        id, name: id, authToken: 'sk-' + id, baseUrl: 'https://gw-' + id,
        modelList: ['vendor/model-' + id], recapModel: '', commitMessageModel: '',
      })

      /** A live session pinned to profile A with one completed turn. */
      async function livePinnedToA(): Promise<string> {
        const info = await sm.create({
          cwd: TEST_CWD, profileId: 'A', model: 'vendor/model-A',
        } as Parameters<SessionManager['create']>[0])
        await sm.send(info.id, 'hi')
        mockHandles[0].emit({
          type: 'result', subtype: 'success', session_id: info.id,
          is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
        })
        await tick()
        return info.id
      }

      it("restarts under the new profile WITHOUT a live setModel on the old endpoint", async () => {
        const before = { profiles: defaultConfig.profiles, activeProfileId: defaultConfig.activeProfileId }
        try {
          __setConfigForTest({ profiles: [profile('A'), profile('B')], activeProfileId: 'A' })
          const id = await livePinnedToA()
          // The running CLI cannot switch to B's model: its env still points
          // at A's endpoint, which is quota-exhausted. Pre-fix this rejection
          // aborted setProfile with a 502 before persist and before restart.
          mockHandles[0].setModel.mockRejectedValue(
            new Error('API error: 429 You have exceeded the 5-hour usage quota'),
          )

          const updated = await sm.setProfile(id, 'B', 'now')

          expect(updated.profileId).toBe('B')
          expect(updated.model).toBe('vendor/model-B')
          expect(mockHandles[0].setModel).not.toHaveBeenCalled()
          // Pin + model persisted, so the next respawn (even a crash before
          // this one) can never leave the store half-switched.
          expect(store.get(id)?.profileId).toBe('B')
          expect(store.get(id)?.model).toBe('vendor/model-B')
          // The restart respawned under B's credentials and default model.
          expect(mockHandles).toHaveLength(2)
          const env = mockHandles[1].options.env as Record<string, string>
          expect(env.ANTHROPIC_BASE_URL).toBe('https://gw-B')
          expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-B')
          expect(mockHandles[1].options.model).toBe('vendor/model-B')
        } finally {
          __setConfigForTest({ ...before })
        }
      })

      it('re-stamps spawnProfileId so aux calls follow the respawned profile', async () => {
        const before = { profiles: defaultConfig.profiles, activeProfileId: defaultConfig.activeProfileId }
        try {
          __setConfigForTest({ profiles: [profile('A'), profile('B')], activeProfileId: 'A' })
          const id = await livePinnedToA()
          await sm.setProfile(id, 'B', 'now')
          await tick()
          // auxTargetFor resolves a LIVE session's endpoint from the profile
          // its subprocess was actually spawned with (spawnProfileId). After
          // the restart that is B — pre-fix the stale A stamp kept routing
          // recap / commit-message to the OLD endpoint.
          expect(sm.auxTargetFor(id, 'recap')).toMatchObject({
            model: 'vendor/model-B', baseUrl: 'https://gw-B', authToken: 'sk-B',
          })
        } finally {
          __setConfigForTest({ ...before })
        }
      })

      it("deferred pins profile + model without touching the live process", async () => {
        const before = { profiles: defaultConfig.profiles, activeProfileId: defaultConfig.activeProfileId }
        try {
          __setConfigForTest({ profiles: [profile('A'), profile('B')], activeProfileId: 'A' })
          const id = await livePinnedToA()
          mockHandles[0].setModel.mockRejectedValue(new Error('Model not found'))

          const updated = await sm.setProfile(id, 'B', 'deferred')

          expect(updated.profileId).toBe('B')
          expect(updated.model).toBe('vendor/model-B')
          expect(mockHandles[0].setModel).not.toHaveBeenCalled()
          // No restart: the same handle keeps running until the next respawn.
          expect(mockHandles).toHaveLength(1)
          expect(store.get(id)?.profileId).toBe('B')
          expect(store.get(id)?.model).toBe('vendor/model-B')
          // The live subprocess still runs A's credentials, and aux routing
          // must mirror the PROCESS, not the pin.
          expect(sm.auxTargetFor(id, 'recap')).toMatchObject({ baseUrl: 'https://gw-A' })
        } finally {
          __setConfigForTest({ ...before })
        }
      })
    })
  })

  describe('interrupt with cancelQueued', () => {

    /** Read the live replay ring directly — getHistoryPage serves the DISK
     *  transcript, which these mock sessions never write, so the ring (what
     *  a fresh subscriber replays) is the observable for removal. */
    const ringOf = (sid: string): Array<{ uuid?: string }> => {
      const smAny = sm as unknown as { sessions: Map<string, { history: Array<{ uuid?: string }> }> }
      return smAny.sessions.get(sid)!.history
    }

    /** Session with one in-flight turn (no result emitted) and `n` user
     *  messages queued behind it in the host input Pushable. Returns the
     *  queued messages' server-minted uuids. */
    const setupQueued = async (n: number) => {
      const info = await sm.create({ cwd: dir })
      const h = mockHandles.at(-1)!
      await sm.send(info.id, 'in-flight turn seed')
      const queuedUuids: string[] = []
      for (let i = 0; i < n; i++) {
        const sent = await sm.send(info.id, `queued-${i}`)
        queuedUuids.push((sent as { uuid: string }).uuid)
      }
      return { info, h, queuedUuids }
    }

    it('drains the host queue, forwards cancelQueued, and reports the withdrawn count', async () => {
      const { info, h, queuedUuids } = await setupQueued(2)
      const withdrawnFrames: Array<{ kind?: string; uuids?: string[] }> = []
      const sub = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of sub!.iterable) withdrawnFrames.push(v as { kind?: string; uuids?: string[] })
      })()

      const removed = await sm.interrupt(info.id, { cancelQueued: true })

      // The provider handle received the cancelQueued option (the claude
      // provider forwards it as the SDK control request's cancel_queued).
      expect(h.interrupt).toHaveBeenCalledWith({ cancelQueued: true })
      // Both queued turns were withdrawn: ring entries removed + count.
      expect(removed).toBe(2)
      // Live subscribers got the withdrawal frame with the server uuids. A
      // message-queued bubble frame may legitimately precede it (the prompt was
      // queued, then withdrawn), so find the withdrawal frame rather than
      // assuming it is first.
      await waitFor(() => withdrawnFrames.some((f) => f.kind === 'messages-withdrawn'))
      const frame = withdrawnFrames.find((f) => f.kind === 'messages-withdrawn') as { kind?: string; uuids?: string[] }
      expect(frame.kind).toBe('messages-withdrawn')
      expect(frame.uuids).toEqual(expect.arrayContaining(queuedUuids))
      // The replay ring no longer carries the withdrawn turns.
      const ringUuids = ringOf(info.id).map((m) => m.uuid)
      for (const u of queuedUuids) expect(ringUuids).not.toContain(u)
      sub!.unsubscribe()
    })

    it('withdraws a queued-not-published prompt durably (withdrawn input state, no seq tombstone) and does not resurrect it after a restart', async () => {
      // T7b: a mid-turn root prompt is queued-not-published — it never reached
      // the SDK queue and has NO public seq. interrupt(cancelQueued) withdraws it
      // via a durable `withdrawn` INPUT state (not a seq tombstone, since no seq
      // exists) + the messages-withdrawn bubble eviction. The restart reconcile
      // folds only message rows, so the withdrawn prompt cannot reappear.
      const { info, queuedUuids } = await setupQueued(1)
      const frames: Array<{ kind?: string; uuids?: string[]; seqs?: number[] }> = []
      const sub = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of sub!.iterable) frames.push(v as { kind?: string; uuids?: string[]; seqs?: number[] })
      })()

      await sm.interrupt(info.id, { cancelQueued: true })

      // (a) The seq window holds only the in-flight seed (seq 0); the queued
      // prompt never allocated a seq.
      await sm.getTranscriptWindow(info.id) // ensure reconcile completed
      const win = await sm.getTranscriptWindow(info.id)
      expect(win.messages.map((m) => (m.msg as { uuid?: string }).uuid)).not.toContain(queuedUuids[0])
      expect(win.totalCount).toBe(1)

      // (b) The durable record is a `withdrawn` input state keyed by the prompt's
      // operationId (= its server uuid), NOT a seq tombstone.
      const sidecarFile = join(dir, 'transcripts', `${info.id}.ndjson`)
      expect(await waitFor(() => existsSync(sidecarFile))).toBe(true)
      const sidecar = new TranscriptSidecar(dir, info.id)
      expect(await waitFor(async () =>
        (await sidecar.load()).some((r) => (r as { state?: string }).state === 'withdrawn' && (r as { operationId?: string }).operationId === queuedUuids[0]),
      )).toBe(true)

      // (c) messages-withdrawn carries the uuid; no seq → no messages-evicted.
      await waitFor(() => frames.some((f) => f.kind === 'messages-withdrawn'))
      expect((frames.find((f) => f.kind === 'messages-withdrawn')!.uuids)).toEqual(expect.arrayContaining(queuedUuids))
      expect(frames.some((f) => f.kind === 'messages-evicted')).toBe(false)

      // Restart shape: a fresh manager over the same state dir rehydrates from
      // the sidecar — the withdrawn prompt must NOT reappear.
      const store2 = new SessionStore({ stateDir: dir })
      await store2.load()
      const sm2 = new SessionManager({ store: store2 })
      try {
        const reloaded = await sm2.getTranscriptWindow(info.id)
        expect(reloaded.messages.map((m) => (m.msg as { uuid?: string }).uuid)).not.toContain(queuedUuids[0])
        expect(reloaded.totalCount).toBe(1)
      } finally {
        await sm2.shutdown()
      }
      sub!.unsubscribe()
    })

    it('a plain interrupt leaves queued-not-published prompts intact (they materialize at the next turn terminal)', async () => {
      const { info, h, queuedUuids } = await setupQueued(1)
      const removed = await sm.interrupt(info.id)
      expect(removed).toBe(0)
      // The manager forwards opts through; the provider normalizes absent →
      // undefined (the SDK builds the cancel_queued field conditionally).
      expect(h.interrupt).toHaveBeenCalledWith(undefined)
      // Not withdrawn, but not published yet either (queued-not-published).
      expect(ringOf(info.id).map((m) => m.uuid)).not.toContain(queuedUuids[0])
      // The next turn terminal materializes it — the queued turn starts.
      mockHandles.at(-1)!.emit({ type: 'result', subtype: 'success', uuid: 'r-plain', session_id: info.id })
      expect(await waitFor(() => ringOf(info.id).some((m) => m.uuid === queuedUuids[0]))).toBe(true)
    })

    it('folds the interrupt receipt cancellations into the withdrawal set (unknown uuids + overlap dedupe)', async () => {
      const { info, h, queuedUuids } = await setupQueued(1)
      // The receipt here replays the SDK contract: 'cli-internal-1' is a
      // CLI-internal uuid we never sent (docs: "ignore unknown uuids rather
      // than treating them as an error" — the ring lookup misses it), and
      // queuedUuids[0] overlaps the host-drained set (a message can sit in
      // both accounts across the drain/interrupt race) — the union must
      // dedupe it so the withdrawn count stays 1, not 2.
      h.interrupt.mockResolvedValueOnce({ cancelled: ['cli-internal-1', queuedUuids[0]] })
      const removed = await sm.interrupt(info.id, { cancelQueued: true })
      expect(h.interrupt).toHaveBeenCalledWith({ cancelQueued: true })
      expect(removed).toBe(1)
      const ringUuids = ringOf(info.id).map((m) => m.uuid)
      expect(ringUuids).not.toContain(queuedUuids[0])
    })

    it('restores queued-not-published prompts when the interrupt fails (they materialize later)', async () => {
      const { info, h, queuedUuids } = await setupQueued(1)
      h.interrupt.mockRejectedValueOnce(new Error('cli died'))
      await expect(sm.interrupt(info.id, { cancelQueued: true })).rejects.toThrow('cli died')
      // Restored to the writer queue (not lost); no durable withdrawn state was
      // committed on the failure path, so it still materializes at turn end.
      expect(ringOf(info.id).map((m) => m.uuid)).not.toContain(queuedUuids[0])
      mockHandles.at(-1)!.emit({ type: 'result', subtype: 'success', uuid: 'r-restore', session_id: info.id })
      expect(await waitFor(() => ringOf(info.id).some((m) => m.uuid === queuedUuids[0]))).toBe(true)
    })

    /** Read the in-memory promptUuids sidecar via the manager's internals. */
    const promptUuidsOf = (sid: string): Array<{ u: string; v?: string; c?: number }> => {
      const smAny = sm as unknown as { sessions: Map<string, { promptUuids?: Array<{ u: string; v?: string; c?: number }> }> }
      return smAny.sessions.get(sid)!.promptUuids ?? []
    }

    it('drops the withdrawn turns from the promptUuids ledger (dead work must not read as queued)', async () => {
      const { info, queuedUuids } = await setupQueued(2)
      // Both queued turns recorded an unconsumed {u} entry at dispatch.
      for (const u of queuedUuids) {
        expect(promptUuidsOf(info.id).some((e) => e.u === u && e.c == null)).toBe(true)
      }
      await sm.interrupt(info.id, { cancelQueued: true })
      // A withdrawn prompt is dead work — its entry must be gone or the heal
      // probe keeps reading "work still queued". The consumed seed entry is
      // pruned by retention (consumed-unpaired: no echo will pair it on the
      // pinned SDK), so no unconsumed entry survives either.
      for (const u of queuedUuids) {
        expect(promptUuidsOf(info.id).some((e) => e.u === u)).toBe(false)
      }
      expect(promptUuidsOf(info.id).some((e) => e.c == null)).toBe(false)
    })

    it('puts non-user-turn queue entries (the compact hand-off seed) back instead of withdrawing them', async () => {
      const { info, queuedUuids } = await setupQueued(1)
      // A control seed rides the same input Pushable (sendControlMessage —
      // shouldQuery:false, its own uuid, but NO promptUuids entry: it never
      // went through dispatchUserMessage). Destroying it would silently
      // lose the compact hand-off.
      const handleOf = (sid: string) => {
        const smAny = sm as unknown as {
          sessions: Map<string, { handle: { sendControlMessage: (m: unknown) => void; queueDepth: number } }>
        }
        return smAny.sessions.get(sid)!.handle
      }
      handleOf(info.id).sendControlMessage({
        type: 'user',
        message: { role: 'user', content: 'compact hand-off summary' },
        parent_tool_use_id: null,
        isSynthetic: true,
        shouldQuery: false,
        uuid: randomUUID(),
        session_id: info.id,
      })
      const removed = await sm.interrupt(info.id, { cancelQueued: true })
      // Only the queued user turn counts as withdrawn…
      expect(removed).toBe(1)
      // …and the seed is back on the queue (queueDepth 1) instead of gone.
      expect(handleOf(info.id).queueDepth).toBe(1)
      expect(ringOf(info.id).map((m) => m.uuid)).not.toContain(queuedUuids[0])
    })

    it('seeds a late message-status subscriber with the withdrawal window (a tab that missed the live frame still evicts)', async () => {
      const { info, queuedUuids } = await setupQueued(1)
      await sm.interrupt(info.id, { cancelQueued: true })
      // Subscribe AFTER the stop — a tab reconnecting post-stop missed the
      // live frame, and incremental sinceUuid replay can never heal it (the
      // withdrawn messages are gone from the ring, so nothing re-sends them).
      const lateFrames: Array<{ kind?: string; uuids?: string[] }> = []
      const late = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of late!.iterable) lateFrames.push(v as { kind?: string; uuids?: string[] })
      })()
      await waitFor(() => lateFrames.length > 0)
      expect(lateFrames[0].kind).toBe('messages-withdrawn')
      expect(lateFrames[0].uuids).toContain(queuedUuids[0])
      late!.unsubscribe()
    })

    it('seeds a late message-status subscriber with pending queued-not-published prompts (reconnect during the queue window)', async () => {
      const { info, queuedUuids } = await setupQueued(1)
      await tick()
      // Subscribe BEFORE materialization: a tab reloading during the queue
      // window missed the live message-queued frame (fired once, never
      // re-served); the seed re-serves it so the pending bubble is recovered.
      const frames: Array<{ kind?: string; uuid?: string; message?: unknown; generation?: number }> = []
      const late = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of late!.iterable) frames.push(v as (typeof frames)[number])
      })()
      await waitFor(() => frames.some((f) => f.kind === 'message-queued'))
      const q = frames.find((f) => f.kind === 'message-queued')!
      expect(q.uuid).toBe(queuedUuids[0])
      expect(q.message).toBeDefined()
      expect(typeof q.generation).toBe('number')
      late!.unsubscribe()
    })

    it('does not seed a queued prompt once it has materialized (no pending op)', async () => {
      const { info, h, queuedUuids } = await setupQueued(1)
      await tick()
      h.emit({
        type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id,
        is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
      })
      // Materialization moves the op out of writer.queued into the ring.
      await waitFor(() => ringOf(info.id).some((m) => m.uuid === queuedUuids[0]))
      const frames: Array<{ kind?: string; uuid?: string }> = []
      const late = sm.subscribeMessageStatus(info.id)
      void (async () => {
        for await (const v of late!.iterable) frames.push(v as (typeof frames)[number])
      })()
      await tick()
      expect(frames.some((f) => f.kind === 'message-queued' && f.uuid === queuedUuids[0])).toBe(false)
      late!.unsubscribe()
    })

    /** Read live turn-tracking fields off the manager's internal session. */
    const turnStateOf = (sid: string): { pendingTurns: number; workingSince?: number; turnActive?: boolean } => {
      const smAny = sm as unknown as {
        sessions: Map<string, { pendingTurns: number; workingSince?: number; turnActive?: boolean }>
      }
      return smAny.sessions.get(sid)!
    }

    it('withdraws the unconsumed queued turn but leaves the consumed in-flight turn owed its result', async () => {
      // Consumption contract: the spawn-drained seed WAS taken by the SDK, so
      // it is an in-flight turn owed a result — Stop must withdraw only the
      // still-unconsumed queued turn and leave the working state alone. The
      // owed result then clears through the normal path and broadcasts idle.
      // (The pre-consumption-contract version of this test modeled a
      // "dequeued but never started" dead state; under consumption semantics
      // that shape is an in-flight turn, and the true dead-state heal is
      // covered by the repeat-Stop probe test and the steer-withdrawal test.)
      const { info, h, queuedUuids } = await setupQueued(1)
      h.interrupt.mockResolvedValueOnce({ cancelled: [queuedUuids[0]] })
      const s = turnStateOf(info.id)
      expect(s.pendingTurns).toBe(1)
      expect(typeof s.workingSince).toBe('number')
      expect(s.turnActive).toBe(true) // the consumed seed is in flight

      const updates: Array<{ kind?: string; session?: { id?: string; working?: boolean } }> = []
      const sub = sm.subscribeGlobal()
      void (async () => {
        for await (const v of sub.iterable) updates.push(v as (typeof updates)[number])
      })()

      const removed = await sm.interrupt(info.id, { cancelQueued: true })

      expect(removed).toBe(1) // the unconsumed queued turn withdraws
      expect(s.pendingTurns).toBe(1) // the consumed seed still owes its result
      expect(s.turnActive).toBe(true)

      h.emit({ type: 'result', subtype: 'success' })
      await waitFor(() => turnStateOf(info.id).pendingTurns === 0)
      expect(s.workingSince).toBeUndefined()
      // The session list must report the idle phase again — the client's
      // WorkingBubble and phase-gated routes (rewindFiles/compact) both
      // read it.
      const listed = sm.list().find((x) => x.id === info.id)!
      expect(listed.working).toBe(false)
      expect(listed.phase).toBe('idle')
      // And live tabs get the session-update so the UI flips without a reload.
      await waitFor(() =>
        updates.some((u) => u.kind === 'update' && u.session?.id === info.id && u.session?.working === false),
      )
      sub.unsubscribe()
    })

    it('leaves working state alone while an in-flight turn is owed its result', async () => {
      // The safety half of the fix, in the PRODUCTION shape: the seed turn
      // was CONSUMED by the SDK (onInputConsumed arms turnActive) and its
      // echo paired the ledger entry, so the CLI is mid-turn and an aborted
      // `result` is still owed. Only the 2 queued turns withdraw. The fix
      // must NOT preemptively clear pendingTurns here — the owed result
      // stays the authority. (Guarding on unconsumed entries alone would
      // miss this: the in-flight turn's entry is consumed AND paired.)
      const { info, h } = await setupQueued(2)
      const s = turnStateOf(info.id)
      // Settle the seed's in-flight state directly: consumption arming is
      // covered by the onInputConsumed tests; this test owns the heal gate.
      s.turnActive = true
      const ledger = (sm as unknown as { sessions: Map<string, { promptUuids?: Array<{ u: string; v?: string }> }> }).sessions.get(info.id)!.promptUuids!
      ledger[0] = { ...ledger[0]!, v: ledger[0]!.u }
      expect(s.pendingTurns).toBe(1)

      const removed = await sm.interrupt(info.id, { cancelQueued: true })
      expect(removed).toBe(2)
      // No clear: the in-flight turn is still owed its result.
      expect(s.pendingTurns).toBe(1)
      expect(s.turnActive).toBe(true)
      expect(typeof s.workingSince).toBe('number')

      // The owed result (aborted turn) lands and the pump clears the state
      // through the normal path — the pre-existing clear path still works
      // with the fix in place.
      h.emit({ type: 'result', subtype: 'success' })
      await waitFor(() => turnStateOf(info.id).pendingTurns === 0)
      expect(turnStateOf(info.id).workingSince).toBeUndefined()
      expect(turnStateOf(info.id).turnActive).toBe(false)
    })

    it('a consumed prompt the CLI receipt cancels is withdrawn and the working state heals', async () => {
      // The production shape the old dead-state test cited: idle send → the
      // SDK's direct hand-off consumes it (c stamped, turnActive armed) but
      // the CLI never starts the turn; Stop's interrupt_cancel_queued receipt
      // lists it. The receipt is the CLI's own statement of what it cancelled
      // — a consumed-but-cancelled prompt must withdraw (no ghost bubble) and
      // disarm turnActive (no result is owed), so the heal probe clears.
      const info = await sm.create({ cwd: dir })
      const h = mockHandles.at(-1)!
      const sent = await sm.send(info.id, 'stop me right after send') as { uuid: string }
      const s = turnStateOf(info.id)
      expect(s.turnActive).toBe(true) // consumption armed it
      h.interrupt.mockResolvedValueOnce({ cancelled: [sent.uuid] })

      const removed = await sm.interrupt(info.id, { cancelQueued: true })
      expect(removed).toBe(1)
      expect(ringOf(info.id).map((m) => m.uuid)).not.toContain(sent.uuid)
      expect(s.pendingTurns).toBe(0)
      expect(s.workingSince).toBeUndefined()
      expect(s.turnActive).toBe(false)
      expect(sm.list().find((x) => x.id === info.id)!.phase).toBe('idle')
    })

    it('a consumed prompt the receipt does NOT list stays (its turn still owes a result)', async () => {
      // The conservative half: withdrawal leg 2 trusts the receipt, but a
      // consumed prompt the CLI did not cancel is an in-flight turn — never
      // evicted, turnActive stays armed until the result lands.
      const { info, h } = await setupQueued(0)
      const seedUuid = ringOf(info.id).find((m) => (m as { type?: string }).type === 'user')!.uuid as string
      h.interrupt.mockResolvedValueOnce({ cancelled: [] })
      const removed = await sm.interrupt(info.id, { cancelQueued: true })
      expect(removed).toBe(0)
      expect(ringOf(info.id).map((m) => m.uuid)).toContain(seedUuid)
      expect(turnStateOf(info.id).turnActive).toBe(true)
    })

    it('heals working state when Stop withdraws the last unconsumed work (consumption probe)', async () => {
      // The dead-state shape: a turn vanished without a result (turnActive
      // cleared, pendingTurns pinned) and the only remaining work is an
      // unconsumed queued prompt. Stop withdraws it; the probe must then read
      // "nothing queued, nothing in flight, nothing unconsumed" and clear —
      // the consumed seed's ledger entry (c set, v unset on the pinned SDK)
      // must NOT block the heal the way the old unpaired-v check did.
      const { info, h, queuedUuids } = await setupQueued(1)
      const s = turnStateOf(info.id)
      s.turnActive = false // the seed turn vanished without a result
      h.interrupt.mockResolvedValueOnce({ cancelled: [queuedUuids[0]] })

      const updates: Array<{ kind?: string; session?: { id?: string; working?: boolean } }> = []
      const sub = sm.subscribeGlobal()
      void (async () => {
        for await (const v of sub.iterable) updates.push(v as (typeof updates)[number])
      })()

      const removed = await sm.interrupt(info.id, { cancelQueued: true })
      expect(removed).toBe(1)
      expect(s.pendingTurns).toBe(0)
      expect(s.workingSince).toBeUndefined()
      const listed = sm.list().find((x) => x.id === info.id)!
      expect(listed.working).toBe(false)
      expect(listed.phase).toBe('idle')
      await waitFor(() =>
        updates.some((u) => u.kind === 'update' && u.session?.id === info.id && u.session?.working === false),
      )
      sub.unsubscribe()
    })

    it('heals an already-stuck session on a repeat Stop (state probe, not withdrawal count)', async () => {
      // A session stuck by the pre-fix bug (pendingTurns=1 with no turn ever
      // started, nothing queued, no unpaired entries) must unstick on the
      // next Stop — the probe reads the live state, not `removed > 0`, so a
      // zero-withdrawal interrupt still clears it without a server restart.
      const info = await sm.create({ cwd: dir })
      const s = turnStateOf(info.id)
      s.pendingTurns = 1
      s.workingSince = Date.now()

      await sm.interrupt(info.id) // plain stop — nothing to withdraw

      expect(s.pendingTurns).toBe(0)
      expect(s.workingSince).toBeUndefined()
      expect(sm.list().find((x) => x.id === info.id)!.working).toBe(false)
    })
  })

  describe('user turn consumedAt (input-queue accounting)', () => {
    /** What a FRESH subscriber (new tab, cache miss, reconnect whose
     *  sinceUuid missed the ring) is actually served. `consumedAt` must live
     *  on these entries, not only on the copy handed to the SDK: the live
     *  `message-consumed` frame reaches attached tabs only, so a replay-only
     *  client would otherwise render an already-processed turn as
     *  permanently 'queued'. */
    const replayOf = (sid: string): Array<{ uuid?: string; receivedAt?: number; consumedAt?: number }> =>
      sm.getHistory(sid) as unknown as Array<{ uuid?: string; receivedAt?: number; consumedAt?: number }>

    it('stamps consumedAt on the replayed copy for the idle direct-handoff path', async () => {
      const info = await sm.create({ cwd: dir })
      const sent = await sm.send(info.id, 'hello') as { uuid: string }
      await tick()
      const entry = replayOf(info.id).find((m) => m.uuid === sent.uuid)!
      expect(entry).toBeDefined()
      expect(typeof entry.receivedAt).toBe('number')
      expect(typeof entry.consumedAt).toBe('number')
    })

    it('stamps consumedAt on the replayed copy when a queued-not-published turn materializes and is consumed', async () => {
      const info = await sm.create({ cwd: dir })
      const h = mockHandles.at(-1)!
      await sm.send(info.id, 'first') // taken by the parked waiter immediately
      const queued = await sm.send(info.id, 'second') as { uuid: string } // queued-not-published
      await tick()
      // T7b: not published yet — absent from the replay ring (no seq), so a
      // fresh tab sees the queued bubble via message-queued, not a ring entry.
      expect(replayOf(info.id).find((m) => m.uuid === queued.uuid)).toBeUndefined()
      const result = (uuid: string) => h.emit({
        type: 'result', subtype: 'success', uuid, session_id: info.id,
        is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
      })
      // First result is the turn terminal: 'second' materializes into the ring
      // + SDK input queue (still unconsumed — the 'queued' badge stays honest).
      result('res-1')
      expect(await waitFor(() => replayOf(info.id).some((m) => m.uuid === queued.uuid))).toBe(true)
      // Next result drains it from the SDK queue → consumedAt stamped on the
      // replay ring copy (the durable half a replay-only client reads).
      result('res-2')
      expect(await waitFor(() => typeof replayOf(info.id).find((m) => m.uuid === queued.uuid)?.consumedAt === 'number')).toBe(true)
    })
  })

  describe('discard (fork-from-anchor)', () => {
    /** Complete a turn with a known assistant uuid so the pump records it
     *  as a turn anchor (success result → turnAnchorStore.append). */
    const completeTurn = (handle: MockQueryHandle, sessionId: string, asstUuid: string) => {
      handle.emit({ type: 'assistant', uuid: asstUuid, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply ' + asstUuid }] } })
      handle.emit({ type: 'result', subtype: 'success', uuid: 'res-' + asstUuid, session_id: sessionId, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
    }

    /** Read the turn-anchor sidecar via the manager's internals. */
    const anchorsOf = async (sid: string) => {
      const smAny = sm as unknown as { turnAnchorStore: { load: (id: string) => Promise<Array<{ assistantUuid: string; completedAt: number }> | null> } }
      return (await smAny.turnAnchorStore.load(sid)) ?? []
    }

    it('records a turn anchor on each successful result', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      // The pump records the anchor asynchronously (fire-and-forget); poll
      // for the sidecar write to land.
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)
      const anchors = await anchorsOf(info.id)
      expect(anchors).toHaveLength(1)
      expect(anchors[0].assistantUuid).toBe('asst-1')
    })

    it('discard() forks from the anchor and swaps X out (keeps transcript)', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      const y = await sm.discard(info.id, 'asst-1')
      // Y is a new session id, live, not terminated.
      expect(y.id).not.toBe(info.id)
      expect(y.terminated).toBe(false)
      expect(y.running).toBe(true)
      // The fork spawn carried resumeSessionAt = the anchor (inclusive).
      const forkHandle = mockHandles.at(-1)!
      expect(forkHandle.options.resume).toBe(info.id)
      expect(forkHandle.options.forkSession).toBe(true)
      expect(forkHandle.options.resumeSessionAt).toBe('asst-1')
      // X is gone from the live map + store (unload + removeFromStore).
      expect(() => sm.get(info.id)).toThrow(/not found/i)
    })

    it('discard() seeds Y with the FULL kept prefix, not just the ring window', async () => {
      // Ring cap 2: the kept prefix below is 5 frames, so any seed built from
      // the ring (or a capped tail page) drops the oldest kept messages and
      // Y's transcript starts mid-conversation.
      const smSmall = new SessionManager({ store, historyCap: 2, subagentHistoryCap: 2 })
      try {
        const info = await smSmall.create({ cwd: dir })
        const h0 = mockHandles.at(-1)!
        // Each turn is awaited before the next prompt so the mock's synchronous
        // completeTurn emits land after the prompt's seq allocation (awaiting
        // the send is harmless hardening; dispatch itself is synchronous in
        // T7b Task 1).
        await smSmall.send(info.id, 'first prompt')
        completeTurn(h0, info.id, 'asst-1')
        await waitFor(async () => (await anchorsOf(info.id)).length >= 1)
        await smSmall.send(info.id, 'second prompt')
        completeTurn(h0, info.id, 'asst-2')
        await waitFor(async () => (await anchorsOf(info.id)).length >= 2)

        const y = await smSmall.discard(info.id, 'asst-2')

        // Y's transcript window serves the pre-seed — the full kept prefix of
        // turns 1 and 2, not the last 2 frames the ring could hold.
        const win = await smSmall.getTranscriptWindow(y.id)
        const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
        expect(uuids).toEqual([expect.any(String), 'asst-1', 'res-asst-1', expect.any(String), 'asst-2', 'res-asst-2'])
        expect(win.totalCount).toBe(6)
      } finally {
        await smSmall.shutdown()
      }
    })

    it("discard() keeps the cut turn's result frame in the seed", async () => {
      // The result frame closes the anchor turn (its cost/duration summary).
      // It is part of the kept turn — and Y's result-frame sidecar copy keeps
      // it too, so a seed that drops it would make Y's restart re-append it
      // at the tail (out of order).
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      const y = await sm.discard(info.id, 'asst-1')

      const win = await sm.getTranscriptWindow(y.id)
      const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
      expect(uuids).toContain('res-asst-1')
    })

    it('discard() fails loudly when the cut point is not in the transcript', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      // Hand-seed an anchor whose message never entered the transcript: the
      // sidecar says it is a legal cut point, but there is nothing to cut.
      // Seeding Y with the untruncated tail (the old fallback) would show the
      // messages the user asked to discard — refuse instead.
      const smAnchors = sm as unknown as { turnAnchorStore: { save: (id: string, entries: Array<{ assistantUuid: string; completedAt: number }>) => Promise<void> } }
      await smAnchors.turnAnchorStore.save(info.id, [{ assistantUuid: 'asst-ghost', completedAt: 1000 }])

      await expect(sm.discard(info.id, 'asst-ghost')).rejects.toThrow(/not in the|transcript/i)
    })

    it('discard() of a LIVE session does not mark in-flight background agents stopped', async () => {
      // Launch a background agent whose sidecar has no terminal frame (still
      // in flight — the watcher holds it), then fork. The un-notified ack is
      // in the ring-seed, but X's subprocess is ALIVE: synthesizing
      // 'stopped' would be a lie the fork can never retract (the real
      // completion lands in X's world only).
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: dir })
        const h0 = mockHandles.at(-1)!
        h0.emit({
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'tu_live',
              content: 'Async agent launched successfully.\nagentId: agent-inflight\n',
            }],
          },
        })
        await sm.send(info.id, 'hi')
        completeTurn(h0, info.id, 'asst-1')
        await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
        await waitFor(async () => (await anchorsOf(info.id)).length > 0)

        const y = await sm.discard(info.id, 'asst-1')
        const notifications = (sm.getHistory(y.id) ?? []).filter(
          (m) => (m as { subtype?: string }).subtype === 'task_notification',
        )
        expect(notifications).toHaveLength(0)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('discard() of a LIVE session with a disk transcript still leaves in-flight agents alone', async () => {
      // The compose path (ensureTranscriptReconciled → composeTranscriptEntries)
      // backfills subagent completions UNCONDITIONALLY — it serves the restart
      // reconcile, where a dead subprocess makes 'stopped' honest. Discarding a
      // LIVE session must not inherit that: the gate is on the discard seed, and
      // the reconcile's own synthesis must not leak through the window either.
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: dir })
        const h0 = mockHandles.at(-1)!
        await sm.send(info.id, 'hi')
        completeTurn(h0, info.id, 'asst-1')
        await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
        await waitFor(async () => (await anchorsOf(info.id)).length > 0)
        // The ack is on disk (the CLI persists it) but the agent is still
        // running — no terminal sidecar, no task_notification.
        const jsonlPath = join(dir, 'projects', encodeCwd(dir), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(
          jsonlPath,
          [
            JSON.stringify({ type: 'user', uuid: 'disk-u1', sessionId: info.id, parent_tool_use_id: null, message: { role: 'user', content: 'hi' } }),
            ...ackSeed('tu_live_disk', 'agent-live-disk').map((m) => JSON.stringify(m)),
            JSON.stringify({ type: 'assistant', uuid: 'asst-1', sessionId: info.id, message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }),
            '',
          ].join('\n'),
        )

        const y = await sm.discard(info.id, 'asst-1')
        const notifications = (sm.getHistory(y.id) ?? []).filter(
          (m) => (m as { subtype?: string }).subtype === 'task_notification',
        )
        expect(notifications).toHaveLength(0)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('discard() does not swallow a queued prompt recorded between the anchor and its result', async () => {
      // A user turn can land in the seq store AFTER the anchor's assistant
      // frame but BEFORE that turn's result frame (send() records the prompt
      // synchronously; the pump records the result when it arrives). Extending
      // the cut through the result frame by SEQ would pull that prompt — a
      // message from the discarded future — into Y.
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'first prompt')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] } })
      await tick()
      // Queued while turn 1 is still closing: recorded now, result arrives later.
      await sm.send(info.id, 'second prompt (queued)')
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-asst-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      const y = await sm.discard(info.id, 'asst-1')
      const win = await sm.getTranscriptWindow(y.id)
      const texts = win.messages.map((m) => {
        const msg = m.msg as { message?: { content?: unknown } }
        const c = msg.message?.content
        return typeof c === 'string' ? c : JSON.stringify(c)
      })
      expect(texts.join('\n')).not.toContain('second prompt')
      // The cut turn's own result frame is kept (it closes the kept turn).
      const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
      expect(uuids).toContain('res-asst-1')
    })

    it('discard() keeps a task_notification that landed between the anchor and its result', async () => {
      // The same interleaving as the queued-prompt case, but a DURABLE frame
      // that belongs to the KEPT history: a background agent whose launch ack
      // is already in the window completes while this turn is closing. Dropping
      // the notification strands the subagent card as 'running' on Y.
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      h0.emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_gap',
            content: 'Async agent launched successfully.\nagentId: agent-gap\n',
          }],
        },
      })
      await sm.send(info.id, 'hi')
      h0.emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] } })
      await tick()
      // The agent completes while turn 1 is still closing.
      h0.emit({ type: 'system', subtype: 'task_notification', task_id: 'agent-gap', tool_use_id: 'tu_gap', status: 'completed', summary: 'DONE', uuid: 'notif-gap' })
      h0.emit({ type: 'result', subtype: 'success', uuid: 'res-asst-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      const y = await sm.discard(info.id, 'asst-1')
      const win = await sm.getTranscriptWindow(y.id)
      const uuids = win.messages.map((m) => (m.msg as { uuid?: string }).uuid)
      expect(uuids).toContain('notif-gap')
      expect(uuids).toContain('res-asst-1')
    })

    it('discard() of a DORMANT session backfills completions and copies the sidecars to the fork', async () => {
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = dir
      try {
        const info = await sm.create({ cwd: dir })
        // The agent really finished — its sidecar transcript is durable.
        writeSidecar(dir, info.id, 'agent-dormant', 'end_turn', 'DONE — committed')
        // Anchor sidecar seeded directly (bypasses the pump's async append).
        const smAnchors = sm as unknown as { turnAnchorStore: { save: (id: string, entries: Array<{ assistantUuid: string; completedAt: number }>) => Promise<void> } }
        await smAnchors.turnAnchorStore.save(info.id, [{ assistantUuid: 'asst-1', completedAt: 1000 }])
        // X goes dormant: its subprocess is gone, so every agent it launched
        // is terminal-or-dead and the backfill's 'stopped' fallback is honest.
        mockHandles[0].emit({ type: 'result' })
        await tick()
        await sm.unload(info.id)

        // The on-disk transcript a dormant discard composes its seed from:
        // the ack, no task_notification (the CLI never persists one), plus
        // the anchor. Written as a real JSONL because the unified seed path
        // reads the renderable transcript (ensureTranscriptReconciled →
        // composeTranscriptEntries), not a paged provider read.
        const jsonlPath = join(dir, 'projects', encodeCwd(dir), `${info.id}.jsonl`)
        mkdirSync(dirname(jsonlPath), { recursive: true })
        writeFileSync(
          jsonlPath,
          [
            ...ackSeed('tu_dormant', 'agent-dormant').map((m) => JSON.stringify(m)),
            JSON.stringify({ type: 'assistant', uuid: 'asst-1', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }),
            '',
          ].join('\n'),
        )

        const y = await sm.discard(info.id, 'asst-1')
        const notifications = (sm.getHistory(y.id) ?? []).filter(
          (m) => (m as { subtype?: string }).subtype === 'task_notification',
        )
        expect(notifications).toHaveLength(1)
        expect(notifications[0]).toMatchObject({
          tool_use_id: 'tu_dormant',
          status: 'completed',
          summary: 'DONE — committed',
        })
        // The sidecar transcript followed the fork, so Y's OWN next resume
        // heals from the real outcome instead of degrading to 'stopped'.
        expect(existsSync(subagentTranscriptPath(dir, y.id, 'agent-dormant'))).toBe(true)
      } finally {
        if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = realConfigDir
      }
    })

    it('discard() refuses a non-anchor uuid (400)', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      // 'asst-bogus' was never recorded as a turn anchor.
      await expect(sm.discard(info.id, 'asst-bogus')).rejects.toThrow(/isn't the last reply|Cannot discard/i)
    })

    it('Y inherits X turn anchors truncated to the cut point (composable)', async () => {
      const info = await sm.create({ cwd: dir })
      // Seed three turn anchors directly into the sidecar (bypassing the
      // pump's fire-and-forget append, which races the test's event loop
      // under the full suite). discard() reads the sidecar, not the pump,
      // so this exercises the real cut-point inheritance logic without
      // flaky timing.
      const smAnchors = sm as unknown as { turnAnchorStore: { save: (id: string, entries: Array<{ assistantUuid: string; completedAt: number }>) => Promise<void> } }
      await smAnchors.turnAnchorStore.save(info.id, [
        { assistantUuid: 'asst-1', completedAt: 1000 },
        { assistantUuid: 'asst-2', completedAt: 2000 },
        { assistantUuid: 'asst-3', completedAt: 3000 },
      ])
      // Complete one real turn so fork() has a transcript + lastTurnAt
      // (fork refuses without a completed turn).
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      // The cut point (and the turn after it) must be real messages too —
      // the seed is read from the transcript, and a cut point with no
      // message behind it is refused.
      h0.emit({ type: 'assistant', uuid: 'asst-2', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] } })
      h0.emit({ type: 'assistant', uuid: 'asst-3', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 3' }] } })
      await tick()

      // Discard after asst-2 → Y should inherit anchors [asst-1, asst-2]
      // (the cut point inclusive, asst-3 dropped). A later discard on Y
      // can still cut at asst-1 or asst-2.
      const y = await sm.discard(info.id, 'asst-2')
      await waitFor(async () => (await anchorsOf(y.id)).length > 0)
      const yAnchors = await anchorsOf(y.id)
      expect(yAnchors.map((a) => a.assistantUuid)).toEqual(['asst-1', 'asst-2'])
    })

    it('deleteOriginal unlinks the source transcript + sidecar', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      const y = await sm.discard(info.id, 'asst-1', { deleteOriginal: true })
      expect(y.id).not.toBe(info.id)
      // X's sidecar is gone.
      expect(await anchorsOf(info.id)).toEqual([])
      // X's prompt-uuid sidecar is gone too.
      const smAny = sm as unknown as { promptUuidStore: { load: (id: string) => Promise<unknown> } }
      expect(await smAny.promptUuidStore.load(info.id)).toBeNull()
    })

    it('deleteOriginal also removes the snapshot sidecar for X', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      // Seed the snapshot sidecar with a fake meta so we can assert the
      // remove call cleared it (the real service is a no-op capture for
      // non-git cwds, so we write a placeholder directly).
      const smAny = sm as unknown as { snapshotStore: { save: (id: string, m: unknown) => Promise<void>; load: (id: string) => Promise<unknown> } }
      await smAny.snapshotStore.save(info.id, {
        version: 1, gitDir: '/g', worktree: '/w', scope: '.', byMessage: {}, patches: [],
      })
      expect(await smAny.snapshotStore.load(info.id)).not.toBeNull()
      await sm.discard(info.id, 'asst-1', { deleteOriginal: true })
      expect(await smAny.snapshotStore.load(info.id)).toBeNull()
    })

    it('delete() removes the snapshot sidecar', async () => {
      const info = await sm.create({ cwd: dir })
      const smAny = sm as unknown as { snapshotStore: { save: (id: string, m: unknown) => Promise<void>; load: (id: string) => Promise<unknown>; remove: (id: string) => Promise<void> } }
      await smAny.snapshotStore.save(info.id, {
        version: 1, gitDir: '/g', worktree: '/w', scope: '.', byMessage: {}, patches: [],
      })
      expect(await smAny.snapshotStore.load(info.id)).not.toBeNull()
      await sm.delete(info.id)
      // delete() uses fire-and-forget sidecar removals (matches the
      // existing promptUuid/turnAnchor/resultFrame pattern). Wait for
      // the unlink macrotask to land by polling.
      await waitFor(async () => (await smAny.snapshotStore.load(info.id)) === null)
    })

    it('discard() invokes snapshotStore.copyForFork with keep sets mirroring the cut', async () => {
      const info = await sm.create({ cwd: dir })
      // Seed three turn anchors directly so discard has a cut to make.
      const smAnchors = sm as unknown as { turnAnchorStore: { save: (id: string, entries: Array<{ assistantUuid: string; completedAt: number }>) => Promise<void> } }
      await smAnchors.turnAnchorStore.save(info.id, [
        { assistantUuid: 'asst-1', completedAt: 1000 },
        { assistantUuid: 'asst-2', completedAt: 2000 },
        { assistantUuid: 'asst-3', completedAt: 3000 },
      ])
      // Seed a snapshot sidecar with a byMessage entry for each user uuid
      // and a patch for each assistant uuid, so we can assert copyForFork
      // keeps only the ones at/before the cut.
      const smAny = sm as unknown as { snapshotStore: { save: (id: string, m: unknown) => Promise<void>; load: (id: string) => Promise<unknown>; copyForFork: ReturnType<typeof vi.fn> } }
      await smAny.snapshotStore.save(info.id, {
        version: 1,
        gitDir: '/g',
        worktree: '/w',
        scope: '.',
        byMessage: {
          'u-1': { start: 't1' },
          'u-2': { start: 't2' },
          'u-3': { start: 't3' },
        },
        patches: [
          { messageId: 'asst-1', hash: 't1', files: ['/w/a'] },
          { messageId: 'asst-2', hash: 't2', files: ['/w/b'] },
          { messageId: 'asst-3', hash: 't3', files: ['/w/c'] },
        ],
      })
      // Spy on copyForFork (the real store implementation is used; we
      // intercept to inspect args, then forward by calling the original).
      const real = smAny.snapshotStore.copyForFork
      const spy = vi.fn(real.bind(smAny.snapshotStore))
      ;(smAny.snapshotStore as { copyForFork: typeof spy }).copyForFork = spy

      // Complete one real turn so fork() has a transcript + lastTurnAt.
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      // The cut point (and the turn after it) must be real messages too —
      // the seed is read from the transcript, and a cut point with no
      // message behind it is refused.
      h0.emit({ type: 'assistant', uuid: 'asst-2', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] } })
      h0.emit({ type: 'assistant', uuid: 'asst-3', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 3' }] } })
      await tick()

      // Discard after asst-2 — keep [asst-1, asst-2], drop asst-3.
      const y = await sm.discard(info.id, 'asst-2')
      expect(spy).toHaveBeenCalledOnce()
      const [fromId, toId, keepMsg, keepPatch] = spy.mock.calls[0]
      expect(fromId).toBe(info.id)
      expect(toId).toBe(y.id)
      // Patches kept = inherited anchor assistant uuids.
      expect(keepPatch).toEqual(new Set(['asst-1', 'asst-2']))
      // User message ids kept = user uuids in the kept-prefix seed. The mock
      // SDK emits no real disk transcript, so the seed is X's seq store —
      // which holds the 'hi' we sent. Assert it's included.
      expect(keepMsg.size).toBeGreaterThan(0)
    })

    it('listDiscardAnchors returns anchors with previews', async () => {
      const info = await sm.create({ cwd: dir })
      const h0 = mockHandles.at(-1)!
      await sm.send(info.id, 'hi')
      completeTurn(h0, info.id, 'asst-1')
      await waitFor(() => sm.get(info.id).lastTurnAt !== undefined)
      await waitFor(async () => (await anchorsOf(info.id)).length > 0)

      const { anchors } = await sm.listDiscardAnchors(info.id)
      expect(anchors).toHaveLength(1)
      expect(anchors[0].uuid).toBe('asst-1')
      // Preview: the mock SDK doesn't write a disk transcript, so
      // readHistoryEntries returns nothing and the preview degrades to a
      // placeholder. (Real preview content is exercised by the e2e check
      // in the plan, not this unit test.)
      expect(anchors[0].preview).toBe('(reply not found on disk)')
    })
  })
})

describe('resolveConfiguredModel with a profile modelList', () => {
  const list = ['anthropic/claude-sonnet-4-20250514', 'deepseek/deepseek-v4-pro']
  it('resolves a bare short name against the given list', () => {
    expect(resolveConfiguredModel('deepseek-v4-pro', list)).toBe('deepseek/deepseek-v4-pro')
  })
  it('leaves a provider-prefixed id unchanged', () => {
    expect(resolveConfiguredModel('myprovider/gpt-5.6', list)).toBe('myprovider/gpt-5.6')
  })
  it('falls back to the default (active-profile) list when omitted', () => {
    // Default list: 'anthropic/claude-sonnet-4-20250514' is the first entry.
    // 'claude-opus-4-20250514' is a bare name in the default list that
    // resolves to itself (exact match).
    expect(resolveConfiguredModel('claude-opus-4-20250514')).toBe('claude-opus-4-20250514')
  })
})

describe('cliDebug resolution', () => {
  it('resolves the effective cliDebug as session override ?? global default', () => {
    // defaultConfig.cliDebug = false (the DEFAULTS default)
    const smLocal = new SessionManager({ store: new SessionStore({ stateDir: makeTmpDir() }) })
    const sess = { cliDebug: undefined } as Session
    // No override → false (global default)
    expect((smLocal as unknown as { resolveCliDebug(s: Session): boolean }).resolveCliDebug(sess)).toBe(false)
    // Explicit session override → true
    sess.cliDebug = true
    expect((smLocal as unknown as { resolveCliDebug(s: Session): boolean }).resolveCliDebug(sess)).toBe(true)
    // Explicit false override
    sess.cliDebug = false
    expect((smLocal as unknown as { resolveCliDebug(s: Session): boolean }).resolveCliDebug(sess)).toBe(false)
  })
})

describe('cliDebug persistence', () => {
  it('writeStore round-trips cliDebug', async () => {
    const dir = makeTmpDir()
    const store = new SessionStore({ stateDir: dir })
    const smLocal = new SessionManager({ store })
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    // Initially undefined (session-level default)
    expect(store.get(info.id)?.cliDebug).toBeUndefined()
    // Directly mutate the live session's cliDebug to simulate what the
    // PUT route (Task 5) will do, then trigger a persist.
    const session = (smLocal as unknown as { sessions: Map<string, Session> }).sessions.get(info.id)
    expect(session).toBeDefined()
    session!.cliDebug = true
    ;(smLocal as unknown as { writeStore(s: Session): void }).writeStore(session!)
    expect(store.get(info.id)?.cliDebug).toBe(true)
  })
})

describe('setCliDebug', () => {
  it('sets per-session cliDebug to true and persists', async () => {
    const storeLocal = new SessionStore({ stateDir: makeTmpDir() })
    await storeLocal.load()
    const smLocal = new SessionManager({ store: storeLocal })
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    const result = await smLocal.setCliDebug(info.id, { cliDebug: true })
    expect(result.cliDebug.perSession).toBe(true)
    expect(result.cliDebug.effective).toBe(true)
    expect(result.note).toBe('applies on the next session start')
    expect(storeLocal.get(info.id)?.cliDebug).toBe(true)
  })

  it('clears per-session cliDebug with null and persists', async () => {
    const storeLocal = new SessionStore({ stateDir: makeTmpDir() })
    await storeLocal.load()
    const smLocal = new SessionManager({ store: storeLocal })
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await smLocal.setCliDebug(info.id, { cliDebug: true })
    const result = await smLocal.setCliDebug(info.id, { cliDebug: null })
    expect(result.cliDebug.perSession).toBeUndefined()
    expect(result.cliDebug.effective).toBe(false)
    expect(storeLocal.get(info.id)?.cliDebug).toBeUndefined()
  })

  it('throws 400 when cliDebug is missing from body', async () => {
    const smLocal = new SessionManager({ store: new SessionStore({ stateDir: makeTmpDir() }) })
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await expect(smLocal.setCliDebug(info.id, {})).rejects.toThrow(/cliDebug.*required/)
  })
})

describe('getDiagnostics', () => {
  it('returns the expected diagnostics shape', async () => {
    const smLocal = new SessionManager({ store: new SessionStore({ stateDir: makeTmpDir() }) })
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    const result = await smLocal.getDiagnostics(info.id)
    expect(result.cliDebug).toEqual({ global: false, perSession: undefined, effective: false })
    expect(result.stderrTail).toEqual([])
    expect(result.debugLog).toEqual({ exists: false })
  })

  it('reflects per-session override in effective', async () => {
    const smLocal = new SessionManager({ store: new SessionStore({ stateDir: makeTmpDir() }) })
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await smLocal.setCliDebug(info.id, { cliDebug: true })
    const result = await smLocal.getDiagnostics(info.id)
    expect(result.cliDebug.perSession).toBe(true)
    expect(result.cliDebug.effective).toBe(true)
  })

  it('throws 404 for unknown session', async () => {
    const smLocal = new SessionManager({ store: new SessionStore({ stateDir: makeTmpDir() }) })
    await expect(smLocal.getDiagnostics('nonexistent')).rejects.toThrow(/not found/)
  })
})

describe('setAgent (mid-session persona switch)', () => {
  async function makeAgentStore() {
    const store = new AgentDefinitionStore({ stateDir: makeTmpDir() })
    await store.load()
    store.upsert({ name: 'reviewer', description: 'Reviews', prompt: 'P', enabled: true, createdAt: 1, updatedAt: 1 })
    store.upsert({ name: 'off', description: 'Disabled', prompt: 'P', enabled: false, createdAt: 1, updatedAt: 1 })
    return store
  }

  async function setup() {
    const sessionStore = new SessionStore({ stateDir: makeTmpDir() })
    await sessionStore.load()
    const agentStore = await makeAgentStore()
    const smLocal = new SessionManager({ store: sessionStore, agentStore })
    return { sessionStore, agentStore, smLocal }
  }

  it('forwards the name through applyFlagSettings and reports it on SessionInfo', async () => {
    const { smLocal, sessionStore } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    const handle = mockHandles[mockHandles.length - 1]
    handle.applyFlagSettings.mockClear()

    const next = await smLocal.setAgent(info.id, 'reviewer')

    expect(handle.applyFlagSettings).toHaveBeenCalledWith({ agent: 'reviewer' })
    expect(next.agent).toBe('reviewer')
    // Persisted, so every re-spawn path picks it up (see the respawn test).
    expect(sessionStore.get(info.id)?.agent).toBe('reviewer')
    await smLocal.shutdown()
  })

  it('sends null (not undefined) when clearing, so the flag layer is emptied', async () => {
    const { smLocal, sessionStore } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model', agent: 'reviewer' })
    const handle = mockHandles[mockHandles.length - 1]
    handle.applyFlagSettings.mockClear()

    const next = await smLocal.setAgent(info.id, null)

    // `undefined` would be dropped by JSON serialization and silently no-op.
    expect(handle.applyFlagSettings).toHaveBeenCalledWith({ agent: null })
    expect(next.agent).toBeUndefined()
    expect(sessionStore.get(info.id)?.agent).toBeUndefined()
    await smLocal.shutdown()
  })

  it('rejects an unknown or disabled name without touching the SDK', async () => {
    const { smLocal, sessionStore } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    const handle = mockHandles[mockHandles.length - 1]
    handle.applyFlagSettings.mockClear()

    await expect(smLocal.setAgent(info.id, 'ghost')).rejects.toThrow('agent "ghost" is not defined')
    await expect(smLocal.setAgent(info.id, 'off')).rejects.toThrow('agent "off" is disabled')

    expect(handle.applyFlagSettings).not.toHaveBeenCalled()
    expect(sessionStore.get(info.id)?.agent).toBeUndefined()
    await smLocal.shutdown()
  })

  it('rejects every name when no agent store is mounted', async () => {
    const sessionStore = new SessionStore({ stateDir: makeTmpDir() })
    await sessionStore.load()
    const smLocal = new SessionManager({ store: sessionStore }) // no agentStore
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await expect(smLocal.setAgent(info.id, 'reviewer')).rejects.toThrow('agent "reviewer" is not defined')
    // Clearing is still fine — it needs no definition to resolve.
    await expect(smLocal.setAgent(info.id, null)).resolves.toMatchObject({ agent: undefined })
    await smLocal.shutdown()
  })

  it('carries the switched persona into a respawn without any explicit replay', async () => {
    // This is the behaviour that makes setAgent cheaper than setFastMode:
    // `agent` is a real Options field, so persisting s.agent is enough for
    // resume / fork / crash-respawn to come up in the new persona.
    const { smLocal } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await smLocal.setAgent(info.id, 'reviewer')

    await smLocal.unload(info.id)
    await smLocal.resume(info.id)

    expect(mockHandles[mockHandles.length - 1].options.agent).toBe('reviewer')
    await smLocal.shutdown()
  })

  it('carries a SWITCHED persona through fork (not just the create-time one)', async () => {
    // fork reads `live ?? store.get(id)`, a different branch from resume's
    // meta lookup — so resume passing doesn't imply fork does.
    const { smLocal } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await smLocal.setAgent(info.id, 'reviewer')
    // fork refuses a session with no completed turn, so land one first.
    const sourceHandle = mockHandles[mockHandles.length - 1]
    smLocal.send(info.id, 'hi')
    sourceHandle.emit({ type: 'result' })
    await tick()

    await smLocal.fork(info.id)

    expect(mockHandles[mockHandles.length - 1].options.agent).toBe('reviewer')
    await smLocal.shutdown()
  })

  it('carries the persona across /clear', async () => {
    // /clear (and compact, same path) resets the conversation, not the
    // session's configuration — the persona must survive like skillOverride
    // and toolProfile do.
    const { smLocal } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await smLocal.setAgent(info.id, 'reviewer')

    await smLocal.clear(info.id)

    expect(mockHandles[mockHandles.length - 1].options.agent).toBe('reviewer')
    await smLocal.shutdown()
  })

  it('drops the persona on respawn once its definition is disabled', async () => {
    const { smLocal, agentStore } = await setup()
    const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
    await smLocal.setAgent(info.id, 'reviewer')

    // effectiveStartAsAgent's drop-guard: a persona the user turned off must
    // not be resurrected by a respawn.
    agentStore.upsert({ name: 'reviewer', description: 'Reviews', prompt: 'P', enabled: false, createdAt: 1, updatedAt: 2 })
    await smLocal.unload(info.id)
    await smLocal.resume(info.id)

    expect(mockHandles[mockHandles.length - 1].options.agent).toBeUndefined()
    await smLocal.shutdown()
  })

  it('404s on an unknown session', async () => {
    const { smLocal } = await setup()
    await expect(smLocal.setAgent('nope', 'reviewer')).rejects.toThrow(/not found/)
    await smLocal.shutdown()
  })

  describe('via the generic /settings door', () => {
    it('validates a raw Settings.agent and mirrors it onto the session', async () => {
      const { smLocal, sessionStore } = await setup()
      const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
      const handle = mockHandles[mockHandles.length - 1]
      handle.applyFlagSettings.mockClear()

      const next = await smLocal.applySettings(info.id, { agent: 'reviewer' } as never)

      expect(handle.applyFlagSettings).toHaveBeenCalledWith(expect.objectContaining({ agent: 'reviewer' }))
      // Without the mirror, SessionInfo.agent would disagree with the live
      // process forever — the exact desync this feature exists to avoid.
      expect(next.agent).toBe('reviewer')
      expect(sessionStore.get(info.id)?.agent).toBe('reviewer')
      await smLocal.shutdown()
    })

    it('rejects an unknown / disabled name instead of forwarding it', async () => {
      const { smLocal } = await setup()
      const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model' })
      const handle = mockHandles[mockHandles.length - 1]
      handle.applyFlagSettings.mockClear()

      await expect(smLocal.applySettings(info.id, { agent: 'ghost' } as never))
        .rejects.toThrow('agent "ghost" is not defined')
      await expect(smLocal.applySettings(info.id, { agent: 'off' } as never))
        .rejects.toThrow('agent "off" is disabled')

      expect(handle.applyFlagSettings).not.toHaveBeenCalled()
      await smLocal.shutdown()
    })

    it('normalizes a blank name to null so the CLI never sees an empty agent', async () => {
      const { smLocal } = await setup()
      const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model', agent: 'reviewer' })
      const handle = mockHandles[mockHandles.length - 1]
      handle.applyFlagSettings.mockClear()

      const next = await smLocal.applySettings(info.id, { agent: '  ' } as never)

      expect(handle.applyFlagSettings).toHaveBeenCalledWith(expect.objectContaining({ agent: null }))
      expect(next.agent).toBeUndefined()
      await smLocal.shutdown()
    })

    it('leaves the persona untouched when the payload has no agent key', async () => {
      const { smLocal } = await setup()
      const info = await smLocal.create({ cwd: TEST_CWD, model: 'test-model', agent: 'reviewer' })

      const next = await smLocal.applySettings(info.id, { autoCompactEnabled: true } as never)

      expect(next.agent).toBe('reviewer')
      await smLocal.shutdown()
    })
  })
})

describe('create() worktree isolation', () => {
  const execFile = promisify(execFileCb)
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('provisions a linked worktree and spawns inside it when isolateWorktree is true', async () => {
    const head = (await execFile('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim()
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    expect(info.cwd).toBe(wtPath)
    expect(info.worktree).toEqual({ mainRepoPath: repo, branch: `crw/${info.id.slice(0, 8)}`, baseSha: head, path: wtPath })
    expect(store.get(info.id)?.worktree).toEqual({ mainRepoPath: repo, branch: `crw/${info.id.slice(0, 8)}`, baseSha: head, path: wtPath })
    // the subprocess actually spawned with the worktree as its cwd
    expect(mockHandles[0].options.cwd).toBe(wtPath)
  })

  it('rejects a non-boolean isolateWorktree with 400', async () => {
    await expect(sm.create({ cwd: TEST_CWD, model: 'test-model', isolateWorktree: 'yes' } as unknown as Parameters<SessionManager['create']>[0]))
      .rejects.toMatchObject({ status: 400 })
  })

  it('rejects worktree isolation outside a git repo with 400', async () => {
    const plain = makeTmpDir()
    await expect(sm.create({ cwd: plain, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0]))
      .rejects.toMatchObject({ status: 400 })
    rmRf(plain)
  })

  it('rejects native sandbox BEFORE provisioning a worktree', async () => {
    await expect(sm.create({
      provider: 'native',
      cwd: repo,
      model: 'test-model',
      isolateWorktree: true,
      sandbox: { enabled: true },
    } as unknown as Parameters<SessionManager['create']>[0]))
      .rejects.toMatchObject({ status: 501, message: 'provider native does not support sandbox' })
    // No side effects: the guard runs before provisionWorktree, so no worktree
    // dir exists and no Claude subprocess handle was spawned either.
    expect(existsSync(join(dir, 'worktrees'))).toBe(false)
    expect(mockHandles).toHaveLength(0)
  })
})

describe('clear() worktree inheritance (legacy path-less meta)', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('backfills worktree.path from X’s cwd onto Y and the orphan sweep spares the inherited dir', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    // Simulate the pre-`path` era: strip the recorded path from the live
    // session AND the persisted meta, then age the dir past the sweep's
    // grace window so sparing it is meaningful.
    const xWt = store.get(info.id)!.worktree!
    const legacyWt = { mainRepoPath: xWt.mainRepoPath, branch: xWt.branch, baseSha: xWt.baseSha }
    const internals = sm as unknown as {
      sessions: Map<string, { worktree?: typeof legacyWt }>
      sweepOrphansTick: () => void
    }
    internals.sessions.get(info.id)!.worktree = legacyWt
    store.upsert({ ...store.get(info.id)!, worktree: legacyWt })
    const back = new Date(Date.now() - 11 * 60_000)
    await nodeFs.utimes(wtPath, back, back)

    const next = await sm.clear(info.id)

    // X is gone; Y's meta carries the isolation WITH the dir backfilled —
    // the successor now claims the inherited dir by recorded path, not by
    // fallback.
    expect(store.get(info.id)).toBeUndefined()
    expect(next.worktree?.path).toBe(wtPath)
    const yMeta = store.get(next.id)
    expect(yMeta?.worktree?.path).toBe(wtPath)
    expect(yMeta?.cwd).toBe(wtPath)

    // The GC tick's sweep must NOT remove the dir Y runs in. A backdated
    // unclaimed canary (name sorts last) gives a deterministic completion
    // signal: once the sweep has removed it, the spared dir was examined.
    const canary = join(dir, 'worktrees', 'zz-orphan-canary')
    await nodeFs.mkdir(canary, { recursive: true })
    await nodeFs.utimes(canary, back, back)
    internals.sweepOrphansTick()
    await waitFor(() => !existsSync(canary))
    await expect(nodeFs.access(wtPath)).resolves.toBeUndefined()
  })
})

describe('resume() worktree recreate chain', () => {
  const execFile = promisify(execFileCb)
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  /** Create an isolated session, complete one turn, and unload it so the
   *  next resume takes the store→spawn path (the recreate chain's caller). */
  async function dormantIsolatedSession() {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    mockHandles.length = 0
    return info
  }

  it('recreates a GC’d worktree from its branch and resumes inside it', async () => {
    const info = await dormantIsolatedSession()
    const wtPath = join(dir, 'worktrees', info.id)
    expect(existsSync(wtPath)).toBe(true)
    // Realistic manual deletion: plain rm leaves a stale git registration
    // behind — the recreate path must prune it and re-add at the same path.
    await nodeFs.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })

    const resumed = await sm.resume(info.id)

    expect(existsSync(wtPath)).toBe(true)
    expect(resumed.cwd).toBe(wtPath)
    // The subprocess was spawned inside the REBUILT worktree, with resume=id.
    expect(mockHandles[0].options.cwd).toBe(wtPath)
    expect(mockHandles[0].options.resume).toBe(info.id)
    // Isolation metadata survived: same branch, still persisted.
    const meta = store.get(info.id)!
    expect(meta.cwd).toBe(wtPath)
    expect(meta.worktree).toEqual({ mainRepoPath: repo, branch: `crw/${info.id.slice(0, 8)}`, baseSha: expect.any(String), path: wtPath })
  })

  it('backfills worktree.path onto a legacy path-less meta when recreate runs', async () => {
    const info = await dormantIsolatedSession()
    const wtPath = join(dir, 'worktrees', info.id)
    // Pre-`path` era meta: strip the recorded path, then delete the dir so
    // resume takes the recreate chain.
    const xWt = store.get(info.id)!.worktree!
    const legacyWt = { mainRepoPath: xWt.mainRepoPath, branch: xWt.branch, baseSha: xWt.baseSha }
    store.upsert({ ...store.get(info.id)!, worktree: legacyWt })
    await nodeFs.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })

    await sm.resume(info.id)

    // The recreated meta is healed: the dir it re-landed in is recorded, so
    // later cleanup / dirty-check / sweeps need no cwd-hint fallback.
    const meta = store.get(info.id)!
    expect(meta.cwd).toBe(wtPath)
    expect(meta.worktree).toEqual({ ...legacyWt, path: wtPath })
  })

  it('recreates the worktree from baseSha when the branch was deleted too', async () => {
    const info = await dormantIsolatedSession()
    const wtPath = join(dir, 'worktrees', info.id)
    const branch = `crw/${info.id.slice(0, 8)}`
    await nodeFs.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    // Clear the stale registration first — git refuses to delete a branch
    // that a registered worktree still references.
    await execFile('git', ['-C', repo, 'worktree', 'prune'])
    await execFile('git', ['-C', repo, 'branch', '-D', branch])

    const resumed = await sm.resume(info.id)

    expect(existsSync(wtPath)).toBe(true)
    expect(resumed.cwd).toBe(wtPath)
    expect(mockHandles[0].options.cwd).toBe(wtPath)
    // The recreate re-created the same-named branch off baseSha.
    await expect(execFile('git', ['-C', repo, 'rev-parse', '--verify', branch])).resolves.toBeDefined()
  })

  it('falls back to the main repo (worktree cleared) when the branch and baseSha are both gone', async () => {
    const info = await dormantIsolatedSession()
    const wtPath = join(dir, 'worktrees', info.id)
    await nodeFs.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    // Hand-built metadata pointing at a branch and commit that never existed.
    const meta = store.get(info.id)!
    store.upsert({ ...meta, worktree: { ...meta.worktree!, branch: 'crw/nonexistent', baseSha: '0'.repeat(40) } })

    const resumed = await sm.resume(info.id)

    expect(resumed.cwd).toBe(repo)
    expect(resumed.worktree).toBeUndefined()
    // The subprocess spawned in the main repo, and the fallback is persisted
    // so the next resume doesn't re-walk the chain.
    expect(mockHandles[0].options.cwd).toBe(repo)
    expect(store.get(info.id)?.worktree).toBeUndefined()
    expect(store.get(info.id)?.cwd).toBe(repo)
  })

  it('rethrows a transient recreate failure while the main repo is still a git repo (isolation kept)', async () => {
    const info = await dormantIsolatedSession()
    const wtPath = join(dir, 'worktrees', info.id)
    await nodeFs.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    // The main repo is untouched and still a valid git repo — the recreate
    // throw is transient (e.g. lock contention). Forced via the wrapped
    // module mock; the real chain would be exercised again on retry.
    vi.mocked(ensureWorktreeForResume).mockImplementationOnce(
      () => Promise.reject(new Error('ELOCK: index.lock')),
    )

    // Resume fails LOUDLY with the underlying error instead of silently
    // de-isolating the session.
    await expect(sm.resume(info.id)).rejects.toThrow(/ELOCK/)

    // No persisted de-isolation: meta keeps the worktree + worktree cwd, so
    // a retry walks the recreate chain again.
    expect(store.get(info.id)?.worktree).toEqual(info.worktree)
    expect(store.get(info.id)?.cwd).toBe(wtPath)
  })

  it('falls back to the main repo when mainRepoPath is no longer a git repo (recreate throws)', async () => {    // Task 3 review ruling: ensureWorktreeForResume THROWS (via
    // getGitCommonDir) when mainRepoPath exists but lost its .git. Resume
    // must treat that as "recreate impossible" and fall back — not 500.
    const info = await dormantIsolatedSession()
    const wtPath = join(dir, 'worktrees', info.id)
    await nodeFs.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    await nodeFs.rm(join(repo, '.git'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })

    const resumed = await sm.resume(info.id)

    expect(resumed.cwd).toBe(repo)
    expect(resumed.worktree).toBeUndefined()
    expect(mockHandles[0].options.cwd).toBe(repo)
    expect(store.get(info.id)?.worktree).toBeUndefined()
  })
})

describe('fork() worktree fallback', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('fork() of an isolated session lands in the main repo without isolation metadata', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    expect(info.worktree).toBeDefined()
    // Complete one turn so the fork() lastTurnAt guard passes.
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()

    const forked = await sm.fork(info.id)

    // The fork falls back to the user's main repo — two sessions sharing one
    // worktree is a clobber hazard, so the fork never lands in the source's.
    expect(forked.cwd).toBe(info.worktree!.mainRepoPath)
    // worktree is not in forkOpts's explicit copy list — isolation does not
    // propagate; the user re-checks it on the fork's own create path.
    expect(forked.worktree).toBeUndefined()
    expect(store.get(forked.id)?.worktree).toBeUndefined()
    // the fork's subprocess actually spawned in the main repo
    expect(mockHandles[1].options.cwd).toBe(info.worktree!.mainRepoPath)
  })
})

describe('clear() worktree isolation', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('clear keeps the fresh session inside the worktree with the isolation metadata', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    // Complete one turn so clear() passes its phase guards.
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()

    const next = await sm.clear(info.id)

    // Y runs in X's worktree dir (X's cwd IS the worktree path)...
    expect(next.cwd).toBe(wtPath)
    // ...and carries the isolation metadata X had — without it Y would be an
    // unbadged session in a worktree whose delete-confirm dirty check and
    // cleanup never engage.
    expect(next.worktree).toEqual(info.worktree)
    expect(store.get(next.id)?.worktree).toEqual(info.worktree)
    expect(store.get(next.id)?.cwd).toBe(wtPath)
    // The fresh spawn actually happened inside the worktree.
    expect(mockHandles[1].options.cwd).toBe(wtPath)
    // The worktree dir survives the clear (clear unloads X, never deletes it).
    expect(existsSync(wtPath)).toBe(true)
  })

  it('clear of a non-isolated session stays clean of worktree metadata', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()

    const next = await sm.clear(info.id)

    expect(next.cwd).toBe(repo)
    expect(next.worktree).toBeUndefined()
    expect(store.get(next.id)?.worktree).toBeUndefined()
  })

  it('successful permanent clear preserves the inherited worktree', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      writeTranscriptArtifacts(dir, info.id)
      const next = await sm.clear(info.id, { deleteTranscript: true })

      expect(next.cwd).toBe(wtPath)
      expect(existsSync(wtPath)).toBe(true)
      expect(store.get(info.id)).toBeUndefined()
      expect(store.get(next.id)?.cwd).toBe(wtPath)
    } finally {
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })

  it('recognizes a surviving worktree consumer through a filesystem alias', async () => {
    const wtPath = join(dir, 'worktrees', 'source')
    const aliasPath = join(dir, 'worktrees', 'alias')
    mkdirSync(wtPath, { recursive: true })
    symlinkSync(wtPath, aliasPath, process.platform === 'win32' ? 'junction' : 'dir')
    const worktree = { mainRepoPath: repo, branch: 'crw/test', baseSha: '0'.repeat(40), path: wtPath }
    store.upsert({ id: 'source', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, cwd: wtPath, worktree })
    store.upsert({
      id: 'survivor', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false,
      cwd: aliasPath, worktree: { ...worktree, path: aliasPath },
    })
    const smPrivate = sm as unknown as {
      hasSurvivingWorktreeConsumer: (id: string, meta: unknown) => Promise<boolean>
    }

    expect(await smPrivate.hasSurvivingWorktreeConsumer('source', store.get('source')!)).toBe(true)
  })

  it('protects a worktree used as another session plain cwd', async () => {
    const wtPath = join(dir, 'worktrees', 'source')
    mkdirSync(wtPath, { recursive: true })
    const worktree = { mainRepoPath: repo, branch: 'crw/test', baseSha: '0'.repeat(40), path: wtPath }
    store.upsert({ id: 'source', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, cwd: wtPath, worktree })
    store.upsert({ id: 'plain-cwd', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, cwd: wtPath })
    const smPrivate = sm as unknown as {
      hasSurvivingWorktreeConsumer: (id: string, meta: unknown) => Promise<boolean>
    }

    expect(await smPrivate.hasSurvivingWorktreeConsumer('source', store.get('source')!)).toBe(true)
  })

  it('protects a worktree containing another session nested plain cwd', async () => {
    const wtPath = join(dir, 'worktrees', 'source')
    const nestedCwd = join(wtPath, 'nested')
    mkdirSync(nestedCwd, { recursive: true })
    const worktree = { mainRepoPath: repo, branch: 'crw/test', baseSha: '0'.repeat(40), path: wtPath }
    store.upsert({ id: 'source', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, cwd: wtPath, worktree })
    store.upsert({ id: 'nested-cwd', createdAt: 1, lastActivityAt: 1, messageCount: 0, terminated: false, cwd: nestedCwd })
    const smPrivate = sm as unknown as {
      hasSurvivingWorktreeConsumer: (id: string, meta: unknown) => Promise<boolean>
    }

    expect(await smPrivate.hasSurvivingWorktreeConsumer('source', store.get('source')!)).toBe(true)
  })

  it('permanent clear and its deletion retry preserve the replacement worktree', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    const realConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const rmSpy = vi.spyOn(nodeFs, 'rm').mockRejectedValueOnce(new Error('transcript directory locked'))
    try {
      writeTranscriptArtifacts(dir, info.id)
      await expect(sm.clear(info.id, { deleteTranscript: true })).rejects.toThrow('transcript directory locked')
      const replacement = mockHandles[1].options.sessionId as string
      expect(existsSync(wtPath)).toBe(true)
      expect(store.get(replacement)?.cwd).toBe(wtPath)

      rmSpy.mockRestore()
      await sm.delete(info.id, { deleteTranscript: true })

      expect(existsSync(wtPath)).toBe(true)
      expect(store.get(info.id)).toBeUndefined()
      expect(store.get(replacement)?.cwd).toBe(wtPath)
    } finally {
      rmSpy.mockRestore()
      if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = realConfigDir
    }
  })
})

describe('orphan worktree sweep (health-tick wiring)', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  /** Fire the manager's per-tick sweep (what the 60s health monitor calls)
   *  and give the async fire-and-forget sweep time to settle. */
  const sweepTick = async () => {
    ;(sm as unknown as { sweepOrphansTick(): void }).sweepOrphansTick()
    await new Promise((r) => setTimeout(r, 100))
  }

  it('removes an old orphaned dir no session claims', async () => {
    const orphan = join(dir, 'worktrees', 'orphan-id-1')
    await nodeFs.mkdir(orphan, { recursive: true })
    const old = new Date(Date.now() - 11 * 60_000)
    await nodeFs.utimes(orphan, old, old)

    await sweepTick()

    await waitFor(() => !existsSync(orphan))
    expect(existsSync(orphan)).toBe(false)
  })

  it('keeps an old dir claimed by a live successor via worktree.path (/clear inheritance)', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'result' })
    await tick()
    // Backdate BEFORE clear: /clear never touches the dir, so without the
    // worktree.path guard the sweep would see an old dir whose NAME matches
    // no persisted-or-live session (X was removed from both; Y has a new id).
    const old = new Date(Date.now() - 11 * 60_000)
    await nodeFs.utimes(wtPath, old, old)

    await sm.clear(info.id)
    expect(existsSync(wtPath)).toBe(true)

    await sweepTick()

    expect(existsSync(wtPath)).toBe(true)
  })
})

describe('delete() / setCwd() worktree cleanup', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let repo: string

  beforeAll(async () => {
    repo = await makeRepo()
  })
  afterAll(async () => {
    await cleanupGitFixtures()
  })
  beforeEach(async () => {
    mockHandles.length = 0
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    sm = new SessionManager({ store })
  })
  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('delete removes the worktree dir but keeps the branch', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    expect(existsSync(wtPath)).toBe(true)

    await sm.delete(info.id)

    // The worktree dir is gone — no residual for this session id...
    expect(existsSync(wtPath)).toBe(false)
    expect(existsSync(join(dir, 'worktrees', info.id))).toBe(false)
    // ...but the branch survives (deleted sessions KEEP their branches).
    const branch = `crw/${info.id.slice(0, 8)}`
    expect(await branchExists(repo, branch)).toBe(true)
    // The persistence entry itself is dropped as usual.
    expect(store.get(info.id)).toBeUndefined()
  })

  it('discard tears down the discarded session’s worktree (fork lands in the main repo)', async () => {
    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    const wtPath = join(dir, 'worktrees', info.id)
    expect(existsSync(wtPath)).toBe(true)
    // Complete a turn with a known assistant uuid so the pump records the
    // anchor discard() forks from (success result → turnAnchorStore.append).
    await sm.send(info.id, 'hi')
    mockHandles[0].emit({ type: 'assistant', uuid: 'asst-1', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } })
    mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'res-1', session_id: info.id, is_error: false, usage: { input_tokens: 1, iterations: [] }, modelUsage: {} })
    // The anchor write is async — poll for the sidecar to land.
    const smAny = sm as unknown as { turnAnchorStore: { load: (id: string) => Promise<Array<{ assistantUuid: string }> | null> } }
    for (let i = 0; i < 60; i++) {
      if ((await smAny.turnAnchorStore.load(info.id))?.length) break
      await tick()
    }

    const y = await sm.discard(info.id, 'asst-1')

    // The fork landed in the main repo per the fork ruling, so X's worktree
    // is ownerless after the discard — unload() alone would leak the dir and
    // the git registration forever.
    expect(y.cwd).toBe(repo)
    expect(existsSync(wtPath)).toBe(false)
    // Cleanup removes the dir but keeps the branch (same contract as delete).
    expect(await branchExists(repo, `crw/${info.id.slice(0, 8)}`)).toBe(true)
  })

  it('setCwd clears the worktree field and invalidates the snapshot-store meta', async () => {    const info = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as Parameters<SessionManager['create']>[0])
    // setCwd targets the dormant (unloaded) session — a live one is blocked
    // with "sleep it first".
    mockHandles[0].emit({ type: 'result' })
    await tick()
    await sm.unload(info.id)
    mockHandles.length = 0

    // Seed a snapshot meta for the session through the store's own API
    // (same stateDir the manager's snapshot store writes to).
    const snapStore = new SnapshotStore(dir)
    await snapStore.save(info.id, {
      version: 1, gitDir: '/g', worktree: '/w', scope: '.', byMessage: {}, patches: [],
    })
    expect(await snapStore.load(info.id)).not.toBeNull()

    const newCwd = makeTmpDir()
    try {
      const patched = await sm.setCwd(info.id, newCwd)

      expect(patched.worktree).toBeUndefined()
      expect(store.get(info.id)?.worktree).toBeUndefined()
      expect(store.get(info.id)?.cwd).toBe(newCwd)
      // Fire-and-forget remove — poll until the unlink lands.
      for (let i = 0; i < 50; i++) {
        if ((await snapStore.load(info.id)) === null) break
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(await snapStore.load(info.id)).toBeNull()
    } finally {
      rmRf(newCwd)
    }
    // Sanity: the branch the session kept still exists — setCwd must NOT
    // have tried to clean up the worktree.
    expect(await branchExists(repo, `crw/${info.id.slice(0, 8)}`)).toBe(true)
  })
})

describe('mergeResultFrames', () => {
  const assistant = (uuid: string): SDKMessage =>
    ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text: 'hi' }] } }) as unknown as SDKMessage
  const realResult = (assistantUuid: string): SDKMessage =>
    ({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: 'done', total_cost_usd: 1, assistantUuid }) as unknown as SDKMessage
  // The exact polluted record from session 07790d71: the CLI's queued-
  // completion placeholder persisted to the sidecar before the classifier
  // learned that total_cost_usd is session-cumulative.
  const placeholderResult = (assistantUuid: string): SDKMessage =>
    ({
      type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '',
      total_cost_usd: 18.077710999999997, duration_api_ms: 4877255, terminal_reason: 'completed',
      assistantUuid,
    }) as unknown as SDKMessage

  it('inserts each result after its assistant frame', () => {
    const merged = mergeResultFrames([assistant('a1')], [
      { resultUuid: 'r1', assistantUuid: 'a1', result: realResult('a1') },
    ])
    expect(merged).toHaveLength(2)
    expect((merged[1] as { type: string }).type).toBe('result')
  })

  it('drops sidecar entries the classifier now deems empty (heals pre-fix placeholder records)', () => {
    const merged = mergeResultFrames([assistant('a1'), assistant('a2')], [
      { resultUuid: 'r1', assistantUuid: 'a1', result: placeholderResult('a1') },
      { resultUuid: 'r2', assistantUuid: 'a2', result: realResult('a2') },
    ])
    expect(merged).toHaveLength(3)
    expect((merged[1] as { type: string }).type).toBe('assistant')
    expect((merged[2] as { type: string }).type).toBe('result')
  })
})

describe('projectSeedImageRefs / sidecarImageContentByUuid (Task 6 pure projection)', () => {
  const REF: ImageAttachmentRef = {
    id: imageRefId('c'.repeat(64)), mediaType: 'image/webp', bytes: 100, width: 4, height: 3,
  }
  const refBlock = { type: 'image' as const, attachment: REF }
  const b64 = { type: 'image' as const, source: { type: 'base64' as const, data: 'BBBB', media_type: 'image/webp' } }
  const handle = imageHandleText(REF, '/store/img')
  const handleBlock = { type: 'text', text: handle }
  const user = (uuid: string, content: unknown): SDKMessage =>
    ({ type: 'user', uuid, message: { role: 'user', content } }) as unknown as SDKMessage
  const contentOf = (m: SDKMessage): unknown => (m as { message: { content: unknown } }).message.content

  it('sidecarImageContentByUuid maps uuid → public ref content, skipping evicted/non-user/no-ref rows', () => {
    const entries = [
      { seq: 0, uuid: 'u1', msg: user('u1', [{ type: 'text', text: 'hi' }, refBlock]) },
      { seq: 1, uuid: 'u2', evicted: true, msg: user('u2', [refBlock]) }, // withdrawn
      { seq: 2, uuid: 'a1', msg: { type: 'assistant', message: { content: [refBlock] } } }, // not user
      { seq: 3, uuid: 'u3', msg: user('u3', [b64]) }, // no ref
      { seq: 4, uuid: null, msg: user('x', [refBlock]) }, // no uuid
    ]
    const map = sidecarImageContentByUuid(entries as never)
    expect([...map.keys()]).toEqual(['u1'])
    expect(map.get('u1')).toEqual([{ type: 'text', text: 'hi' }, refBlock])
  })

  it('prefers the sidecar public content wholesale by uuid (over an altered handle)', () => {
    const altered = handle.replace(`attachment:${REF.id}`, `attachment:sha256:${'d'.repeat(64)}`)
    const seed = [user('u1', [{ type: 'text', text: altered }, b64])]
    const map = new Map<string, unknown[]>([['u1', [{ type: 'text', text: 'hi' }, refBlock]]])
    const out = projectSeedImageRefs(seed, map)
    expect(contentOf(out[0])).toEqual([{ type: 'text', text: 'hi' }, refBlock])
  })

  it('falls back to handle parsing when the sidecar has no ref for the uuid', () => {
    const seed = [user('v1', [handleBlock, b64])]
    const out = projectSeedImageRefs(seed, new Map())
    expect(contentOf(out[0])).toEqual([refBlock])
  })

  it('leaves legacy base64 (no handle, no sidecar ref) unchanged by identity', () => {
    const content = [{ type: 'text', text: 'old' }, b64]
    const seed = [user('v1', content)]
    const out = projectSeedImageRefs(seed, new Map())
    expect(out).toBe(seed) // nothing changed → original array
    expect(contentOf(out[0])).toBe(content)
  })

  it('passes non-user frames and string content through untouched', () => {
    const assistant = { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [handleBlock, b64] } } as unknown as SDKMessage
    const stringUser = { type: 'user', uuid: 'u2', message: { role: 'user', content: 'plain' } } as unknown as SDKMessage
    const seed = [assistant, stringUser]
    const out = projectSeedImageRefs(seed, new Map())
    expect(out).toBe(seed)
  })

  it('does not mutate the input seed messages', () => {
    const content = [handleBlock, b64]
    const seed = [user('v1', content)]
    projectSeedImageRefs(seed, new Map())
    expect(contentOf(seed[0])).toBe(content) // original untouched
    expect(content).toEqual([handleBlock, b64])
  })
})

describe('file-reference guidance (spawn + resume wiring)', () => {
  // The model receives plain `@path` text from the composer; every spawn path
  // must carry the guidance that tells it to read referenced paths. The
  // claude provider gets it via Options.systemPrompt preset-append (the CLI
  // appends it AFTER a main-thread agent's persona prompt — probe-verified,
  // see file-reference-guidance.test.ts), the native provider via
  // CreateSessionOptions.systemPromptAppend → renderSystem.
  let dir: string
  let store: SessionStore
  let sm: SessionManager

  const SIDE_CHAT_MARKER = 'You are in a side conversation, not the main thread.'

  beforeEach(async () => {
    mockHandles.length = 0
    mockGetSessionInfo.mockReset()
    mockGetSessionInfo.mockImplementation(async (id) => ({ sessionId: id }))
    mockListSessions.mockReset()
    mockListSessions.mockImplementation(async () => [])
    dir = makeTmpDir()
    store = new SessionStore({ stateDir: dir })
    await store.load()
    // autoResume on: the native recovery test ends the pump cleanly and lets
    // cleanupPump → autoResume → respawnInPlace drive the respawn (the
    // production entry point). Inert for the claude-mock tests here — the
    // mocked Query generator never ends on destroy.
    sm = new SessionManager({ store, autoResume: true })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  function appendOf(handle: { options: Record<string, unknown> }): string {
    const sp = handle.options.systemPrompt as { type?: string; append?: string } | undefined
    expect(sp?.type).toBe('preset')
    return sp?.append ?? ''
  }

  it('create() spawns with the guidance as a claude_code preset-append', async () => {
    await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    const sp = mockHandles[0].options.systemPrompt as Record<string, unknown>
    expect(sp).toMatchObject({ type: 'preset', preset: 'claude_code', snapshot: false })
    expect(sp.append).toContain(FILE_REFERENCE_GUIDANCE)
    // Exactly ONE occurrence: toContain alone cannot catch double-application.
    expect((sp.append as string).split(FILE_REFERENCE_GUIDANCE).length).toBe(2)
  })

  it('create() with a start-as agent keeps the persona AND carries the guidance', async () => {
    // Options.agent × preset-append compose in the CLI (the agent prompt is
    // the base, the append lands after it) — the host must pass BOTH, never
    // fold the guidance into a replacement prompt.
    await sm.create({ cwd: TEST_CWD, model: 'test-model', agent: 'persona-x' } as Parameters<SessionManager['create']>[0])
    expect(mockHandles[0].options.agent).toBe('persona-x')
    expect(appendOf(mockHandles[0])).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('create() keeps a caller-supplied custom systemPrompt as the prefix', async () => {
    await sm.create({ cwd: TEST_CWD, model: 'test-model', systemPrompt: 'CUSTOM-USER-PROMPT' } as Parameters<SessionManager['create']>[0])
    const sp = mockHandles[0].options.systemPrompt as { type?: string; prompt?: string }
    expect(sp.type).toBe('custom')
    expect(sp.prompt?.startsWith('CUSTOM-USER-PROMPT')).toBe(true)
    expect(sp.prompt).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('resume() re-applies the guidance on the respawned Query', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    await sm.unload(info.id)
    await sm.resume(info.id)
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.resume).toBe(info.id)
    expect(appendOf(mockHandles[1])).toContain(FILE_REFERENCE_GUIDANCE)
    // Exactly ONE occurrence on the respawn too (single-application pin).
    expect(appendOf(mockHandles[1]).split(FILE_REFERENCE_GUIDANCE).length).toBe(2)
  })

  it('fork() carries the guidance onto the forked spawn', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    // fork() requires a completed turn (meta.lastTurnAt).
    await sm.send(info.id, 'first')
    await tick()
    mockHandles[0].emit({ type: 'result', session_id: info.id })
    await tick()
    const forked = await sm.fork(info.id)
    const last = mockHandles[mockHandles.length - 1]
    expect(last.options.resume).toBe(info.id)
    expect(last.options.forkSession).toBe(true)
    expect(forked.id).not.toBe(info.id)
    expect(appendOf(last)).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('clear() carries the guidance onto the fresh replacement spawn', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    await sm.clear(info.id)
    const last = mockHandles[mockHandles.length - 1]
    expect(appendOf(last)).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('createSideChat() composes the guidance WITH the side-conversation instructions', async () => {
    const parent = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    await sm.createSideChat(parent.id)
    const append = appendOf(mockHandles[mockHandles.length - 1])
    expect(append).toContain(SIDE_CHAT_MARKER)
    expect(append).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('buildResumeOpts (autoResume / crash-recovery / restart) carries the guidance', async () => {
    const info = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
      respawnInPlace: (session: unknown, opts: Record<string, unknown>, reason: string) => Promise<void>
    }
    const session = internals.sessions.get(info.id)!
    const resumeOpts = await internals.buildResumeOpts(session)
    const sp = resumeOpts.systemPrompt as { type?: string; append?: string }
    expect(sp?.type).toBe('preset')
    expect(sp?.append).toContain(FILE_REFERENCE_GUIDANCE)
    // And the in-place respawn actually hands it to the provider.
    await internals.respawnInPlace(session, resumeOpts, 'test')
    expect(mockHandles).toHaveLength(2)
    expect(appendOf(mockHandles[1])).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('buildResumeOpts keeps the Side Chat instructions alongside the guidance', async () => {
    const parent = await sm.create({ cwd: TEST_CWD, model: 'test-model' })
    const side = await sm.createSideChat(parent.id)
    const internals = sm as unknown as {
      sessions: Map<string, unknown>
      buildResumeOpts: (session: unknown) => Promise<Record<string, unknown>>
    }
    const resumeOpts = await internals.buildResumeOpts(internals.sessions.get(side.id)!)
    const append = (resumeOpts.systemPrompt as { append?: string })?.append ?? ''
    expect(append).toContain(SIDE_CHAT_MARKER)
    expect(append).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('native create() renders the guidance into the API system prompt', async () => {
    const requests = captureNativeRequests(sm)
    const info = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' })
    await sm.send(info.id, 'hello')
    await waitFor(() => requests.length === 1)
    expect(requests[0].system).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('native Side Chat renders the instructions AND the guidance', async () => {
    const requests = captureNativeRequests(sm)
    const parent = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' })
    const side = await sm.createSideChat(parent.id)
    await sm.send(side.id, 'hello')
    await waitFor(() => requests.length === 1)
    expect(requests[0].system).toContain(SIDE_CHAT_MARKER)
    expect(requests[0].system).toContain(FILE_REFERENCE_GUIDANCE)
  })

  it('native auto-resume (respawnInPlace) re-applies the guidance on the recovered session', async () => {
    const requests = captureNativeRequests(sm)
    const info = await sm.create({ provider: 'native', cwd: dir, model: 'test-model' })
    await sm.send(info.id, 'first')
    await waitFor(() => requests.length === 1)
    const internals = sm as unknown as {
      sessions: Map<string, { handle: { destroy(reason: string): Promise<void> } }>
    }
    const session = internals.sessions.get(info.id)!
    const oldHandle = session.handle
    // End the pump cleanly: cleanupPump → autoResume → buildResumeOpts →
    // respawnInPlace is the production recovery entry point (a direct
    // respawnInPlace on a still-live pump would race the old pump's
    // cleanup tail).
    await oldHandle.destroy('test clean exit')
    await waitFor(() => session.handle !== oldHandle)
    await sm.send(info.id, 'second')
    await waitFor(() => requests.length === 2)
    expect(requests[1].system).toContain(FILE_REFERENCE_GUIDANCE)
  })
})
