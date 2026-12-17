import { describe, it, expect } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paginateJsonl, turnAnchorsFromJsonl, sliceWindow, paginateRenderable, parseLastUserPrompt, readLastUserPrompt, deleteTranscriptFiles, normalize, historyEntriesFromJsonl, historySnapshotFromJsonl, readHistorySnapshot } from './history-reader.js'
import { jsonlPageCache } from './jsonl-cache.js'
import { fileHandleText } from '../shared/upload-handle.js'
import { imageHandleText } from '../shared/image-handle.js'
import { imageRefId, type ImageAttachmentRef } from '../shared/image-attachment.js'

// Creating a symlink needs no privileges on POSIX but does on Windows unless a
// junction is used. Probe once so the symlink test is skipped only where the
// platform genuinely forbids it, rather than silently passing.
const canSymlink = (() => {
  const base = mkdtempSync(join(tmpdir(), 'crw-sym-'))
  try {
    mkdirSync(join(base, 'target'))
    symlinkSync(join(base, 'target'), join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  } finally {
    // finally, not after the symlink: on a Windows box that forbids junctions
    // the throw would otherwise leak this temp dir on every test run.
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})()

// Build a JSONL transcript string from line objects. Trailing newline is
// required: the JSONL page cache parses only COMPLETE lines (up to the last
// '\n') — without it the final line is treated as a torn partial write.
function jsonl(lines: Array<Record<string, unknown>>): string {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

const SID = 'sess-1'

describe('paginateJsonl — filtering', () => {
  it('keeps user/assistant and drops attachment/last-prompt/ai-title/queue-operation', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'attachment', uuid: 'a1', attachment: {} },
      { type: 'assistant', uuid: 'as1', message: { role: 'assistant', content: [] } },
      { type: 'last-prompt', lastPrompt: 'x' },
      { type: 'ai-title', aiTitle: 'T' },
      { type: 'queue-operation', operation: 'add' },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.totalCount).toBe(2)
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['u1', 'as1'])
  })

  it('drops isMeta and isSidechain lines', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'real' } },
      { type: 'user', uuid: 'm1', isMeta: true, message: { role: 'user', content: 'meta' } },
      { type: 'assistant', uuid: 's1', isSidechain: true, message: { role: 'assistant', content: [] } },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.totalCount).toBe(1)
    expect((page.messages[0] as { uuid: string }).uuid).toBe('u1')
  })

  it('drops the SDK interrupt placeholder (string and text-block forms)', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'real prompt' } },
      { type: 'user', uuid: 'i1', message: { role: 'user', content: '[Request interrupted by user]' } },
      { type: 'user', uuid: 'i2', message: { role: 'user', content: '[Request interrupted by user for tool use]' } },
      {
        type: 'user',
        uuid: 'i3',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      },
      { type: 'assistant', uuid: 'as1', message: { role: 'assistant', content: [] } },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['u1', 'as1'])
  })

  it('keeps a real user message that merely mentions the interrupt text inline', () => {
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'u1',
        message: { role: 'user', content: 'why does [Request interrupted by user] show up?' },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.totalCount).toBe(1)
    expect((page.messages[0] as { uuid: string }).uuid).toBe('u1')
  })

  it('keeps only error/compact_boundary/api_retry system subtypes', () => {
    const raw = jsonl([
      { type: 'system', subtype: 'error', uuid: 'e1' },
      { type: 'system', subtype: 'compact_boundary', uuid: 'c1' },
      { type: 'system', subtype: 'api_retry', uuid: 'r1' },
      { type: 'system', subtype: 'init', uuid: 'i1' },
      { type: 'system', subtype: 'status', uuid: 'st1' },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['e1', 'c1', 'r1'])
  })

  it('tolerates blank lines and corrupt rows', () => {
    const raw = [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'a' } }),
      '',
      '{ not valid json',
      JSON.stringify({ type: 'assistant', uuid: 'as1', message: { role: 'assistant', content: [] } }),
    ].join('\n')
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.totalCount).toBe(2)
  })
})

