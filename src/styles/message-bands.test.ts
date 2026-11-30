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
/** WCAG contrast ratio between two #rrggbb colours. */
const wcag = (a: string, b: string) => {
  const lum = (h: string) =>
    [0, 2, 4]
      .map((i) => parseInt(h.replace('#', '').slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * v, 0)
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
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
    // memory_recall and local_command_output left the .msg family for the
    // ToolCard anatomy (2026-11-30) — they ride the .tool-card shell now,
    // pinned by tool-card-polarity.test.ts instead of this band.
    const machine = [
      '.msg.tool-result',
      '.msg.system',
      '.msg.tool-use-summary',
    ]
    for (const sel of machine) {
      const rule = msgs.find((b) => b.sel === sel)
      expect(rule, `${sel} missing`).toBeTruthy()
      expect(rule!.decls.background, `${sel} left the machine band`).toBe('var(--msg-tool-result-bg)')
    }
  })

  it('gives the NOTICE band its own knob, lazily', () => {
    // The four notice sites must read --msg-notice-bg, never --bg-elev-2
    // directly: the generic token also paints table headers, chips and badges
    // (136 consumers), so without the alias a skin could not retune its notice
    // cards alone (compare: --msg-tool-result-bg, which always had its knob).
    const msgs = parseBlocks(readCss('messages.css'))
    const notice = [
      '.msg.informational.informational--warning',
      '.msg.informational.informational--suggestion',
      '.msg.plugin-install',
      '.msg.refusal-fallback',
    ]
    for (const sel of notice) {
      const rule = msgs.find((b) => b.sel.split(',').map((x) => x.trim()).includes(sel))
      expect(rule, `${sel} missing`).toBeTruthy()
      expect(rule!.decls.background, `${sel} left the notice band`).toBe('var(--msg-notice-bg)')
    }
    // The alias MUST stay a lazy var() reference. A fixed hex here would freeze
    // every skin to the default value — the skin blocks all target <html>, so
    // var(--bg-elev-2) re-resolves per skin (verified live: brutalist #26231f,
    // hc #1a1a1a, anthropic #2c2b28 each track their own ground).
    // tokens.css has several :root blocks (the opaque-alias list is its own), so
    // look for the block that DECLARES the token, not the last one.
    const declared = blocks.filter((b) => b.sel === ':root' && b.tokens['--msg-notice-bg'])
    expect(declared.length, '--msg-notice-bg must be declared at :root').toBe(1)
    expect(declared[0].tokens['--msg-notice-bg']).toBe('var(--bg-elev-2)')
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

  // Every band card paints .msg-header in --fg-muted ON ITS OWN ground, so the
  // ground cannot drift past what that copy survives. 11px uppercase still has
  // to clear the 4.5:1 body floor — it is not large text.
  it('keeps AA on the muted header copy of every band, in every skin', () => {
    const bands = ['--msg-tool-result-bg', '--msg-notice-bg', '--bg-elev']
    for (const ctx of CONTEXTS) {
      const muted = hex(effectiveToken(blocks, ctx, '--fg-muted'))
      expect(muted, `${ctx}: --fg-muted must resolve to a hex`).toBeTruthy()
      for (const band of bands) {
        const ground = hex(effectiveToken(blocks, ctx, band))
        if (!ground) continue
        const ratio = wcag(muted!, ground)
        expect(ratio, `${ctx}: muted copy on ${band} ${ground} = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('separates the NOTICE band from the prose ground in every skin', () => {
    // Unlike MACHINE, the notice band is NOT allowed to collapse: the accent
    // rail is its secondary cue, so the ground has to carry it too. Measured
    // floor 3.2 dE (default light); the ~2.3 just-noticeable threshold leaves
    // only that much headroom, so this is a real pin, not a rounding buffer.
    for (const ctx of CONTEXTS) {
      const notice = hex(effectiveToken(blocks, ctx, '--msg-notice-bg'))
      const prose = hex(effectiveToken(blocks, ctx, '--bg-elev'))
      if (!notice || !prose) continue
      expect(dE(notice, prose), `${ctx}: notice band too close to prose`).toBeGreaterThanOrEqual(3.0)
    }
  })

  it('never puts the control-fill step under a band', () => {
    // --bg-elev-1 is the control FILL layer (checkboxes, inputs, segmented
    // tracks). Measured --bg-elev -> --bg-elev-1 is 1.4-2.9 dE across the
    // contexts that inherit the ladder (hc and brutalist alias it to a
    // neighbour outright), every step under the 3.0 the band pins require — so
    // a band built on it would not read as a band. See the declaration's
    // comment in tokens.css.
    //
    // Compared as RESOLVED colours, not as source text: the declaration the
    // engine uses may live in any theme/skin block, so a band can land on the
    // fill ground WITHOUT --bg-elev-1 appearing in the :root line at all (a skin
    // overriding --msg-notice-bg with the fill value does exactly that). A text
    // scan of one block passes there while the wrong ground paints.
    // NOTE: a per-block `.pop()` here would silently read the LAST :root block —
    // the opaque-alias list, which declares no band token — and make this pin
    // vacuous. effectiveToken walks the cascade the way the engine does.
    let checked = 0
    for (const ctx of CONTEXTS) {
      const fill = hex(effectiveToken(blocks, ctx, '--bg-elev-1'))
      if (!fill) continue
      for (const band of ['--msg-tool-result-bg', '--msg-notice-bg']) {
        const ground = hex(effectiveToken(blocks, ctx, band))
        if (!ground) continue
        checked++
        expect(ground, `${ctx}: ${band} resolves to the --bg-elev-1 fill ${fill}`).not.toBe(fill)
      }
    }
    expect(checked, 'no band ground resolved anywhere — the pin is vacuous').toBeGreaterThanOrEqual(24)
  })
})
