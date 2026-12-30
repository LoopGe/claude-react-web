import { describe, expect, it } from 'vitest'
import { readCss, stylesheets } from './contrast-test-utils'

/** Pins for the border-radius ROLE table (decision record:
 *  .agents/notes/implemented/simplification/2026-11-29-radius-role-unification.md).
 *
 *  The token SCALE (--radius-*) landed in the 2026-08 codemod pass as a pure
 *  literal→token mapping (radius-literals.test.ts is that floor); it never
 *  assigned ROLES, so same-kind components drifted across 3-4 tiers (the same
 *  overlay shell carried md and lg). This table is the role layer: every
 *  enumerated surface declares EXACTLY its role's token in the uniform
 *  `border-radius` shorthand — a corner longhand on a role selector fails too
 *  (message cards are four-equal by contract; no tail corners).
 *
 *  Deliberate non-goals (see the note): the .pill/.pill--bar/.chip-inline
 *  anatomy tiers (pill-anatomy.test.ts owns those), the bottom-dock tucked
 *  geometry (bottom-dock.test.ts), --run-radius (drag-motion.test.ts), dots
 *  (--radius-circle), code-block sm tops, and every selector NOT listed. */

const CORNER_PROPS = [
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-left-radius',
  'border-bottom-right-radius',
] as const

interface Rule {
  file: string
  sel: string
  decls: Record<string, string>
  /** True when this rule lives inside an @media block — the bottom-sheet
   *  exemption below is keyed on it (flush-to-edge geometry only). */
  inMedia: boolean
}

/** [start, end) of every @media block in a comment-blanked sheet (brace-
 *  matched from the header's opening). A rule offset inside one is mobile
 *  (or otherwise viewport-conditional) geometry, not a desktop override. */
function mediaSpans(css: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const m of css.matchAll(/@media[^{}]*\{/g)) {
    let depth = 1
    let i = m.index! + m[0].length
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++
      else if (css[i] === '}') depth--
      i++
    }
    spans.push([m.index!, i])
  }
  return spans
}

/** Every (head-selector, declarations) pair across all stylesheets except
 *  tokens.css (whose `--radius-*: 0` skin overrides legitimately ride the same
 *  property names). Brace-minimal scan: `[^{}]+\{[^{}]*\}` matches only
 *  innermost blocks, so @media-nested rules surface under their own selector. */
function allRules(): Rule[] {
  const out: Rule[] = []
  for (const file of stylesheets()) {
    if (file === 'tokens.css') continue
    const css = readCss(file).replace(/\/\*[\s\S]*?\*\//g, '')
    const spans = mediaSpans(css)
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const decls: Record<string, string> = {}
      for (const d of m[2].matchAll(/(?<=^|[;{\s])([a-z0-9-]+)\s*:\s*([^;}]+)/g)) {
        decls[d[1]] = d[2].trim()
      }
      const inMedia = spans.some(([s, e]) => m.index! > s && m.index! < e)
      for (const sel of m[1].split(',')) {
        out.push({ file, sel: sel.trim().replace(/\s+/g, ' '), decls, inMedia })
      }
    }
  }
  return out
}

const rules = allRules()

function rulesFor(selector: string): Rule[] {
  return rules.filter((r) =>
    r.sel
      .split(',')
      .map((s) => s.trim())
      .includes(selector),
  )
}

/** Mobile bottom-sheet redeclarations (utilities.css): the sheet flushes to
 *  the screen edge, so its bottom corners are 0 by geometry, not by drift.
 *  Exempted only for these selectors, only for this exact value, and only
 *  inside an @media block — the same pair outside a media query is drift. */
const BOTTOM_SHEET_VARIANTS = new Map<string, RegExp>([
  ['.panel-overlay > .panel-overlay-card', /^var\(--radius-xl\) var\(--radius-xl\) 0 0$/],
  ['.settings-overlay > .settings-panel', /^var\(--radius-xl\) var\(--radius-xl\) 0 0$/],
  ['.git-overlay > .git-panel', /^var\(--radius-xl\) var\(--radius-xl\) 0 0$/],
  ['.global-settings-modal', /^var\(--radius-xl\) var\(--radius-xl\) 0 0$/],
])

/** Asserts: ≥1 rule for the selector, uniform shorthand only, all equal to the
 *  role token. Corner longhands fail as "asymmetric" even when numerically
 *  equal — the shorthand IS the contract. */