describe('paginateJsonl — normalization', () => {
  it('preserves the compact-summary marker on disk-restored user frames', () => {
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'summary-1',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const [summary] = page.messages as Array<{ isCompactSummary?: boolean; restoredFromDisk?: boolean }>
    expect(summary.isCompactSummary).toBe(true)
    expect(summary.restoredFromDisk).toBe(true)
  })

  it('sets parent_tool_use_id to the tool_use_id for tool_result user lines', () => {
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'tr1',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-42', content: 'ok' }] },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect((page.messages[0] as { parent_tool_use_id: string }).parent_tool_use_id).toBe('tool-42')
  })

  it('sets parent_tool_use_id null for real prompts and assistants', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'plain prompt' } },
      { type: 'assistant', uuid: 'as1', message: { role: 'assistant', content: [] } },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const msgs = page.messages as Array<{ parent_tool_use_id: string | null }>
    expect(msgs[0].parent_tool_use_id).toBeNull()
    expect(msgs[1].parent_tool_use_id).toBeNull()
  })

  it('falls back to the sessionId arg when the line has no session id', () => {
    const raw = jsonl([{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'x' } }])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect((page.messages[0] as { session_id: string }).session_id).toBe(SID)
  })

  it('carries receivedAt from the on-disk timestamp so history shows its time', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'u1', timestamp: '2026-06-24T08:34:19.057Z', message: { role: 'user', content: 'x' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-06-24T08:34:23.548Z', message: { role: 'assistant', content: [] } },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const [u, a] = page.messages as Array<{ receivedAt?: number; consumedAt?: number; restoredFromDisk?: boolean }>
    expect(u.restoredFromDisk).toBe(true)
    expect(a.restoredFromDisk).toBe(true)
    expect(u.receivedAt).toBe(Date.parse('2026-06-24T08:34:19.057Z'))
    // A top-level prompt on disk was already consumed by the SDK — stamp
    // consumedAt so it isn't mislabelled 'queued'.
    expect(u.consumedAt).toBe(u.receivedAt)
    expect(a.receivedAt).toBe(Date.parse('2026-06-24T08:34:23.548Z'))
    expect(a.consumedAt).toBeUndefined()
  })

  it('omits receivedAt when the disk line has no timestamp', () => {
    const raw = jsonl([{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'x' } }])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect('receivedAt' in (page.messages[0] as object)).toBe(false)
  })

  it('passes top-level payloads through for permission_denied / informational / model_refusal_fallback lines', () => {
    const raw = jsonl([
      {
        type: 'system', subtype: 'permission_denied', uuid: 'pd1',
        tool_name: 'Bash', tool_use_id: 'tu1', decision_reason_type: 'rule',
        decision_reason: 'denied by settings', message: 'Bash is not allowed',
      },
      {
        type: 'system', subtype: 'informational', uuid: 'inf1',
        content: 'hook blocked the prompt', level: 'warning', prevent_continuation: true,
      },
      {
        type: 'system', subtype: 'model_refusal_fallback', uuid: 'mrf1',
        trigger: 'refusal', direction: 'retry',
        original_model: 'claude-opus-5', fallback_model: 'claude-sonnet-5',
        retracted_message_uuids: ['u1', 'u2'], content: 'refused; retrying',
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.messages).toHaveLength(3)
    expect(page.messages[0]).toMatchObject({
      type: 'system', subtype: 'permission_denied', tool_name: 'Bash',
      decision_reason_type: 'rule', decision_reason: 'denied by settings',
      message: 'Bash is not allowed',
    })
    expect(page.messages[1]).toMatchObject({
      type: 'system', subtype: 'informational',
      content: 'hook blocked the prompt', level: 'warning', prevent_continuation: true,
    })
    expect(page.messages[2]).toMatchObject({
      type: 'system', subtype: 'model_refusal_fallback',
      original_model: 'claude-opus-5', fallback_model: 'claude-sonnet-5',
      retracted_message_uuids: ['u1', 'u2'],
    })
  })

  it('passes top-level payloads through for plugin_install lines', () => {
    const raw = jsonl([
      {
        type: 'system', subtype: 'plugin_install', uuid: 'pi1',
        status: 'failed', name: 'acme-tool', error: 'registry unreachable',
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]).toMatchObject({
      type: 'system', subtype: 'plugin_install',
      status: 'failed', name: 'acme-tool', error: 'registry unreachable',
    })
  })

  it('passes top-level payloads through for compact_boundary lines (handoff flag + compact_metadata)', () => {
    const raw = jsonl([
      {
        type: 'system', subtype: 'compact_boundary', uuid: 'cb1',
        handoff: true,
        compact_metadata: { trigger: 'manual', pre_tokens: 12000 },
      },
      {
        type: 'system', subtype: 'compact_boundary', uuid: 'cb2',
        compact_metadata: { trigger: 'auto', pre_tokens: 9000, post_tokens: 3000, duration_ms: 420 },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.messages).toHaveLength(2)
    // /handoff's synthetic boundary must keep the flag + metadata so a
    // disk-replayed transcript still renders the Handoff card (not the
    // generic "compacted to fit the context window" copy).
    expect(page.messages[0]).toMatchObject({
      type: 'system', subtype: 'compact_boundary',
      handoff: true,
      compact_metadata: { trigger: 'manual', pre_tokens: 12000 },
    })
    // CLI-native compact boundaries keep their token counts too.
    expect(page.messages[1]).toMatchObject({
      type: 'system', subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 9000, post_tokens: 3000, duration_ms: 420 },
    })
  })

  it('drops malformed top-level payload values (wrong shape) instead of passing them through', () => {
    const raw = jsonl([
      {
        type: 'system', subtype: 'model_refusal_fallback', uuid: 'mrf1',
        original_model: { nested: true }, retracted_message_uuids: [1, 2], content: { x: 1 },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    // The frame itself survives (renderable) but the malformed fields don't.
    expect(page.messages).toHaveLength(1)
    const m = page.messages[0] as Record<string, unknown>
    expect('original_model' in m).toBe(false)
    expect('retracted_message_uuids' in m).toBe(false)
    expect('content' in m).toBe(false)
  })

  it('renders tool_use_summary lines and carries their summary; skips tool_progress', () => {
    const raw = jsonl([
      { type: 'tool_use_summary', uuid: 'tus1', summary: 'ran 3 searches', preceding_tool_use_ids: ['a', 'b'] },
      { type: 'tool_progress', uuid: 'tp1', tool_use_id: 'tu1', tool_name: 'Bash', elapsed_time_seconds: 3 },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]).toMatchObject({
      type: 'tool_use_summary', summary: 'ran 3 searches', preceding_tool_use_ids: ['a', 'b'],
    })
  })

  it('carries assistant supersedes through so disk replay evicts the refused leg', () => {
    const raw = jsonl([
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] }, supersedes: ['x1', 'x2'] },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    expect(page.messages[0]).toMatchObject({ type: 'assistant', supersedes: ['x1', 'x2'] })
  })
})

describe('normalize — persisted parent_tool_use_id', () => {
  it('prefers the persisted parent over the content-derived tool_use id', () => {
    const assistant = normalize({
      type: 'assistant', uuid: 'a1', parent_tool_use_id: 'tu1',
      message: { role: 'assistant', content: [] },
    }, SID, false) as { parent_tool_use_id: string }
    expect(assistant.parent_tool_use_id).toBe('tu1')
    // The content says tool-42; the persisted field wins.
    const toolResult = normalize({
      type: 'user', uuid: 'u1', parent_tool_use_id: 'tu1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-42', content: 'ok' }] },
    }, SID, false) as { parent_tool_use_id: string; consumedAt?: number }
    expect(toolResult.parent_tool_use_id).toBe('tu1')
    expect(toolResult.consumedAt).toBeUndefined()
  })

  it('keeps a persisted null parent on a main-thread tool_result line', () => {
    // Native log lines write an explicit null on every main-thread frame.
    // Falling through to the content-derived id here would label the parent's
    // own tool_result as a sidechain frame and file it under the Agent card.
    const toolResult = normalize({
      type: 'user', uuid: 'u1', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-42', content: 'ok' }] },
    }, SID, false) as { parent_tool_use_id: string | null }
    expect(toolResult.parent_tool_use_id).toBeNull()
  })

  it('keeps a persisted Agent parent on a sidechain tool_result line', () => {
    const toolResult = normalize({
      type: 'user', uuid: 'u1', parent_tool_use_id: 'agent-1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nested-read-0', content: 'ok' }] },
    }, SID, false) as { parent_tool_use_id: string }
    expect(toolResult.parent_tool_use_id).toBe('agent-1')
  })

  it('behaves exactly as before when the field is absent (claude disk lines)', () => {
    const assistant = normalize({
      type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] },
    }, SID, false) as { parent_tool_use_id: string | null }
    expect(assistant.parent_tool_use_id).toBeNull()
    const toolResult = normalize({
      type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-42', content: 'ok' }] },
    }, SID, false) as { parent_tool_use_id: string | null }
    expect(toolResult.parent_tool_use_id).toBe('tool-42')
    const prompt = normalize({
      type: 'user', uuid: 'u2', message: { role: 'user', content: 'plain prompt' },
    }, SID, false) as { parent_tool_use_id: string | null }
    expect(prompt.parent_tool_use_id).toBeNull()
  })
})

