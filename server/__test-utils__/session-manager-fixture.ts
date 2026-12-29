// Shared fixtures/helpers for SessionManager test suites. Keeps test doubles
// and real-temp-dir builders out of the 17k-line main suite so domain suites
// can import them without copying.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionManager } from '../session-manager.js'
import type { AgentProvider } from '../providers/types.js'
import type { AgentDefinitionStore } from '../agent-definition-store.js'
import type { NativeProvider } from '../providers/native/native-provider.js'
import type { CanonicalEvent } from '../providers/native/canonical.js'
import { subagentTranscriptPath } from '../subagent-watcher.js'
import { NativeSessionLog } from '../providers/native/session-log/log.js'

// Helper: yield to the event loop so the SessionManager's pump() can
// process whatever the mock just emitted. The pump iterates asynchronously,
// so a `setImmediate`-tick is enough to drain one message.
export const tick = () => new Promise((r) => setImmediate(r))
// Wall-clock wait for conditions that depend on real time — fs I/O (sidecar
// writes, the subagent watcher's async transcript tail) or long pump chains,
// which a fixed number of setImmediate ticks does not reliably span (ticks
// spend almost no wall time while the awaited work does; under CI load the
// gap widens). Polls every 5ms until the deadline, then reports the final
// state; callers assert the boolean (or ignore it when the condition is
// advisory). File-scope on purpose: the per-describe copies this replaces
// drifted (sync vs async cond, differing tick budgets) and had to be edited
// in lockstep.
export const waitFor = async (cond: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 5))
  }
}

export function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'claude-rw-sm-'))
}

// Resume validates that cwd exists. Use the host's real temp dir instead of
// POSIX /tmp, which is not guaranteed to exist on a Windows runner.
export const TEST_CWD = tmpdir()

/** A minimal seed pair: an Agent tool_use plus its async launch ack — the
 *  durable transcript shape the seed-time completion backfill scans for
 *  (shared by the SessionManager and discard describe blocks). */
export function ackSeed(toolUseId: string, agentId: string): unknown[] {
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
export function writeSidecar(cwd: string, sessionId: string, agentId: string, stopReason: string, text: string): void {
  const p = subagentTranscriptPath(cwd, sessionId, agentId)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(
    p,
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stopReason } }) + '\n',
  )
}

/** Create real CLI transcript artifacts for permanent-delete tests. */
export function writeTranscriptArtifacts(configDir: string, sessionId: string): { mainPath: string; sessionDir: string } {
  const projectDir = join(configDir, 'projects', 'D--test')
  const sessionDir = join(projectDir, sessionId)
  mkdirSync(join(sessionDir, 'subagents'), { recursive: true })
  const mainPath = join(projectDir, `${sessionId}.jsonl`)
  writeFileSync(mainPath, '{}\n')
  writeFileSync(join(sessionDir, 'subagents', 'agent-one.jsonl'), '{}\n')
  return { mainPath, sessionDir }
}

export function nativeTextTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 1, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 1 } },
  ]
}

export function nativeWriteTurn(toolUseId: string, filePath: string): CanonicalEvent[] {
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

export async function seedPreSelectionNativeLog(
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

export function legacyAgentStore(): AgentDefinitionStore {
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

export function captureNativeRequests(sm: SessionManager): Array<{ model: string; system: string }> {
  const requests: Array<{ model: string; system: string }> = []
  const provider = (sm as unknown as { providers: { get(name: string): NativeProvider } }).providers.get('native')
  provider._testStream = async function* (req: { model: string; system: string }) {
    requests.push({ model: req.model, system: req.system })
    for (const event of nativeTextTurn('done')) yield event
  }
  return requests
}

export type TestSubagentReader = {
  listSubagents(ref: { id: string; cwd: string }): Promise<string[]>
  readTranscript(ref: { id: string; cwd: string }, agentId: string): Promise<unknown[]>
}

export function subagentProviderForTest(sm: SessionManager, name: string): AgentProvider & { subagentTranscripts?: TestSubagentReader } {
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
export function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n') }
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
export function buildHangPlugin(root: string, id: string): string {
  const dir = join(root, id.replace(/\./g, '_'))
  mkdirSync(join(dir, 'dist'), { recursive: true })
  const manifest = {
    manifestVersion: 2, id, name: id, version: '1.0.0',
    engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    permissions: ['storage'],
    contributes: { commands: [{ id: `${id}.run`, title: 'Run' }], contextMenus: [], actions: [], configuration: { properties: [] } },
  }
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'dist', 'service.mjs'), `${PLUGIN_CHILD_RUNTIME}\nhandlers.executeCommand = async () => { await new Promise(() => {}) }\n`)
  return dir
}
