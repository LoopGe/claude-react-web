// Contract for the plugin settings UI kit documented in
// docs/plugin-api/client-ui.md ("Settings page UI kit"): every class on the
// public list must be backed by a rule in the host stylesheets so a plugin
// page built from the kit keeps the host's look. Mirrors the design-language
// contract test's doc <-> sheet check.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const doc = readFileSync(new URL('../../docs/plugin-api/client-ui.md', import.meta.url), 'utf8')
const stylesDir = fileURLToPath(new URL('.', import.meta.url))
// Comments are blanked so prose naming a class never satisfies the rule check.
const css = readdirSync(stylesDir)
  .filter((file) => file.endsWith('.css'))
  .map((file) => readFileSync(join(stylesDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''))
  .join('\n')

// Public kit list. The doc's table and code sample, the host stylesheets and
// this list move together.
const KIT_CLASSES = [
  // layout
  'settings-stack',
  'settings-group',
  'settings-group-head',
  'settings-group-head-row',
  'settings-group-desc',
  'settings-group-body',
  'settings-carded-group-body',
  // rows
  'settings-row',
  'settings-row-text',
  'settings-row-title',
  'settings-row-hint',
  'settings-row-control',
  // cards
  'settings-card',
  'settings-card-head',
  'settings-card-toggle',
  'settings-card-name',
  'settings-card-meta',
  'settings-card-path',
  // forms
  'settings-field',
  'settings-apply-btn',
  // notes / status
  'settings-empty-note',
  'settings-note',
  'plugin-settings-toolbar',
  'plugin-settings-status',
  'status-badge',
  'status-badge-warn',
  'status-badge-danger',
  'status-badge-accent',
  'u-warn-text',
  'u-error-text',
  // controls
  'btn',
  'btn-sm',
  'btn-primary',
  'btn-danger',
  'btn-icon',
  'settings-section-head-actions',
  'input',
  'select',
] as const

describe('plugin settings UI kit contract', () => {
  it('names every kit class in the doc section', () => {
    const start = doc.indexOf('## Settings page UI kit')
    expect(start).toBeGreaterThanOrEqual(0)
    const next = doc.indexOf('\n## ', start + 1)
    const section = doc.slice(start, next === -1 ? undefined : next)
    for (const cls of KIT_CLASSES) {
      expect(section, `kit class ${cls} missing from client-ui.md`).toContain(`\`${cls}\``)
    }
  })

  it('backs every kit class with a host CSS rule', () => {
    for (const cls of KIT_CLASSES) {
      expect(css, `kit class ${cls} has no CSS rule`).toMatch(new RegExp(`\\.${cls}(?![\\w-])`))
    }
  })
})