describe('paginateJsonl — oversized tool_result trimming (disk path)', () => {
  // Regression for the "Stream reconnecting…" loop: disk-restored history that
  // SHIPS over WS (resume seed, lazy-load page — both via paginateJsonl) must
  // apply the same oversized-tool_result cap as the live pump, otherwise a
  // multi-MB tool_result replays over WS and trips WsWriteQueue.MAX_QUEUE_CHARS.
  // The search/index path (historyEntriesFromJsonl) is deliberately NOT trimmed
  // — it only builds snippets and never ships full messages — so the two disk
  // readers diverge here. trimLargeToolResults runs inside normalize(), so the
  // page returned here must already be trimmed.

  it('head+tail truncates oversized string tool_result content', () => {
    const big = 'A'.repeat(60_000)
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'tr1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: big }],
        },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const block = (page.messages[0] as { message: { content: Array<{ content: string }> } })
      .message.content[0]
    // 30K head + omission marker + 15K tail — strictly smaller than the 60K input.
    expect(block.content.length).toBeLessThan(big.length)
    expect(block.content.startsWith('A'.repeat(30_000))).toBe(true)
    expect(block.content.endsWith('A'.repeat(15_000))).toBe(true)
    expect(block.content).toContain('chars omitted')
  })

  it('replaces an oversized base64 image block with the omission marker', () => {
    const huge = 'i'.repeat(2_000_001) // > MAX_TOOL_RESULT_IMAGE_CHARS
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'tr1',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: huge } }],
          }],
        },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const block = (page.messages[0] as { message: { content: Array<{ content: unknown }> } })
      .message.content[0] as { content: Array<{ type: string; text?: string }> }
    expect(block.content).toEqual([{ type: 'text', text: '[image omitted — too large to sync]' }])
  })

  it('keeps a small base64 image block untouched', () => {
    const small = 'i'.repeat(100)
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'tr1',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: small } }],
          }],
        },
      },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const block = (page.messages[0] as { message: { content: Array<{ content: Array<{ source: { data: string } }> }> } })
      .message.content[0]
    expect(block.content[0].source.data).toBe(small)
  })

  it('leaves non-user frames untouched (trim only applies to user tool_result frames)', () => {
    const big = 'A'.repeat(60_000)
    const raw = jsonl([
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: big }] } },
    ])
    const page = paginateJsonl(raw, SID, { limit: 100 })
    const block = (page.messages[0] as { message: { content: Array<{ text: string }> } })
      .message.content[0]
    expect(block.text).toBe(big)
  })
})

describe('paginateJsonl — pagination', () => {
  // 5 renderable messages: indices 0..4
  const raw = jsonl([
    { type: 'user', uuid: 'u0', message: { role: 'user', content: '0' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: '2' } },
    { type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [] } },
    { type: 'user', uuid: 'u4', message: { role: 'user', content: '4' } },
  ])

  it('returns the newest page by default and reports hasMore', () => {
    const page = paginateJsonl(raw, SID, { limit: 2 })
    expect(page.totalCount).toBe(5)
    expect(page.startIndex).toBe(3)
    expect(page.hasMore).toBe(true)
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['a3', 'u4'])
  })

  it('pages backwards via `before` (previous startIndex)', () => {
    const first = paginateJsonl(raw, SID, { limit: 2 }) // startIndex 3
    const second = paginateJsonl(raw, SID, { limit: 2, before: first.startIndex })
    expect(second.startIndex).toBe(1)
    expect(second.hasMore).toBe(true)
    expect((second.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['a1', 'u2'])
    const third = paginateJsonl(raw, SID, { limit: 2, before: second.startIndex })
    expect(third.startIndex).toBe(0)
    expect(third.hasMore).toBe(false)
    expect((third.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['u0'])
  })

  it('anchors on beforeUuid (page strictly before that message)', () => {
    const page = paginateJsonl(raw, SID, { limit: 10, beforeUuid: 'a3' })
    // a3 is index 3 → return [0,3): u0,a1,u2
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['u0', 'a1', 'u2'])
    expect(page.hasMore).toBe(false)
  })

  it('falls back to newest page when beforeUuid is not found', () => {
    const page = paginateJsonl(raw, SID, { limit: 2, beforeUuid: 'does-not-exist' })
    expect(page.startIndex).toBe(3)
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['a3', 'u4'])
  })

  it('drops rows before a raw afterUuid boundary', () => {
    const withClear = jsonl([
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'before' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
      { type: 'system', subtype: 'init', uuid: 'clear-init' },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'after' } },
      { type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [] } },
    ])
    const page = paginateJsonl(withClear, SID, { limit: 10, afterUuid: 'clear-init' })
    expect(page.totalCount).toBe(2)
    expect(page.hasMore).toBe(false)
    expect((page.messages as Array<{ uuid: string }>).map((m) => m.uuid)).toEqual(['u2', 'a3'])
  })

  it('clamps limit and handles empty transcript', () => {
    expect(paginateJsonl('', SID, { limit: 100 })).toEqual({
      messages: [],
      totalCount: 0,
      startIndex: 0,
      hasMore: false,
    })
  })
})

describe('historyEntriesFromJsonl', () => {
  it('returns chronological renderable entries with indexes after clear boundary', async () => {
    const { historyEntriesFromJsonl } = await import('./history-reader.js')
    const raw = jsonl([
      { type: 'user', uuid: 'before', message: { role: 'user', content: 'before' } },
      { type: 'system', subtype: 'init', uuid: 'clear-init' },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'find me' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
    ])

    const entries = historyEntriesFromJsonl(raw, SID, { afterUuid: 'clear-init' })
    expect(entries.map((entry) => entry.index)).toEqual([0, 1])
    expect(entries.map((entry) => (entry.message as { uuid: string }).uuid)).toEqual(['u1', 'a1'])
  })
})

