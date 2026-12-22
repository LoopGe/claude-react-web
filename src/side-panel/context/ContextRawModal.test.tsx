import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ContextRawInfo } from '../../../shared/context-usage'

const mock = vi.hoisted(() => ({
  raw: null as ContextRawInfo | null,
}))

vi.mock('../../hooks/useContextRaw', () => ({
  useContextRawIndex: () => ({ raw: mock.raw, loading: false, error: false, retry: vi.fn() }),
  useContextRawPart: (_sessionId: string, ref: { kind?: string } | null) => {
    if (ref?.kind === 'tool') {
      return {
        part: {
          ok: true,
          meta: 'Read',
          text: 'input/output',
          sections: [
            { kind: 'input', label: 'Input', text: '{"file_path":"a.ts"}', tokens: 5 },
            { kind: 'output', label: 'Output', text: 'file body', tokens: 3 },
          ],
          chars: 20,
        },
        loading: false,
        error: false,
        retry: vi.fn(),
      }
    }
    return { part: { ok: true, text: 'PART TEXT', chars: 9 }, loading: false, error: false, retry: vi.fn() }
  },
}))

import { ContextRawModal } from './ContextRawModal'

const raw: ContextRawInfo = {
  sessionId: 's1',
  throughSeq: 4,
  source: 'live',
  model: 'm',
  measuredPrompt: 100,
  parts: [
    {
      index: 0,
      slot: 'system',
      wire: 'system[0]',
      role: 'system',
      category: 'baseline',
      title: 'Base harness prompt',
      chars: 10,
      tokens: 3,
      offsetTokens: 0,
      text: 'SYSTEM TEXT',
      ref: { kind: 'system', source: 'core/system', index: 0 },
    },
    {
      index: 1,
      slot: 'messages',
      wire: 'messages[0]',
      role: 'assistant',
      category: 'files',
      title: 'src/a.ts',
      chars: 20,
      tokens: 10,
      offsetTokens: 3,
      meta: 'Read',
      ref: { kind: 'tool', messageId: 'a1', blockIndex: 0, toolCallId: 'c1', toolName: 'Read' },
    },
    {
      index: 2,
      slot: 'messages',
      wire: 'messages[1]',
      role: 'user',
      category: 'chat',
      title: 'Hello',
      chars: 5,
      tokens: 2,
      offsetTokens: 13,
      ref: { kind: 'part', messageId: 'u1', blockIndex: 0 },
    },
  ],
}

describe('ContextRawModal', () => {
  it('selects the targeted part and renders tool Input/Output tabs', () => {
    mock.raw = raw
    render(<ContextRawModal sessionId="s1" initialTarget={{ ref: raw.parts[1]!.ref }} onClose={() => {}} />)

    expect(screen.getByText('Raw context')).toBeTruthy()
    expect(screen.getByText(/messages\[0\]/)).toBeTruthy()
    expect(screen.getByText('{"file_path":"a.ts"}')).toBeTruthy()
    expect(screen.getByText('file body')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^Input/ }))
    expect(screen.getByText('{"file_path":"a.ts"}')).toBeTruthy()
    expect(screen.queryByText('file body')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Output/ }))
    expect(screen.getByText('file body')).toBeTruthy()
  })

  it('filters parts by slot and navigates with previous/next', () => {
    mock.raw = raw
    render(<ContextRawModal sessionId="s1" initialTarget={null} onClose={() => {}} />)
    // Default selection is the first part (the system prompt, inline text).
    expect(screen.getByText('SYSTEM TEXT')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Next part' }))
    expect(screen.getByText(/messages\[0\]/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }))
    expect(screen.getByText('Select a part to inspect.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Messages' }))
    expect(screen.getByText(/messages\[0\]/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next part' }))
    expect(screen.getByText(/messages\[1\] · ~2 tok/)).toBeTruthy()
  })

  it('closes through the header button', () => {
    mock.raw = raw
    const onClose = vi.fn()
    render(<ContextRawModal sessionId="s1" initialTarget={null} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('attaches the project overlay scrollbar to the rail and the reader body', () => {
    mock.raw = raw
    render(<ContextRawModal sessionId="s1" initialTarget={null} onClose={() => {}} />)
    const rail = document.querySelector<HTMLElement>('.ctx-raw-rail')!
    const readerBody = document.querySelector<HTMLElement>('.ctx-raw-reader-body')!
    expect(rail.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(readerBody.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(document.querySelectorAll('.ctx-raw-main > .os-track').length).toBe(1)
    expect(document.querySelectorAll('.ctx-raw-reader > .os-track').length).toBe(1)
  })
})
