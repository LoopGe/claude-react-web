// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import { DRAFT_KEY_PREFIX } from '../constants/storageKeys'
import { clearComposerDraftSeed, peekComposerDraftSeed, seedComposerDraft } from './composer-drafts'

beforeEach(() => {
  sessionStorage.clear()
})

describe('composer draft seeds', () => {
  it('persists the draft text and keeps the one-shot selection peekable until cleared', () => {
    const seed = { text: '/automation 每天上午 9 点总结下项目进展', selection: { start: 12, end: 27 } }
    seedComposerDraft('ses_1', seed)
    expect(sessionStorage.getItem(DRAFT_KEY_PREFIX + 'ses_1')).toBe(seed.text)
    // Peek is idempotent (StrictMode runs Chat's state initializer twice).
    expect(peekComposerDraftSeed('ses_1')).toEqual(seed)
    expect(peekComposerDraftSeed('ses_1')?.selection).toEqual(seed.selection)

    clearComposerDraftSeed('ses_1')
    expect(peekComposerDraftSeed('ses_1')).toBeUndefined()
    // The persisted text stays as the ordinary session draft after the
    // one-shot selection seed is cleared.
    expect(sessionStorage.getItem(DRAFT_KEY_PREFIX + 'ses_1')).toBe(seed.text)
  })
})