describe('ordered reconcile history snapshot (spec §4/§5.3/§7.1)', () => {
  it('sourceOrdinal is the RAW line index, not the filtered index', () => {
    const raw = jsonl([
      { type: 'user', uuid: 'before', message: { role: 'user', content: 'before' } },
      { type: 'system', subtype: 'init', uuid: 'clear-init' },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'find me' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
    ])
    const entries = historyEntriesFromJsonl(raw, SID, { afterUuid: 'clear-init' })
    expect(entries.map((e) => e.index)).toEqual([0, 1])
    expect(entries.map((e) => e.sourceOrdinal)).toEqual([2, 3])
  })

  it('normalize carries top-level local_command_output.content', () => {
    const out = normalize({ type: 'system', subtype: 'local_command_output', uuid: 'c', content: 'Total cost: $1' } as never, SID, false) as { content?: unknown }
    expect(out.content).toBe('Total cost: $1')
  })

  it('normalize carries top-level system/error.error', () => {
    const out = normalize({ type: 'system', subtype: 'error', uuid: 'e', error: 'boom' } as never, SID, false) as { error?: unknown }
    expect(out.error).toBe('boom')
  })

  it('normalize carries a complete Agent Team origin and drops malformed ones', () => {
    const line = {
      type: 'user', uuid: 'u-team', parent_tool_use_id: null,
      message: { role: 'user', content: 'Team message from worker:\nhi' },
      origin: { kind: 'team-message', from: 'worker' },
    }
    expect(normalize(line as never, SID, false)).toMatchObject({
      type: 'user', uuid: 'u-team', origin: { kind: 'team-message', from: 'worker' },
    })
    const bad = { ...line, origin: { kind: 'team-message' } }
    expect((normalize(bad as never, SID, false) as { origin?: unknown }).origin).toBeUndefined()
  })

  it('normalize carries result-frame top-level outcome fields and usage', () => {
    const out = normalize({
      type: 'result', subtype: 'error_during_execution', uuid: 'r1', session_id: SID,
      parent_tool_use_id: null, runtime: 'native', result: 'Session ended before this turn completed.',
      is_error: true, terminal_reason: 'session_ended', num_turns: 2, duration_ms: 50,
      timestamp: '2026-11-09T00:00:00.000Z',
      usage: { input_tokens: 3, output_tokens: 4, ignored: 'x' },
    } as never, SID, false) as Record<string, unknown>
    expect(out).toMatchObject({
      type: 'result', subtype: 'error_during_execution', uuid: 'r1', parent_tool_use_id: null,
      runtime: 'native', result: 'Session ended before this turn completed.',
      is_error: true, terminal_reason: 'session_ended', num_turns: 2, duration_ms: 50,
      restoredFromDisk: true, receivedAt: Date.parse('2026-11-09T00:00:00.000Z'),
      usage: { input_tokens: 3, output_tokens: 4 },
    })
  })

  it('normalize carries top-level memory_recall mode/memories', () => {
    const memories = [{ path: 'm.md', scope: 'personal', content: 'body' }]
    const out = normalize({ type: 'system', subtype: 'memory_recall', uuid: 'm', mode: 'select', memories } as never, SID, false) as { mode?: unknown; memories?: unknown }
    expect(out.mode).toBe('select')
    expect(out.memories).toEqual(memories)
  })

  it('snapshot: present afterUuid with no suffix → ok empty', () => {
    const raw = jsonl([{ type: 'user', uuid: 'b', message: { role: 'user', content: 'x' } }])
    const res = historySnapshotFromJsonl(raw, SID, { afterUuid: 'b' })
    expect(res.status).toBe('ok')
    expect(res.entries).toEqual([])
  })

  it('snapshot: absent afterUuid → boundary-not-found', () => {
    const raw = jsonl([{ type: 'user', uuid: 'b', message: { role: 'user', content: 'x' } }])
    const res = historySnapshotFromJsonl(raw, SID, { afterUuid: 'missing' })
    expect(res.status).toBe('boundary-not-found')
    expect(res.entries).toEqual([])
  })

  it('snapshot: torn final half-line → ok + tornTail with verified prefix', () => {
    const good = JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } })
    const raw = good + '\n' + '{"type":"assistant","uuid":"a1","mess'
    const res = historySnapshotFromJsonl(raw, SID, {})
    expect(res.status).toBe('ok')
    expect(res.tornTail).toBe(true)
    expect(res.entries.map((e) => (e.message as { uuid: string }).uuid)).toEqual(['u1'])
  })

  it('snapshot: mid-file corrupt line throws', () => {
    const raw = '{"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}\n' + '{bad json\n' + JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } }) + '\n'
    expect(() => historySnapshotFromJsonl(raw, SID, {})).toThrow()
  })

  it('snapshot: file missing → missing', async () => {
    const res = await readHistorySnapshot('nonexistent-session-xyz-000', {})
    expect(res.status).toBe('missing')
    expect(res.entries).toEqual([])
  })
})

