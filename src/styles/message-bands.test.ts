// @vitest-environment node
// Pins the three message-card bands (the rationale lives in the band note in
// messages.css). Two of these cards used to be BYTE-IDENTICAL to the prose
// bubble and the rest sat within dE < 2.4 of it, so a runtime-emitted frame and
// a message the assistant wrote were the same colour and only the label told
// them apart. These assertions keep the bands apart BY GROUND, which is the one
// cue every skin can honour — the accent rails and rim colours are per-variant.
//
// Two separate claims, because the skins differ deliberately:
//   1. every context that INHERITS --msg-tool-result-bg keeps a visible
//      separation from the prose ground;
//   2. EVERY context, inherited or overridden, keeps AA on the muted header
//      copy the band carries (these cards all paint .msg-header in --fg-muted).
// The hc and brutalist skins collapse band 1 to zero on purpose — they set the
// machine ground to their own --bg-elev-2 and label the frame with the rim
// colour — so they are exempt from claim 1 and must still clear claim 2.
import { describe, expect, it } from 'vitest'
import { contextsOf, effectiveToken, parseBlocks, readCss } from './contrast-test-utils'

const blocks = parseBlocks(readCss('tokens.css'))
const CONTEXTS = contextsOf(blocks)

/** Skin contexts that re-declare the machine ground, i.e. own their band
 *  decision. Only a SKIN counts: [data-theme="light"] declares the token as the
 *  theme default, and default/light is the exact context whose bands used to be
 *  2.4 dE apart, so treating a declaration there as "their call" would exempt
 *  the one case the pin exists for. */
const OVERRIDERS = new Set(
  CONTEXTS.filter((c) => {
    if (!c.includes('[data-skin=')) return false
    const own = blocks.filter((b) => b.sel === c).pop()
    return own?.tokens['--msg-tool-result-bg'] !== undefined
  }),
)

// sRGB -> CIE L*a*b*, then dE*ab (1976). ~2.3 is the just-noticeable threshold;
// the band floor below is set well above it.
function lab(hex: string): number[] {
  const h = hex.replace('#', '')
  const chan = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
  const lin = chan.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  const [r, g, b] = lin
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
  const fx = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047)
  const fy = f(0.2126 * r + 0.7152 * g + 0.0722 * b)
  const fz = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883)
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}
const dE = (a: string, b: string) => {
  const A = lab(a)
  const B = lab(b)
  return Math.sqrt(A.reduce((s, v, i) => s + (v - B[i]) ** 2, 0))
}
const hex = (v: string | undefined) => {
  if (!v || !/^#[0-9a-fA-F]{6}$/.test(v.trim())) return null
  return v.trim().toLowerCase()
}

describe('message card bands', () => {
  it('collapses the system ground into the machine band', () => {
    // --msg-system-bg became a duplicate of --msg-tool-result-bg in every
    // context, so it was deleted rather than kept as a second knob that can
    // drift (and that brutalist, which re-paints the machine band warm, did not
    // override — leaking a cool card into a deliberately cream skin).
    for (const ctx of CONTEXTS) {
      expect(effectiveToken(blocks, ctx, '--msg-system-bg'), `${ctx} still declares --msg-system-bg`).toBeUndefined()
    }
  })

  it('keeps every machine frame on the shared machine ground', () => {
    const msgs = parseBlocks(readCss('messages.css'))
    const machine = [
      '.msg.tool-result',
      '.msg.system',
      '.msg.memory-recall',
      '.msg.local-command-output',
      '.msg.tool-use-summary',
    ]
    for (const sel of machine) {
      const rule = msgs.find((b) => b.sel === sel)
      expect(rule, `${sel} missing`).toBeTruthy()
      expect(rule!.decls.background, `${sel} left the machine band`).toBe('var(--msg-tool-result-bg)')
    }
  })

  it('separates the machine band from the prose ground wherever it is inherited', () => {
    const checked = CONTEXTS.filter((c) => !OVERRIDERS.has(c))
    // :root + [data-theme="light"] + the three skin pairs that ship no --msg-*
    // override of their own.
    expect(checked.length, 'expected the inheriting contexts to be found').toBeGreaterThanOrEqual(8)
    for (const ctx of checked) {
      const machine = hex(effectiveToken(blocks, ctx, '--msg-tool-result-bg'))
      const prose = hex(effectiveToken(blocks, ctx, '--bg-elev'))
      if (!machine || !prose) continue
      expect(dE(machine, prose), `${ctx}: machine band too close to prose`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('keeps AA on the muted header copy of every band, in every skin', () => {
    // Contrast on the machine ground, per context, using the repo's shared math.
    for (const ctx of CONTEXTS) {
      const machine = hex(effectiveToken(blocks, ctx, '--msg-tool-result-bg'))
      const muted = hex(effectiveToken(blocks, ctx, '--fg-muted'))
      if (!machine || !muted) continue
      const lum = (h: string) => {
        const c = h.replace('#', '')
        return [0, 2, 4]
          .map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((s, v, i) => s + [0.2126, 0.7152, 0.0722][i] * v, 0)
      }
      const [hi, lo] = [lum(machine), lum(muted)].sort((a, b) => b - a)
      const ratio = (hi + 0.05) / (lo + 0.05)
      expect(ratio, `${ctx}: muted header copy on the machine ground = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5)
    }
  })
})
