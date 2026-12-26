import { describe, it, expect } from 'vitest'
import { extractPlainText, extractMessagePlainText, extractMessageSearchSegments, extractToolUseDiffText } from '../extract'
import { fileHandleText } from '../../../shared/upload-handle'
import { imageHandleText } from '../../../shared/image-handle'
import { formatTeamApprovalNoticeText, formatTeamDeliveryBatch, formatTeamNoticeText } from '../../../shared/team'
import type { SdkMessage } from '../../types'

const FILE_HANDLE = fileHandleText({ id: 'u1', name: 'report.pdf', size: 42 }, '/private/report.pdf')
const IMAGE_HANDLE = imageHandleText(
  { id: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 68, width: 1, height: 1 },
  `/store/images/aa/${'a'.repeat(64)}`,
)

describe('extractPlainText', () => {
  it('strips inline emphasis', () => {
    expect(extractPlainText('**hello** world')).toBe('hello world')
    expect(extractPlainText('*hello* _world_')).toBe('hello world')
  })

  it('strips inline code backticks', () => {
    expect(extractPlainText('use `foo()` to call')).toBe('use foo() to call')
  })

  it('strips link syntax, keeping the text', () => {
    expect(extractPlainText('see [docs](https://example.com)')).toBe('see docs')
  })

  it('strips heading markers and inserts a newline before the heading', () => {
    expect(extractPlainText('# Title\n\nbody')).toBe('Title\nbody')
    expect(extractPlainText('intro\n\n## sub\n\nmore')).toBe('intro\nsub\nmore')
  })

  it('flattens lists', () => {
    expect(extractPlainText('- one\n- two\n- three')).toBe('one\ntwo\nthree')
  })

  it('keeps fenced code block contents', () => {
    const md = '```js\nconst x = 1\nconsole.log(x)\n```'
    const out = extractPlainText(md)
    expect(out).toContain('const x = 1')
    expect(out).toContain('console.log(x)')
    // The fence markers themselves are gone.
    expect(out).not.toContain('```')
  })

  it('flattens paragraphs with a single newline separator', () => {
    expect(extractPlainText('first\n\nsecond')).toBe('first\nsecond')
  })

  it('does not insert a separator for purely inline formatting', () => {
    // The whole point of the cross-node fix: "**hello** world" must
    // flatten to a single string so a phrase query matches.
    expect(extractPlainText('**hello** world')).toBe('hello world')
    expect(extractPlainText('*a* *b* *c*')).toBe('a b c')
  })

  it('returns empty string for empty input', () => {
    expect(extractPlainText('')).toBe('')
  })

  it('keeps raw HTML as searchable literal text (aligns with the renderer)', () => {
    // The renderer (markdown-cache.ts) shows raw HTML as literal text — the
    // index must see the same characters, or a query matching visible text
    // finds nothing and the N/M counter desyncs from the <mark>s.
    const md = '<div class="tasks-overlay">Tasks</div>\n\nplain after'
    const out = extractPlainText(md)
    expect(out).toContain('<div class="tasks-overlay">')
    expect(out).toContain('plain after')
  })
})

