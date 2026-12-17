import { describe, expect, it } from 'vitest'
import { normalizeApprovalRequest } from './plugin-approval.js'

describe('normalizeApprovalRequest', () => {
  const icon = 'data:image/png;base64,iVBORw0KGgo='
  const valid = {
    title: { en: 'Allow control of Notepad?', zh: '允许控制记事本？' },
    detail: 'Read, capture, and control this application.',
    warning: 'The assistant can operate this app in the background.',
    subject: { name: 'Notepad', detail: 'C:\\Windows\\notepad.exe', icon },
    remember: true,
  }

  it('accepts a complete request unchanged', () => {
    expect(normalizeApprovalRequest(valid)).toEqual(valid)
  })

  it('accepts a plain string title and optional fields omitted', () => {
    expect(normalizeApprovalRequest({ title: 'Allow?' })).toEqual({ title: 'Allow?' })
  })

  it.each([
    ['null', null],
    ['an array', []],
    ['a missing title', { detail: 'x' }],
    ['an empty title', { title: '   ' }],
    ['an empty title map', { title: { en: ' ', zh: '' } }],
    ['a numeric title', { title: 42 }],
    ['a non-localized detail', { title: 'Allow?', detail: 7 }],
    ['a non-string locale map value', { title: { en: 'Allow?', zh: 42 } }],
    ['an overlong title', { title: 'x'.repeat(4001) }],
    ['an overlong localized warning', { title: 'Allow?', warning: { en: 'fine', zh: 'x'.repeat(2001) } }],
    ['a non-object subject', { title: 'Allow?', subject: 'Notepad' }],
    ['an empty subject name', { title: 'Allow?', subject: { name: '  ' } }],
    ['an overlong subject name', { title: 'Allow?', subject: { name: 'x'.repeat(201) } }],
    ['a non-string subject detail', { title: 'Allow?', subject: { name: 'Notepad', detail: 5 } }],
    ['a non-image subject icon', { title: 'Allow?', subject: { name: 'Notepad', icon: 'https://example.com/icon.png' } }],
    ['a non-base64 subject icon', { title: 'Allow?', subject: { name: 'Notepad', icon: 'data:image/png,raw' } }],
    ['an overlong subject icon', { title: 'Allow?', subject: { name: 'Notepad', icon: `data:image/png;base64,${'A'.repeat(96 * 1024)}` } }],
    ['a non-boolean remember', { title: 'Allow?', remember: 'yes' }],
  ])('rejects %s', (_label, value) => {
    expect(normalizeApprovalRequest(value)).toBeNull()
  })
})