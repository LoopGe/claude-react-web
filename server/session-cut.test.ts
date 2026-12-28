import { describe, expect, it } from 'vitest'
import { makeTestSession } from './__test-utils__/session.js'
import { previewAssistantMessage, SessionCutService } from './session-cut.js'

function makeCutService(overrides: {
  anchors?: Array<{ assistantUuid: string; completedAt: number }>
  history?: unknown[]
} = {}) {
  const session = makeTestSession({ meta: { id: 'cut-1', provider: 'native', cwd: '/tmp' } })
  const cut = new SessionCutService({
    transcript: {
      ensureTranscriptReconciled: async () => ({ store: { seqOf: () => undefined } }),
    } as never,
    turnAnchorStore: {
      load: async () => overrides.anchors ?? [],
      merge: async () => {},
    } as never,
    resultFrameStore: { load: async () => [] } as never,
    providers: {
      get: () => ({
        readHistoryEntries: async () => (overrides.history ?? []).map((message) => ({ message })),
      }),
    } as never,
    defaultProvider: () => 'native',
    getLiveSession: (id) => (id === session.meta.id ? session : undefined),
    getStoredMeta: () => undefined,
  })
  return { cut, session }
}

describe('SessionCutService', () => {
  it('previews assistant text, tool-use fallbacks and missing shapes', () => {
    expect(previewAssistantMessage({
      message: { content: [{ type: 'text', text: '  hello   world  ' }] },
    })).toBe('hello world')
    expect(previewAssistantMessage({
      message: { content: [{ type: 'tool_use', name: 'Bash' }] },
    })).toBe('tool: Bash')
    expect(previewAssistantMessage({ uuid: '1234567890abcdef' })).toBe('12345678')
    expect(previewAssistantMessage(undefined)).toBe('(reply not found on disk)')
  })

  it('lists discard anchors with previews from the provider history read', async () => {
    const { cut } = makeCutService({
      anchors: [{ assistantUuid: 'a1', completedAt: 123 }],
      history: [{
        uuid: 'a1',
        message: { content: [{ type: 'text', text: 'reply text' }] },
      }],
    })
    await expect(cut.listDiscardAnchors('cut-1')).resolves.toEqual({
      anchors: [{ uuid: 'a1', completedAt: 123, preview: 'reply text' }],
    })
  })

  it('rejects a cut anchor missing from the reconciled transcript', async () => {
    const { cut } = makeCutService()
    await expect(cut.composeCutSeed('cut-1', 'missing', { live: true }))
      .rejects.toMatchObject({ status: 400 })
  })
})