describe('extractMessagePlainText', () => {
  it('returns null when no text content is present', () => {
    expect(extractMessagePlainText({ type: 'user' } as SdkMessage)).toBeNull()
    expect(extractMessagePlainText({ type: 'user', message: { content: [] } } as unknown as SdkMessage)).toBeNull()
  })

  it('handles string content', () => {
    const msg = { type: 'user', message: { content: 'Hello **world**' } } as SdkMessage
    expect(extractMessagePlainText(msg)).toBe('Hello world')
  })

  it('joins multiple text blocks with a double newline', () => {
    const msg = {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'first **block**' },
          { type: 'tool_use', name: 'X', input: {} },
          { type: 'text', text: '_second_ block' },
        ],
      },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBe('first block\n\nsecond block')
  })

  it('extracts tool_result content for searchability', () => {
    const msg = {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: 'bash output here' },
          { type: 'image', source: {} },
        ],
      },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBe('bash output here')
  })

  it('extracts tool_result with nested text blocks', () => {
    const msg = {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'x',
            content: [
              { type: 'text', text: 'line one' },
              { type: 'text', text: 'line two' },
            ],
          },
        ],
      },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBe('line one\n\nline two')
  })

  it('skips non-text, non-tool_result blocks', () => {
    const msg = {
      type: 'user',
      message: {
        content: [
          { type: 'image', source: {} },
        ],
      },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBeNull()
  })

  it('keeps attachment names out of canonical plainText', () => {
    const msg = {
      type: 'user',
      parent_tool_use_id: null,
      message: { content: [{ type: 'file', attachment: { id: 'u1', name: 'report.pdf', size: 3 } }] },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBeNull()
  })

  it('falls back to msg.error for system error frames', () => {
    const msg = { type: 'system', subtype: 'error', error: 'boom' } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBe('boom')
  })

  it('strips file and image handles from string content', () => {
    const msg = { type: 'user', message: { content: `look ${FILE_HANDLE} ${IMAGE_HANDLE}` } } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBe('look')
  })

  it('strips image-handle plumbing from a [handle text, base64 image] row', () => {
    const b64 = { type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }
    const handleBlock = { type: 'text', text: IMAGE_HANDLE }
    const msg = (content: unknown[]) => ({ type: 'user', message: { content } }) as unknown as SdkMessage
    // Image-only: the handle is projection noise, nothing searchable remains.
    expect(extractMessagePlainText(msg([handleBlock, b64]))).toBeNull()
    expect(extractMessagePlainText(msg([{ type: 'text', text: 'look' }, handleBlock, b64]))).toBe('look')
  })
})

// ── tool_use diff extraction ───────────────────────────────────────

describe('extractToolUseDiffText', () => {
  it('Edit: del+add lines only (eq excluded), in unified order', () => {
    // old="a\nb\nc", new="a\nB\nc" → eq a, del b, add B, eq c → "b\nB"
    expect(extractToolUseDiffText(
      { old_string: 'a\nb\nc', new_string: 'a\nB\nc' },
      'Edit',
    )).toBe('b\nB')
  })

  it('MultiEdit: concatenates each edit del+add with blank-line separator', () => {
    expect(extractToolUseDiffText(
      { edits: [
        { old_string: 'x', new_string: 'y' },
        { old_string: 'p\nq', new_string: 'p\nQ' },
      ] },
      'MultiEdit',
    )).toBe('x\ny\n\nq\nQ')
  })

  it('Write: nothing indexed in either render branch', () => {
    expect(extractToolUseDiffText({ file_path: 'a.ts', content: 'line1\nline2' }, 'Write')).toBe('')
    // The path-less fallback shows formatJson — escaped JSON text, not the
    // raw content — so it is NOT searchable text either (visible-but-
    // uncounted, the same contract the non-object fallback has always had;
    // counted-but-unreachable is the direction that must never happen).
    expect(extractToolUseDiffText({ content: 'line1\nline2' }, 'Write')).toBe('')
  })

  it('NotebookEdit: new_source (replace/insert)', () => {
    expect(extractToolUseDiffText({ new_source: 'cell code', edit_mode: 'replace' }, 'NotebookEdit')).toBe('cell code')
  })

  it('NotebookEdit delete mode: nothing indexed', () => {
    expect(extractToolUseDiffText({ new_source: 'cell code', edit_mode: 'delete' }, 'NotebookEdit')).toBe('')
  })

  it('non-diff tools (Bash/Read/Grep) contribute nothing', () => {
    expect(extractToolUseDiffText({ command: 'ls', file_path: 'a' }, 'Bash')).toBe('')
    expect(extractToolUseDiffText({ file_path: 'a' }, 'Read')).toBe('')
    expect(extractToolUseDiffText({ pattern: 'x' }, 'Grep')).toBe('')
  })

  it('defensive: missing/malformed fields → empty', () => {
    expect(extractToolUseDiffText({}, 'Edit')).toBe('')
    expect(extractToolUseDiffText({ old_string: 5 }, 'Edit')).toBe('')
    expect(extractToolUseDiffText(null, 'Edit')).toBe('')
  })
})

