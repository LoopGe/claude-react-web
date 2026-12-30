import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildScheduledBody,
  pendingDrafts,
  readDraft,
  writeDraft,
  writeDraftBodies,
  writeDraftQuotes,
} from './chat-drafts'
import { DRAFT_BODIES_KEY_PREFIX, DRAFT_KEY_PREFIX, DRAFT_QUOTES_KEY_PREFIX } from '../constants/storageKeys'

let SID = 's-draft-test'

afterEach(() => {
  sessionStorage.clear()
  pendingDrafts.clear()
})

describe('chat drafts — pending quote cards', () => {
  let n = 0
  beforeEach(() => {
    SID = `s-draft-test-${++n}`
  })
  it('round-trips text, paste bodies and quote cards', () => {
    writeDraft(SID, 'look at [Pasted text #1]')
    writeDraftBodies(SID, { 1: { id: 1, content: 'pasted body' } })
    writeDraftQuotes(SID, [
      { key: 1, text: 'first quote', comment: 'why' },
      { key: 2, text: 'second quote' },
    ])
    expect(readDraft(SID)).toEqual({
      text: 'look at [Pasted text #1]',
      texts: { 1: { id: 1, content: 'pasted body' } },
      quotes: [
        { key: 1, text: 'first quote', comment: 'why' },
        { key: 2, text: 'second quote' },
      ],
      migratedQuoteDraft: false,
    })
  })

  it('clears the stored quote list when written empty', () => {
    writeDraftQuotes(SID, [{ key: 1, text: 'q' }])
    expect(sessionStorage.getItem(DRAFT_QUOTES_KEY_PREFIX + SID)).not.toBeNull()
    writeDraftQuotes(SID, [])
    expect(sessionStorage.getItem(DRAFT_QUOTES_KEY_PREFIX + SID)).toBeNull()
  })

  it('drops invalid stored quote entries and caps the list', () => {
    sessionStorage.setItem(DRAFT_QUOTES_KEY_PREFIX + SID, JSON.stringify([
      { text: '  ' },
      { text: 'ok', comment: '  c  ' },
      { nope: true },
    ]))
    expect(readDraft(SID).quotes).toEqual([{ key: 1, text: 'ok', comment: 'c' }])
  })

  it('migrates a legacy [Quote #N] draft into quote cards once', () => {
    sessionStorage.setItem(DRAFT_KEY_PREFIX + SID, 'hello [Quote #1] world [Pasted text #2]')
    sessionStorage.setItem(DRAFT_BODIES_KEY_PREFIX + SID, JSON.stringify({
      1: { id: 1, content: '> quoted line', kind: 'quote', comment: 'why' },
      2: { id: 2, content: 'pasted' },
    }))
    const restored = readDraft(SID)
    expect(restored.migratedQuoteDraft).toBe(true)
    expect(restored.quotes).toEqual([{ key: 1, text: 'quoted line', comment: 'why' }])
    expect(restored.text).toBe('hello world [Pasted text #2]')
    expect(restored.texts).toEqual({ 2: { id: 2, content: 'pasted' } })
  })

  it('drops paste references whose body did not survive', () => {
    sessionStorage.setItem(DRAFT_KEY_PREFIX + SID, 'a [Pasted text #9] b')
    expect(readDraft(SID).text).toBe('a  b')
  })

  it('migrates legacy labels even when stored cards already exist, appending under the cap', () => {
    sessionStorage.setItem(DRAFT_QUOTES_KEY_PREFIX + SID, JSON.stringify([{ text: 'stored' }]))
    sessionStorage.setItem(DRAFT_KEY_PREFIX + SID, 'hello [Quote #1] world')
    sessionStorage.setItem(DRAFT_BODIES_KEY_PREFIX + SID, JSON.stringify({
      1: { id: 1, content: '> legacy', kind: 'quote' },
    }))
    const restored = readDraft(SID)
    expect(restored.quotes).toEqual([
      { key: 1, text: 'stored' },
      { key: 2, text: 'legacy' },
    ])
    expect(restored.text).toBe('hello world')
    expect(restored.migratedQuoteDraft).toBe(true)
  })
})

describe('buildScheduledBody', () => {
  it('prepends quote blocks and carries the metadata like an immediate send', () => {
    const built = buildScheduledBody('please check', [], (t) => t, [
      { key: 1, text: 'quoted line', comment: 'why' },
    ])
    expect(built).toEqual({
      text: '> quoted line\n\nwhy\n\nplease check',
      metadata: {
        body: 'please check',
        comments: [{ type: 'quote', text: 'quoted line', comment: 'why' }],
      },
    })
  })

  it('keeps the plain text path for a draft without quote cards', () => {
    expect(buildScheduledBody('plain', [], (t) => t)).toEqual({ text: 'plain' })
  })
})