function expectUniform(selector: string, token: string): void {
  const hits = rulesFor(selector)
  expect(hits.length, `${selector}: no rule declares anything — the selector drifted or died`).toBeGreaterThan(0)
  for (const r of hits) {
    const corners = CORNER_PROPS.filter((p) => r.decls[p] !== undefined)
    expect(corners, `${r.file}: ${selector} sets corner longhand(s) ${corners.join(', ')} — role surfaces are four-equal`).toEqual([])
    const v = r.decls['border-radius']
    if (v === undefined) continue
    const sheet = BOTTOM_SHEET_VARIANTS.get(selector)
    if (sheet && sheet.test(v) && r.inMedia) continue
    expect(v, `${r.file}: ${selector} border-radius: ${v}${r.inMedia ? '' : ' (outside @media — no geometry exemption)'} — role says ${token}`).toBe(token)
  }
  const declaring = hits.filter((r) => r.decls['border-radius'] !== undefined)
  expect(declaring.length, `${selector}: no rule declares border-radius at all`).toBeGreaterThan(0)
}

// ---------------------------------------------------------------------------
// The role table (approved 2026-11-29; ⚑ = adopted default, reviewable in the
// note): sheet lg > menu md = card md > row sm = control sm > micro xs =
// badge xs > micro-text 3xs. Bigger surface ⇒ rounder; nesting descends.

const SHEET = 'var(--radius-lg)' // top-level floating panels (dialogs, overlays, toasts, palette)
const MENU = 'var(--radius-md)' // dropdowns and rich popovers
const CARD = 'var(--radius-md)' // in-flow content cards — the transcript's default card face
const ROW = 'var(--radius-sm)' // interactive rows inside a floating/panel surface
const CONTROL = 'var(--radius-sm)' // buttons and form fields
const MICRO = 'var(--radius-xs)' // in-card ghost buttons (controls.css archetype tier)
const BADGE = 'var(--radius-xs)' // small status capsules (not the .pill family)
const HERO = 'var(--radius-2xl)' // full-screen / composer-scale surfaces

const ROLE_TABLE: Record<string, { token: string; selectors: string[] }> = {
  sheet: {
    token: SHEET,
    selectors: [
      '.modal',
      '.global-settings-modal',
      '.plugin-dialog',
      '.modal.update-dialog-card',
      '.panel-overlay > .panel-overlay-card',
      '.search-overlay > .search-panel',
      '.tasks-overlay > .tasks-panel',
      '.terminal-overlay > .terminal-panel',
      '.git-overlay > .git-panel',
      '.settings-overlay > .settings-panel',
      '.toast',
      '.appearance-panel',
      '.setup-card',
      '.palette',
    ],
  },
  menu: {
    token: MENU,
    selectors: [
      '.ctx-menu',
      '.cmd-picker',
      '.file-picker',
      '.project-pop',
      '.monitor-detail-pop',
      '.notification-menu',
      '.annotation-popover',
      '.plugin-popover',
      '.dev-trace-menu',
      '.field-picker-menu',
      '.model-picker',
      '.profile-switcher__menu',
      '.hover-pop',
      '.subagent-swarm-pop',
      '.schedule-picker',
      '.stats-pop',
    ],
  },
  card: {
    token: CARD,
    selectors: [
      '.tool-card',
      '.subagent-card',
      '.perm-card',
      '.settings-card',
      '.findings-card',
      '.report-card',
      '.hooks-activity-card',
      '.hooks-config-card',
      '.marketplace-card',
      '.file-preview-card',
      '.image-preview-card',
      '.composer-quote-body',
      '.appearance-skin-card',
      '.settings-skill-mode-card',
      '.msg-file-chip',
      '.queued-msg',
      '.transcript-recovery-waiting',
      '.transcript-recovery-blocked',
      // The compact Write card re-declares the card md for the role pin;
      // its main row is square-cornered by design — the shell's overflow
      // clip (inherited from the .tool-card family) owns the rounding.
      '.file-card',
      // The mention file card re-declares the card md (same face role as
      // .msg-file-chip, its sibling capsule).
      '.mention-card',
    ],
  },
  // Decorative letter tiles inside a card (the compact file card's type
  // glyph): not interactive rows, not status capsules — one step down from
  // the card's md by the nesting rule, same token as row/control (sm).
  tile: {
    token: ROW,
    selectors: ['.file-glyph', '.tool-tile'],
  },
  row: {
    token: ROW,
    selectors: [
      '.ctx-menu-item',
      '.cmd-picker-item',
      '.model-picker-item',
      '.file-picker-item',
      '.palette-item',
      '.field-picker-item',
      '.search-panel-hit',
      '.profile-create-option',
      '.marketplace-plugin-row',
      '.tasks-row',
      '.uploads-row',
      '.snippet-row',
      '.agent-def-form.preset-editor .preset-check-item',
    ],
  },
  control: {
    token: CONTROL,
    selectors: [
      '.btn',
      '.input',
      '.textarea',
      '.select',
      '.git-commit-textarea',
      '.git-new-branch-input',
      '.elicit-input',
      '.question-other-input',
      '.schedule-custom input',
      '.perm-feedback-input',
      '.chat-panel-resume-btn',
      '.appearance-mode-btn',
    ],
  },
  micro: {
    token: MICRO,
    selectors: [
      '.icon-btn',
      // .action-btn LEFT this role when the labeled verb capsule went
      // full-round with .tool-status (card-button unification follow-up).
      '.search-panel-icon-btn',
      '.git-action-btn',
      '.git-section-action',
      '.git-diff-show-full',
      '.turn-review-diff-show-full',
    ],
  },
  badge: {
    token: BADGE,
    selectors: [
      '.chat-panel-fast-badge',
      '.chat-panel-git-badge',
      '.chat-panel-mode-badge',
      '.chat-panel-mode-badge-wrap',
      '.chat-panel-persona-badge',
      '.chat-panel-thinking-badge',
      '.composer-session-controls .chat-panel-thinking-badge',
      '.session-item-mode-badge',
      '.session-item-perm-badge',
      '.composer-bash-badge',
      '.uploads-common-badge',
      '.uploads-missing-badge',
      '.settings-card-badge',
      '.git-panel-section-count',
      '.marketplace-plugin-status',
      '.group-header-badge',
      '.group-header-count',
      '.image-preview-compressed',
    ],
  },
  hero: {
    token: HERO,
    selectors: ['.composer-card', '.app-loading-card', '.app-empty-state'],
  },
}