describe('turnAnchorsFromJsonl — backfill from disk', () => {
  it('keeps success-turn last frames (stop_reason !== tool_use, no error)', () => {
    const raw = jsonl([
      // turn 1: user → assistant(end_turn) — a legal anchor.
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'reply' }] } },
      // turn 2: user → assistant(tool_use) → assistant(tool_use) → assistant(end_turn)
      // Only the LAST (end_turn) is a turn anchor; the tool_use frames are mid-turn.
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'two' } },
      { type: 'assistant', uuid: 'a2-tool1', timestamp: '2026-01-01T00:01:00Z', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] } },
      { type: 'assistant', uuid: 'a2-tool2', timestamp: '2026-01-01T00:01:30Z', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Read' }] } },
      { type: 'assistant', uuid: 'a2', timestamp: '2026-01-01T00:02:00Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
    ])
    const anchors = turnAnchorsFromJsonl(raw)
    expect(anchors.map((a) => a.assistantUuid)).toEqual(['a1', 'a2'])
    expect(anchors[0].completedAt).toBe(Date.parse('2026-01-01T00:00:00Z'))
  })

  it('excludes failed turns (error / isApiErrorMessage)', () => {
    const raw = jsonl([
      // A success turn.
      { type: 'assistant', uuid: 'ok', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [] } },
      // A failed turn (API error) — NOT a legal anchor.
      { type: 'assistant', uuid: 'err1', timestamp: '2026-01-01T00:01:00Z', isApiErrorMessage: true, error: 'server_error', message: { role: 'assistant', stop_reason: 'stop_sequence', content: [] } },
      // Another failed turn with an explicit error field.
      { type: 'assistant', uuid: 'err2', timestamp: '2026-01-01T00:02:00Z', error: 'unknown', message: { role: 'assistant', stop_reason: 'end_turn', content: [] } },
    ])
    const anchors = turnAnchorsFromJsonl(raw)
    expect(anchors.map((a) => a.assistantUuid)).toEqual(['ok'])
  })

  it('excludes sidechain (subagent) assistant frames', () => {
    const raw = jsonl([
      { type: 'assistant', uuid: 'main', timestamp: '2026-01-01T00:00:00Z', isSidechain: false, message: { role: 'assistant', stop_reason: 'end_turn', content: [] } },
      // Subagent inner stream — must not be an anchor.
      { type: 'assistant', uuid: 'sub', timestamp: '2026-01-01T00:00:30Z', isSidechain: true, message: { role: 'assistant', stop_reason: 'end_turn', content: [] } },
    ])
    const anchors = turnAnchorsFromJsonl(raw)
    expect(anchors.map((a) => a.assistantUuid)).toEqual(['main'])
  })

  it('excludes (none) stop_reason frames that are tool-use-only (older SDK mid-turn calls)', () => {
    // Older SDK versions didn't write stop_reason on tool-call frames.
    // Such a frame has content = [tool_use] only (no text/thinking) and
    // must NOT be treated as a turn end — cutting there orphans the result.
    const raw = jsonl([
      // A real turn end (text + end_turn).
      { type: 'assistant', uuid: 'end', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
      // Mid-turn tool call, no stop_reason, tool_use-only content — excluded.
      { type: 'assistant', uuid: 'tool-only', timestamp: '2026-01-01T00:00:30Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
      // (none) with text content — kept (a real turn end missing the flag).
      { type: 'assistant', uuid: 'text-only', timestamp: '2026-01-01T00:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
      // (none) with mixed text + tool_use — kept (text present → not tool-only).
      { type: 'assistant', uuid: 'mixed', timestamp: '2026-01-01T00:02:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Read' }] } },
    ])
    const anchors = turnAnchorsFromJsonl(raw)
    expect(anchors.map((a) => a.assistantUuid)).toEqual(['end', 'text-only', 'mixed'])
  })

  it('includes stop_sequence and (none) stop_reasons as turn ends', () => {
    const raw = jsonl([
      { type: 'assistant', uuid: 'seq', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', stop_reason: 'stop_sequence', content: [] } },
      { type: 'assistant', uuid: 'none', timestamp: '2026-01-01T00:01:00Z', message: { role: 'assistant', content: [] } },
    ])
    const anchors = turnAnchorsFromJsonl(raw)
    expect(anchors.map((a) => a.assistantUuid)).toEqual(['seq', 'none'])
  })

  it('falls back to Date.now() for completedAt when timestamp is missing', () => {
    const before = Date.now()
    const raw = jsonl([
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', stop_reason: 'end_turn', content: [] } },
    ])
    const anchors = turnAnchorsFromJsonl(raw)
    const after = Date.now()
    expect(anchors).toHaveLength(1)
    expect(anchors[0].completedAt).toBeGreaterThanOrEqual(before)
    expect(anchors[0].completedAt).toBeLessThanOrEqual(after)
  })

  it('returns empty for an empty transcript', () => {
    expect(turnAnchorsFromJsonl('')).toEqual([])
  })
})

describe('readPage via jsonlPageCache — CLI config dir', () => {
  // The `claude` CLI stores transcripts under $CLAUDE_CONFIG_DIR/projects when
  // that variable is set, so the reader has to resolve the same root.
  // Hardcoding ~/.claude makes resume, replay and file-rewind come back
  // silently empty for anyone who relocated the CLI's config dir.
  it('reads the transcript from $CLAUDE_CONFIG_DIR/projects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-cfg-'))
    const sid = 'cfg-dir-session'
    const projDir = join(root, 'projects', 'D--codes-demo')
    await mkdir(projDir, { recursive: true })
    await writeFile(
      join(projDir, `${sid}.jsonl`),
      jsonl([
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'from the override' } },
        { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
      ]),
    )

    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      const page = await jsonlPageCache.readPage(sid, { limit: 100 })
      expect(page.totalCount).toBe(2)
      expect((page.messages[0] as { uuid: string }).uuid).toBe('u1')
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true })
    }
  })

  // The scan uses readdir + isDirectory() to skip stray files. A SYMLINK to a
  // directory reports isDirectory() false, so without an explicit symlink check
  // a projects subtree pointed at another volume (a normal way to move bulk
  // data) would silently stop being searched.
  it.skipIf(!canSymlink)('finds the transcript under a symlinked project dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-cfg-'))
    const sid = 'symlink-session'
    // The real project dir lives OUTSIDE projects/, which holds a symlink to
    // it — that is the entry readdir reports isDirectory() === false for, and
    // therefore the branch this test exists to pin. (Symlinking `projects`
    // itself would not: readdir follows that path before ever listing it.)
    const outside = join(root, 'elsewhere', 'D--codes-demo')
    const cfgRoot = join(root, 'cfg')
    await mkdir(outside, { recursive: true })
    await mkdir(join(cfgRoot, 'projects'), { recursive: true })
    await writeFile(
      join(outside, `${sid}.jsonl`),
      jsonl([
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'via a symlink' } },
        { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
      ]),
    )
    await symlink(outside, join(cfgRoot, 'projects', 'D--codes-demo'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(existsSync(join(cfgRoot, 'projects', 'D--codes-demo', `${sid}.jsonl`))).toBe(true)

    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = cfgRoot
    try {
      const page = await jsonlPageCache.readPage(sid, { limit: 100 })
      expect(page.totalCount).toBe(2)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true })
    }
  })

  // The lookup no longer globs the config dir, so a directory named with glob
  // metacharacters (e.g. "cfg[1]") cannot change a pattern's meaning — that
  // used to make replay/resume come back empty with nothing logged.
  it('finds the transcript when the config dir contains glob metacharacters', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-cfg-'))
    const bracketed = join(root, 'cfg[1]')
    const sid = 'glob-meta-session'
    await mkdir(join(bracketed, 'projects', 'D--codes-demo'), { recursive: true })
    await writeFile(
      join(bracketed, 'projects', 'D--codes-demo', `${sid}.jsonl`),
      jsonl([
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'bracketed dir' } },
        { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
      ]),
    )

    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = bracketed
    try {
      const page = await jsonlPageCache.readPage(sid, { limit: 100 })
      expect(page.totalCount).toBe(2)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('sliceWindow', () => {
  const uuidAt = (i: number) => (i === 0 ? 'u0' : i === 5 ? 'u5' : `x${i}`)

  it('newest page: end defaults to total, start clamps at 0', () => {
    expect(sliceWindow(3, { limit: 100, uuidAt })).toEqual({ start: 0, end: 3 })
    expect(sliceWindow(10, { limit: 4, uuidAt })).toEqual({ start: 6, end: 10 })
  })

  it('before index pages strictly before it and clamps to [0, total]', () => {
    expect(sliceWindow(10, { before: 6, limit: 4, uuidAt })).toEqual({ start: 2, end: 6 })
    expect(sliceWindow(10, { before: 0, limit: 4, uuidAt })).toEqual({ start: 0, end: 0 })
    expect(sliceWindow(10, { before: 99, limit: 4, uuidAt })).toEqual({ start: 6, end: 10 })
  })

  it('beforeUuid pages strictly before the matching index; not-found falls to the newest page', () => {
    expect(sliceWindow(10, { beforeUuid: 'u5', limit: 4, uuidAt })).toEqual({ start: 1, end: 5 })
    expect(sliceWindow(10, { beforeUuid: 'missing', limit: 4, uuidAt })).toEqual({ start: 6, end: 10 })
  })
})

describe('paginateRenderable', () => {
  const lines = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'one' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
  ] as never[]

  it('matches paginateJsonl output for the same lines', () => {
    const raw = lines.map((l) => JSON.stringify(l)).join('\n')
    expect(paginateRenderable(lines, SID, { limit: 100 })).toEqual(paginateJsonl(raw, SID, { limit: 100 }))
  })

  it('normalizes with trim (consumedAt stamped on top-level user prompts with a timestamp)', () => {
    const withTs = [
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi' } },
    ] as never[]
    const page = paginateRenderable(withTs, SID, { limit: 10 })
    expect((page.messages[0] as { consumedAt?: number }).consumedAt).toBe(Date.parse('2026-01-01T00:00:00.000Z'))
  })
})

