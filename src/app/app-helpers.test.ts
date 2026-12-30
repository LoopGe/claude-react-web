import { describe, expect, it } from 'vitest'
import type { SessionInfo } from '../types'
import { sessionMetaEqual } from './app-helpers'

function info(): SessionInfo {
  return {
    id: 's1',
    provider: 'native',
    createdAt: 1,
    lastActivityAt: 1,
    messageCount: 0,
    subscribers: 0,
    permissionMode: 'default',
    terminated: false,
    planAnnotations: { tu1: [{ blockIndex: 1, quote: 'passage', comment: 'keep it small' }] },
  } as unknown as SessionInfo
}

describe('sessionMetaEqual', () => {
  it('treats planAnnotations with equal content as unchanged across fresh frame objects', () => {
    const a = info()
    const b = { ...info(), planAnnotations: { tu1: [{ blockIndex: 1, quote: 'passage', comment: 'keep it small' }] } }
    expect(sessionMetaEqual(a, b)).toBe(true)
  })

  it('detects a newly recorded annotation', () => {
    const a = info()
    const b = { ...info(), planAnnotations: { tu1: [{ blockIndex: 1, quote: 'passage', comment: 'changed' }] } }
    expect(sessionMetaEqual(a, b)).toBe(false)
  })

  it('treats messageMetadata with equal content as unchanged across fresh frame objects', () => {
    const metadata = () => ({
      u1: { body: 'look', comments: [{ type: 'quote' as const, text: 'passage', comment: 'why' }] },
    })
    const a = { ...info(), messageMetadata: metadata() }
    const b = { ...info(), messageMetadata: metadata() }
    expect(sessionMetaEqual(a, b)).toBe(true)
  })

  it('detects a changed or removed messageMetadata entry', () => {
    const a = { ...info(), messageMetadata: { u1: { body: 'look', comments: [{ type: 'quote' as const, text: 'passage', comment: 'why' }] } } }
    const b = { ...info(), messageMetadata: { u1: { body: 'look', comments: [] } } }
    expect(sessionMetaEqual(a, b)).toBe(false)
    expect(sessionMetaEqual(a, info())).toBe(false)
  })
})
