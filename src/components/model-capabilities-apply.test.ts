import { describe, expect, it } from 'vitest'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'
import { settingsT } from '../test-utils/i18n'
import {
  CLEAN,
  capApplyLine,
  capApplyPending,
  reduceCapApply,
  type CapApplyState,
} from './model-capabilities-apply'

const zhT = Object.assign(bindT('zh', 'settings'), {
  plural: bindTPlural('zh', 'settings'),
}) as TFunction<'settings'>

const saved = (changed: boolean, pending: string[] = []): CapApplyState => ({
  kind: 'saved',
  changed,
  pending,
})

describe('reduceCapApply', () => {
  it('dirty on the first edit, and stays dirty while the user keeps typing', () => {
    const once = reduceCapApply(CLEAN, { type: 'edit' })
    expect(once).toEqual({ kind: 'dirty' })
    expect(reduceCapApply(once, { type: 'edit' })).toBe(once)
  })

  it('keeps the two saved facts apart', () => {
    // The name changed but not the declaration: saved, not behind.
    expect(reduceCapApply({ kind: 'dirty' }, { type: 'saved', changed: false, pending: [] }))
      .toEqual(saved(false))
    // The declaration changed and two sessions still hold the old resolution.
    expect(reduceCapApply({ kind: 'dirty' }, { type: 'saved', changed: true, pending: ['s1', 's2'] }))
      .toEqual(saved(true, ['s1', 's2']))
  })

  it('a refusal leaves the draft a draft, even after a previous save', () => {
    expect(reduceCapApply(saved(true, ['s1']), { type: 'refused' })).toEqual({ kind: 'dirty' })
  })

  it('a restart narrows pending and never makes the card dirty or changed', () => {
    const after = reduceCapApply(saved(true, ['s1', 's2']), { type: 'restarted', pending: ['s2'] })
    expect(after).toEqual(saved(true, ['s2']))
    // A busy session that stayed behind is still listed: retriable, not "done".
    expect(capApplyPending(after)).toEqual(['s2'])
  })

  it('ignores a restart while the card is dirty (nothing to restart from a draft)', () => {
    const dirty: CapApplyState = { kind: 'dirty' }
    expect(reduceCapApply(dirty, { type: 'restarted', pending: [] })).toBe(dirty)
  })
})

describe('capApplyPending', () => {
  it('is empty for clean and dirty, and comes from the save otherwise', () => {
    expect(capApplyPending(CLEAN)).toEqual([])
    expect(capApplyPending({ kind: 'dirty' })).toEqual([])
    expect(capApplyPending(saved(false, ['s1']))).toEqual(['s1'])
  })
})

describe('capApplyLine', () => {
  it('never says "applied" while the edit is unsaved', () => {
    expect(capApplyLine(CLEAN, settingsT).tone).toBe('clean')
    expect(capApplyLine({ kind: 'dirty' }, settingsT)).toEqual({ tone: 'dirty', text: 'Draft — not saved yet.' })
    expect(capApplyLine({ kind: 'dirty' }, zhT).text).toBe('草稿——尚未保存。')
  })

  it('separates "nothing changed" from "nothing is running on it"', () => {
    expect(capApplyLine(saved(false), settingsT)).toEqual({
      tone: 'applied',
      text: 'Saved — the model settings did not change, so no session fell behind.',
    })
    expect(capApplyLine(saved(true), settingsT)).toEqual({
      tone: 'applied',
      text: 'Saved — no running session uses these model settings yet.',
    })
  })

  it('counts sessions with honest singular/plural and says a restart is needed', () => {
    expect(capApplyLine(saved(true, ['s1']), settingsT).text)
      .toContain('1 running session still uses the previous model settings')
    const two = capApplyLine(saved(true, ['s1', 's2']), settingsT)
    expect(two.tone).toBe('pending')
    expect(two.text).toContain('2 running sessions still use the previous model settings')
    expect(two.text).toContain('restart to apply the saved values')
  })
})
