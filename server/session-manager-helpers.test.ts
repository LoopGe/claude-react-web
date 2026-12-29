// Focused unit tests for pure session helper functions extracted from
// session-manager.test.ts: completion backfill, result-frame merging, seed
// image-ref projection and configured-model resolution.

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { imageRefId, type ImageAttachmentRef } from '../shared/image-attachment.js'
import { imageHandleText } from '../shared/image-handle.js'
import { subagentTranscriptPath } from './subagent-watcher.js'
import { resolveConfiguredModel } from './session-lifecycle.js'
import { backfillSubagentCompletions, mergeResultFrames, projectSeedImageRefs, sidecarImageContentByUuid } from './session-transcript-seed.js'

const dir = mkdtempSync(join(tmpdir(), 'claude-rw-sm-helpers-'))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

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

function writeSidecar(cwd: string, sessionId: string, agentId: string, stopReason: string, text: string): void {
  const p = subagentTranscriptPath(cwd, sessionId, agentId)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(
    p,
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stopReason } }) + '\n',
  )
}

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



describe('resolveConfiguredModel with a profile modelList', () => {
  const list = ['claude-sonnet-5', 'deepseek/deepseek-v4-pro']
  it('resolves a bare short name against the given list', () => {
    expect(resolveConfiguredModel('deepseek-v4-pro', list)).toBe('deepseek/deepseek-v4-pro')
  })
  it('leaves a provider-prefixed id unchanged', () => {
    expect(resolveConfiguredModel('myprovider/gpt-5.6', list)).toBe('myprovider/gpt-5.6')
  })
  it('falls back to the default (active-profile) list when omitted', () => {
    // The shipped default list is empty, so a bare id falls through unchanged.
    expect(resolveConfiguredModel('claude-opus-5')).toBe('claude-opus-5')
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