describe('parseLastUserPrompt — tail text → last prompt preview', () => {
  it('prefers the last last-prompt entry over older user messages', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first question' } },
      { type: 'last-prompt', lastPrompt: 'newest question' },
    ])
    expect(parseLastUserPrompt(tail)).toBe('newest question')
  })

  it('recency is decided by file position: a newer user message outranks an older last-prompt', () => {
    // Mid-turn tail: the CLI wrote last-prompt for Q1, then the user already
    // typed Q3 — the preview must show Q3, not the previous turn's Q1.
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Q1' } },
      { type: 'last-prompt', lastPrompt: 'Q1' },
      { type: 'user', uuid: 'u3', message: { role: 'user', content: 'Q3' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
    ])
    expect(parseLastUserPrompt(tail)).toBe('Q3')
  })

  it('fallback accepts a multimodal prompt (text blocks joined, image-only blocks ignored)', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'old string prompt' } },
      {
        type: 'user',
        uuid: 'mm',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'look at this' },
            { type: 'image', source: { type: 'base64', data: '…' } },
          ],
        },
      },
    ])
    expect(parseLastUserPrompt(tail)).toBe('look at this')
  })

  it('falls back to the last string-content top-level user message when no last-prompt exists', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first question' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'latest question' } },
    ])
    expect(parseLastUserPrompt(tail)).toBe('latest question')
  })

  it('fallback skips tool_result frames, meta/sidechain lines, and interrupt placeholders', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'real prompt' } },
      {
        type: 'user',
        uuid: 'tr',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }] },
      },
      { type: 'user', uuid: 'm1', isMeta: true, message: { role: 'user', content: 'meta prompt' } },
      { type: 'user', uuid: 's1', isSidechain: true, message: { role: 'user', content: 'subagent prompt' } },
      { type: 'user', uuid: 'i1', message: { role: 'user', content: '[Request interrupted by user]' } },
    ])
    expect(parseLastUserPrompt(tail)).toBe('real prompt')
  })

  it('fallback skips the array-shaped interrupt placeholder and compact-summary/command frames', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'real prompt' } },
      {
        type: 'user',
        uuid: 'ia',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      },
      {
        type: 'user',
        uuid: 'cs',
        isCompactSummary: true,
        message: { role: 'user', content: 'compaction summary text' },
      },
      {
        type: 'user',
        uuid: 'cmd',
        message: { role: 'user', content: '<command-name>/clear</command-name>' },
      },
      {
        type: 'user',
        uuid: 'bash',
        message: { role: 'user', content: '<bash-input>ls</bash-input>' },
      },
    ])
    expect(parseLastUserPrompt(tail)).toBe('real prompt')
  })

  it('a genuine prompt that starts with "<" still qualifies (skip rule is synthetic-prefix narrow)', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'cmd', message: { role: 'user', content: '<command-name>/x</command-name>' } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: '<label> should be red, see HTML below' } },
    ])
    expect(parseLastUserPrompt(tail)).toBe('<label> should be red, see HTML below')
  })

  it('collapses whitespace (multiline prompt) and truncates past 120 chars', () => {
    const long = 'a'.repeat(150)
    const tail = jsonl([{ type: 'last-prompt', lastPrompt: `line one\n\nline two\t${long}` }])
    const out = parseLastUserPrompt(tail)!
    expect(out.startsWith('line one line two aaaaaaaaaa')).toBe(true)
    expect(out).toHaveLength(121)
    expect(out.endsWith('…')).toBe(true)
  })

  it('tolerates a torn partial first line (tail window starts mid-line)', () => {
    // A tail read can land in the middle of a huge line; everything before
    // the first \n must be discarded, not parsed.
    const tail = `,"torn": true}` + '\n' + jsonl([{ type: 'last-prompt', lastPrompt: 'after torn line' }])
    expect(parseLastUserPrompt(tail)).toBe('after torn line')
  })

  it('falls back to a legacy handle attachment name only when no prompt text remains', () => {
    const handle = fileHandleText({ id: 'u1', name: 'report.pdf', size: 42 }, '/private/report.pdf')
    expect(parseLastUserPrompt(jsonl([{ type: 'last-prompt', lastPrompt: handle }]))).toBe('report.pdf')
    expect(parseLastUserPrompt(jsonl([{ type: 'last-prompt', lastPrompt: `before ${handle}` }]))).toBe('before')
  })

  it('uses the full filename when a legacy handle contains the terminator text', () => {
    const handle = fileHandleText({ id: 'u1', name: 'quarterly read it.] report.pdf', size: 42 }, '/private/report.pdf')
    expect(parseLastUserPrompt(jsonl([{ type: 'last-prompt', lastPrompt: handle }]))).toBe('quarterly read it.] report.pdf')
  })

  describe('image-handle previews (ref-image sends)', () => {
    const DIGEST = 'a'.repeat(64)
    const REF: ImageAttachmentRef = { id: imageRefId(DIGEST), mediaType: 'image/png', bytes: 68, width: 1, height: 1 }
    const HANDLE = imageHandleText(REF, `/store/images/${DIGEST.slice(0, 2)}/${DIGEST}`)
    const handleBlock = { type: 'text', text: HANDLE }
    const b64 = { type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }

    it('strips an image handle from the last-prompt preview', () => {
      // Image-only: no preview noise (images have no name, so no attachment
      // fallback either — the row simply has no prompt preview).
      expect(parseLastUserPrompt(jsonl([{ type: 'last-prompt', lastPrompt: HANDLE }]))).toBeUndefined()
      expect(parseLastUserPrompt(jsonl([{ type: 'last-prompt', lastPrompt: `before ${HANDLE}` }]))).toBe('before')
    })

    it('strips image handles from a raw [handle text, base64 image] user row', () => {
      const row = (content: unknown[]) => ({ type: 'user', uuid: 'u-img', message: { role: 'user', content } })
      // Image-only prompt condenses to empty — the handle text must not
      // surface as the preview.
      expect(parseLastUserPrompt(jsonl([row([handleBlock, b64])]))).toBeUndefined()
      // Text + image: the user's own text only.
      expect(parseLastUserPrompt(jsonl([row([{ type: 'text', text: 'look' }, handleBlock, b64])]))).toBe('look')
    })

    it('strips an image handle from a string-content user row (file-handle parity)', () => {
      expect(parseLastUserPrompt(jsonl([
        { type: 'user', uuid: 'u1', message: { role: 'user', content: HANDLE } },
      ]))).toBeUndefined()
      expect(parseLastUserPrompt(jsonl([
        { type: 'user', uuid: 'u2', message: { role: 'user', content: `before ${HANDLE}` } },
      ]))).toBe('before')
    })
  })

  it('falls back to a structured FileBlock name for an attachment-only prompt', () => {
    expect(parseLastUserPrompt(jsonl([{
      type: 'user',
      message: { role: 'user', content: [{ type: 'file', attachment: { id: 'u1', name: 'report.pdf', size: 42 } }] },
    }]))).toBe('report.pdf')
    expect(parseLastUserPrompt(jsonl([{
      type: 'user',
      message: { role: 'user', content: [
        { type: 'text', text: 'before' },
        { type: 'file', attachment: { id: 'u1', name: 'report.pdf', size: 42 } },
      ] },
    }]))).toBe('before')
  })

  it('returns undefined for corrupt rows, blank last-prompt values, and empty input', () => {
    expect(parseLastUserPrompt('not json\n{also bad}')).toBeUndefined()
    expect(parseLastUserPrompt(jsonl([{ type: 'last-prompt', lastPrompt: '   ' }]))).toBeUndefined()
    expect(parseLastUserPrompt('')).toBeUndefined()
    expect(parseLastUserPrompt('no newline at all')).toBeUndefined()
  })

  it('a blank last-prompt entry is the newest verdict — an older user message must not resurface', () => {
    const tail = jsonl([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'old prompt' } },
      { type: 'last-prompt', lastPrompt: '' },
    ])
    expect(parseLastUserPrompt(tail)).toBeUndefined()
  })
})

