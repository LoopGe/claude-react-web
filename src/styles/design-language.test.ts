// Contract for the design language: the registry, the material sheet and
// the documentation must name the same surfaces, and paper/message surfaces
// must never take a backdrop-filter. Decision history lives in
// .agents/notes/implemented/architecture/2026-12-10-liquid-glass-v2-material.md.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { leafRules, readCss } from './contrast-test-utils'
import {
  CONTROLS,
  FLOATING_SURFACES,
  HOVER_SURFACES,
  LENSES,
  MESSAGE_CARDS,
  PAPER_SURFACES,
  SELECTED_SURFACES,
  STATUS_STRIPS,
  TEXT_INPUTS,
} from './design-language.registry'

const css = readCss('glass-v2.css')
const docs = readFileSync(new URL('../../.agents/docs/design-language.md', import.meta.url), 'utf8')
const rules = leafRules(css)

const GROUPS: Record<string, readonly string[]> = {
  floating: FLOATING_SURFACES,
  paper: PAPER_SURFACES,
  message: MESSAGE_CARDS,
  inputs: TEXT_INPUTS,
  selected: SELECTED_SURFACES,
  hover: HOVER_SURFACES,
  lenses: LENSES,
  controls: CONTROLS,
  status: STATUS_STRIPS,
}

describe('design language contract', () => {
  for (const [group, entries] of Object.entries(GROUPS)) {
    it(`every ${group} surface is styled by the material sheet`, () => {
      for (const entry of entries) {
        expect(css, `${group}: ${entry} missing from glass-v2.css`).toContain(entry)
      }
    })

    it(`every ${group} surface is named in the design-language doc`, () => {
      for (const entry of entries) {
        expect(docs, `${group}: ${entry} missing from design-language.md`).toContain(entry)
      }
    })
  }

  it('has no duplicate roster entries', () => {
    const all = Object.values(GROUPS).flat()
    expect(new Set(all).size).toBe(all.length)
  })

  it('every backdrop-filter rule belongs to a registered glass surface', () => {
    const glass = [...FLOATING_SURFACES, ...CONTROLS, ...STATUS_STRIPS]
    const offenders = rules
      .filter((rule) => Object.values(rule.decls).some((value) => value.includes('backdrop-filter')))
      .filter((rule) => !rule.parts.some((part) => glass.some((entry) => part.includes(`.${entry}`))))
      .map((rule) => rule.sel)
    expect(offenders).toEqual([])
  })

  it('honours the system accessibility switches', () => {
    expect(css).toContain('@media (prefers-reduced-transparency: reduce)')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('--v2-glass-blur: none')
    expect(css).toContain('.session-list-halo[data-ready="true"]')
  })

  it('never blurs a paper or message surface', () => {
    for (const entry of [...PAPER_SURFACES, ...MESSAGE_CARDS]) {
      const offenders = rules
        .filter((rule) => rule.parts.some((part) => part.includes(`.${entry}`)))
        .filter((rule) =>
          Object.entries(rule.decls).some(
            ([property, value]) => property.includes('backdrop-filter') && value.includes('blur('),
          ),
        )
      expect(offenders.map((rule) => rule.sel), entry).toEqual([])
    }
  })
})