describe('extractMessagePlainText tool_use integration', () => {
  it('Edit tool_use contributes its del+add text between text blocks', () => {
    const msg = {
      type: 'assistant',
      message: { content: [
        { type: 'text', text: 'editing now' },
        { type: 'tool_use', name: 'Edit', input: { old_string: 'foo\nbar', new_string: 'foo\nBAR' } },
        { type: 'text', text: 'done' },
      ] },
    } as unknown as SdkMessage
    // text "editing now" + Edit del+add "bar\nBAR" + text "done", \n\n joined.
    expect(extractMessagePlainText(msg)).toBe('editing now\n\nbar\nBAR\n\ndone')
  })

  it('Write tool_use contributes nothing (indexer/renderer alignment)', () => {
    // The compact file card never renders content — indexing it would
    // produce counted-but-unreachable search matches.
    const msg = {
      type: 'assistant',
      message: { content: [
        { type: 'tool_use', name: 'Write', input: { file_path: 'a.ts', content: 'export const x = 1' } },
      ] },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(msg)).toBe(null)
  })
})

describe('coalesced Team delivery search text', () => {
  const raw = formatTeamDeliveryBatch([
    { kind: 'message', from: 'lead', text: 'first **bold**' },
    { kind: 'notice', from: 'worker', text: formatTeamNoticeText('worker', 'done') },
  ], 'ab12cd34')
  const msg = {
    type: 'user',
    origin: { kind: 'team-message', from: 'lead' },
    message: { content: raw },
  } as unknown as SdkMessage

  it('indexes each visible block without the envelope framing', () => {
    expect(extractMessagePlainText(msg)).toBe(
      'Team message from lead:\nfirst bold\n\nTeam notice: done',
    )
  })

  it('emits one search segment per block', () => {
    expect(extractMessageSearchSegments(msg)).toEqual([
      { type: 'text', text: 'Team message from lead:\nfirst bold' },
      { type: 'text', text: 'Team notice: done' },
    ])
  })

  it('leaves single-item team deliveries on the legacy one-segment path', () => {
    const single = {
      type: 'user',
      origin: { kind: 'team-message', from: 'lead' },
      message: { content: 'Team message from lead:\nhello' },
    } as unknown as SdkMessage
    expect(extractMessagePlainText(single)).toBe('Team message from lead:\nhello')
    expect(extractMessageSearchSegments(single)).toEqual([
      { type: 'text', text: 'Team message from lead:\nhello' },
    ])
  })

  it('drops the completion boilerplate from a single notice segment (matches the rendered summary)', () => {
    const single = {
      type: 'user',
      origin: { kind: 'team-notice', from: 'worker' },
      message: { content: formatTeamNoticeText('worker', 'all done') },
    } as unknown as SdkMessage
    expect(extractMessageSearchSegments(single)).toEqual([
      { type: 'text', text: 'Team notice: all done' },
    ])
    // Canonical plain text matches the visible card too (batch/single agree).
    expect(extractMessagePlainText(single)).toBe('Team notice: all done')
  })

  it('keeps the boilerplate for a bare completion notice and other notice kinds', () => {
    const bare = {
      type: 'user',
      origin: { kind: 'team-notice', from: 'worker' },
      message: { content: formatTeamNoticeText('worker') },
    } as unknown as SdkMessage
    expect(extractMessageSearchSegments(bare)).toEqual([
      { type: 'text', text: 'Team notice: teammate "worker" finished a turn.' },
    ])

    const approval = {
      type: 'user',
      origin: { kind: 'team-notice', from: 'worker' },
      message: { content: formatTeamApprovalNoticeText('worker', 'a Bash command') },
    } as unknown as SdkMessage
    expect(extractMessageSearchSegments(approval)).toEqual([
      {
        type: 'text',
        text: 'Team notice: teammate "worker" is waiting for the user to approve: a Bash command. The teammate stays blocked until the user responds from the Team page; you cannot approve it.',
      },
    ])
  })
})