describe('border-radius role table', () => {
  for (const [role, { token, selectors }] of Object.entries(ROLE_TABLE)) {
    it(`${role} surfaces (${token.slice(4, -1)}) are uniform`, () => {
      for (const sel of selectors) expectUniform(sel, token)
    })
  }
})

describe('message cards are four-equal', () => {
  /** `.msg` and `.msg.<variant>` (never `.msg-foo` or descendant chains).
   *  The user/assistant tail corners (border-bottom-right/left-radius) were
   *  the asymmetric holdouts; any corner longhand here fails. */
  it('no .msg rule sets a corner longhand; declared radii are the card tier', () => {
    // Descendant- and state-headed re-skins are exactly how these surfaces get
    // overridden elsewhere, so
    // the corner ban is global on any head that addresses `.msg` itself.
    const cornered = rules
      .filter((r) => /(^|[^-\w])\.msg(?![\w-])/.test(r.sel))
      .filter((r) => CORNER_PROPS.some((p) => r.decls[p] !== undefined))
      .map((r) => `${r.file}: ${r.sel}`)
    expect(cornered, 'no .msg rule (descendant head included) may set a corner longhand').toEqual([])
    const msgRules = rules.filter((r) => /^\.msg(\.[\w-]+)*$/.test(r.sel))
    expect(msgRules.length).toBeGreaterThan(0)
    let declared = 0
    for (const r of msgRules) {
      for (const p of CORNER_PROPS) {
        expect(r.decls, `${r.file}: ${r.sel} sets ${p} — message cards are four-equal`).not.toHaveProperty(p)
      }
      if (r.decls['border-radius'] !== undefined) {
        declared++
        expect(
          r.decls['border-radius'],
          `${r.file}: ${r.sel} border-radius: ${r.decls['border-radius']} — message cards ride the card tier`,
        ).toBe(CARD)
      }
    }
    expect(declared, 'at least the .msg base declares the tier').toBeGreaterThan(0)
  })
})

describe('drift sentinels', () => {
  it('the panel-overlay shell has no per-card radius override', () => {
    // `.input-history-card` once re-rounded the shared shell lg-vs-md — the
    // flagship contradiction this pass exists to kill. The mobile bottom-sheet
    // redeclaration of the plain shell head is geometry, not an override.
    const overrides = rules.filter(
      (r) => /\.panel-overlay-card\.[\w-]+/.test(r.sel) && r.decls['border-radius'] !== undefined,
    )
    expect(overrides.map((r) => `${r.file}: ${r.sel}`), 'shell radius belongs to `.panel-overlay-card` alone').toEqual([])
  })

  it('--radius-3xl is retired from use (hero tier is 2xl)', () => {
    const hits: string[] = []
    for (const r of rules) {
      for (const [p, v] of Object.entries(r.decls)) {
        if (v.includes('--radius-3xl')) hits.push(`${r.file}: ${r.sel} { ${p}: ${v} }`)
      }
    }
    expect(hits, 'nothing may wear the 18px step').toEqual([])
  })
})