describe('readLastUserPrompt — transcript file tail read', () => {
  it('reads the last prompt from $CLAUDE_CONFIG_DIR/projects transcript', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-lastprompt-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      const projectDir = join(root, 'projects', 'D--codes-demo')
      await mkdir(projectDir, { recursive: true })
      await writeFile(
        join(projectDir, 'sess-tail.jsonl'),
        jsonl([
          { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
          { type: 'last-prompt', lastPrompt: 'the latest prompt' },
        ]),
      )
      expect(await readLastUserPrompt('sess-tail')).toBe('the latest prompt')
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('returns undefined when no transcript file exists for the id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-lastprompt-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      expect(await readLastUserPrompt('no-such-session')).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
})

describe('deleteTranscriptFiles', () => {
  it('removes the main transcript and session directory without touching other sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-delete-transcripts-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      const projectDir = join(root, 'projects', 'D--codes-demo')
      const subagentsDir = join(projectDir, 'sess-delete', 'subagents')
      await mkdir(subagentsDir, { recursive: true })
      await mkdir(join(projectDir, 'sess-other'), { recursive: true })
      const mainPath = join(projectDir, 'sess-delete.jsonl')
      const subagentPath = join(subagentsDir, 'agent-one.jsonl')
      const otherMainPath = join(projectDir, 'sess-other.jsonl')
      await writeFile(mainPath, '{}\n')
      await writeFile(subagentPath, '{}\n')
      await writeFile(otherMainPath, '{}\n')

      expect(await deleteTranscriptFiles('sess-delete')).toBe(true)
      expect(existsSync(mainPath)).toBe(false)
      expect(existsSync(join(projectDir, 'sess-delete'))).toBe(false)
      expect(existsSync(otherMainPath)).toBe(true)
      expect(existsSync(join(projectDir, 'sess-other'))).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('returns false when the session has no main transcript', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-delete-transcripts-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      expect(await deleteTranscriptFiles('no-such-session')).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('removes duplicate transcript artifacts from every project directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-delete-transcripts-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      const firstProject = join(root, 'projects', 'D--first')
      const secondProject = join(root, 'projects', 'D--second')
      for (const project of [firstProject, secondProject]) {
        await mkdir(join(project, 'sess-delete', 'subagents'), { recursive: true })
        await writeFile(join(project, 'sess-delete.jsonl'), '{}\n')
        await writeFile(join(project, 'sess-delete', 'subagents', 'agent-one.jsonl'), '{}\n')
      }

      expect(await deleteTranscriptFiles('sess-delete')).toBe(true)
      expect(existsSync(join(firstProject, 'sess-delete.jsonl'))).toBe(false)
      expect(existsSync(join(firstProject, 'sess-delete'))).toBe(false)
      expect(existsSync(join(secondProject, 'sess-delete.jsonl'))).toBe(false)
      expect(existsSync(join(secondProject, 'sess-delete'))).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('propagates transcript lookup failures instead of reporting a successful delete', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-delete-transcripts-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      // A file where projects/ must be a directory makes readdir fail on every
      // platform; strict permanent deletion must not turn that into "missing".
      await writeFile(join(root, 'projects'), 'not a directory')
      await expect(deleteTranscriptFiles('sess-delete')).rejects.toThrow()
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('removes a companion session directory even when the main JSONL is already missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-delete-transcripts-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      const sessionDir = join(root, 'projects', 'D--codes-demo', 'sess-delete')
      await mkdir(join(sessionDir, 'subagents'), { recursive: true })
      await writeFile(join(sessionDir, 'subagents', 'agent-one.jsonl'), '{}\n')

      expect(await deleteTranscriptFiles('sess-delete')).toBe(true)
      expect(existsSync(sessionDir)).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('rejects traversal-like session ids before touching the projects tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-delete-transcripts-'))
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      const projectDir = join(root, 'projects', 'D--codes-demo')
      await mkdir(projectDir, { recursive: true })
      const otherPath = join(projectDir, 'sess-other.jsonl')
      await writeFile(otherPath, '{}\n')

      await expect(deleteTranscriptFiles('..')).rejects.toThrow(/invalid session id/i)
      expect(existsSync(otherPath)).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
})

describe('normalize — image handle ref recovery (Task 6)', () => {
  const DIGEST = 'a'.repeat(64)
  const REF: ImageAttachmentRef = {
    id: imageRefId(DIGEST), mediaType: 'image/png', bytes: 68, width: 1, height: 1,
  }
  const PATH = `/store/images/${DIGEST.slice(0, 2)}/${DIGEST}`
  const HANDLE = imageHandleText(REF, PATH)
  const handleBlock = { type: 'text', text: HANDLE }
  const b64 = { type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }
  const refBlock = { type: 'image', attachment: REF }

  const userRow = (content: unknown, uuid = 'u-img') => ({
    type: 'user', uuid, message: { role: 'user', content },
  })
  const contentOf = (o: unknown): unknown =>
    (o as { message: { content: unknown } }).message.content

  it('replaces the base64 image adjacent to a parseable handle with the recovered ref', () => {
    const out = normalize(userRow([{ type: 'text', text: 'look' }, handleBlock, b64]) as never, SID, true)
    expect(contentOf(out)).toEqual([{ type: 'text', text: 'look' }, refBlock])
    // No base64 survives the recovery.
    expect(JSON.stringify(out)).not.toContain('AAAA')
  })

  it('recovers a handle-only prompt (no surrounding text)', () => {
    const out = normalize(userRow([handleBlock, b64]) as never, SID, true)
    expect(contentOf(out)).toEqual([refBlock])
  })

  it('leaves a legacy base64 row with no handle unchanged', () => {
    const content = [{ type: 'text', text: 'old' }, b64]
    const out = normalize(userRow(content) as never, SID, true)
    expect(contentOf(out)).toEqual(content)
  })

  it('falls back to base64 when the handle digests disagree (altered handle)', () => {
    const altered = HANDLE.replace(`attachment:${REF.id}`, `attachment:sha256:${'b'.repeat(64)}`)
    const content = [{ type: 'text', text: altered }, b64]
    const out = normalize(userRow(content) as never, SID, true)
    // No ref recovered; the raw (altered) handle text + base64 image stay.
    expect(contentOf(out)).toEqual(content)
  })

  it('falls back to base64 when the handle is truncated (unparseable)', () => {
    const truncated = HANDLE.slice(0, HANDLE.indexOf('. Read that path'))
    const content = [{ type: 'text', text: truncated }, b64]
    const out = normalize(userRow(content) as never, SID, true)
    expect(contentOf(out)).toEqual(content)
  })

  it('does not recover when the image precedes the handle (reordered)', () => {
    const content = [b64, handleBlock]
    const out = normalize(userRow(content) as never, SID, true)
    expect(contentOf(out)).toEqual(content)
  })

  it('does not recover when a non-image block sits between handle and image (non-adjacent)', () => {
    const content = [handleBlock, { type: 'text', text: 'gap' }, b64]
    const out = normalize(userRow(content) as never, SID, true)
    expect(contentOf(out)).toEqual(content)
  })

  it('keeps a handle with no following image as raw text (no dangling ref)', () => {
    const content = [{ type: 'text', text: 'caption' }, handleBlock]
    const out = normalize(userRow(content) as never, SID, true)
    expect(contentOf(out)).toEqual(content)
  })

  it('recovers multiple handle+image pairs in one prompt', () => {
    const out = normalize(userRow([handleBlock, b64, handleBlock, b64]) as never, SID, true)
    expect(contentOf(out)).toEqual([refBlock, refBlock])
  })

  it('recovers a ref pair while leaving an unrelated legacy base64 image intact', () => {
    const out = normalize(userRow([handleBlock, b64, b64]) as never, SID, true)
    expect(contentOf(out)).toEqual([refBlock, b64])
  })

  it('leaves string content untouched', () => {
    const out = normalize(userRow('plain text') as never, SID, true)
    expect(contentOf(out)).toBe('plain text')
  })

  it('does not touch assistant frames (recovery is user-prompt only)', () => {
    const row = { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [handleBlock, b64] } }
    const out = normalize(row as never, SID, true)
    expect(contentOf(out)).toEqual([handleBlock, b64])
  })

  it('recovers refs through the trimmed page path (paginateJsonl)', () => {
    const page = paginateJsonl(jsonl([userRow([handleBlock, b64])]), SID, { limit: 10 })
    expect(contentOf(page.messages[0])).toEqual([refBlock])
  })

  it('recovers refs through the untrimmed search path (historyEntriesFromJsonl)', () => {
    const entries = historyEntriesFromJsonl(jsonl([userRow([handleBlock, b64])]), SID)
    expect(contentOf(entries[0].message)).toEqual([refBlock])
  })

  it('recovers refs through the strict reconcile snapshot (historySnapshotFromJsonl)', () => {
    const snap = historySnapshotFromJsonl(jsonl([userRow([handleBlock, b64])]), SID)
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') expect(contentOf(snap.entries[0].message)).toEqual([refBlock])
  })
})
