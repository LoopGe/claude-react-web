import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./verify-i18n-copy.mjs', import.meta.url))
const roots: string[] = []

/** A scratch tree with a `src`-shaped root plus a baseline file. */
function fixture(files: Record<string, string>, baseline?: { total: number; files: Record<string, number> }) {
  const dir = mkdtempSync(join(tmpdir(), 'crw-i18n-copy-'))
  roots.push(dir)
  const root = join(dir, 'src')
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  mkdirSync(root, { recursive: true })
  const baselinePath = join(dir, 'baseline.json')
  if (baseline) writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`)
  return { root, baseline: baselinePath }
}

function run(args: string[]): { status: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' })
    return { status: 0, out }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    return { status: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

const clean = `import { useT } from '../i18n/useT'
export function Row() {
  const t = useT('settings')
  return (
    <section>
      <h4>{t('language.group')}</h4>
      <SettingsRow title={t('language.title')} hint={t('language.hint')}>
        <select aria-label={t('language.title')} />
      </SettingsRow>
    </section>
  )
}
`

const dirty = `export function Row() {
  return (
    <section>
      <h4>Display defaults</h4>
      <SettingsRow title="Provider" hint={\`Use a provider\`} />
    </section>
  )
}
`

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('verify-i18n-copy', () => {
  it('passes a tree whose copy all comes from t()', () => {
    const { root, baseline } = fixture({ 'components/Row.tsx': clean }, { total: 0, files: {} })
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(0)
    expect(result.out).toContain('OK')
  })

  it('fails a new literal JSX text node and names the line', () => {
    const { root, baseline } = fixture({ 'components/Row.tsx': dirty }, { total: 0, files: {} })
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('components/Row.tsx: 3 hard-coded strings (baseline 0)')
    expect(result.out).toContain('[jsx-text] Display defaults')
    expect(result.out).toContain('[attr:title] Provider')
  })

  it('fails when a baselined file gains copy', () => {
    const { root, baseline } = fixture(
      { 'components/Row.tsx': `${clean}\nexport const extra = () => <p>One more line</p>\n` },
      { total: 0, files: { 'components/Row.tsx': 0 } },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('1 hard-coded strings (baseline 0)')
  })

  it('passes when a file drops below its baseline (migration is allowed)', () => {
    const { root, baseline } = fixture({ 'components/Row.tsx': clean }, { total: 2, files: { 'components/Row.tsx': 2 } })
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('rewrites the baseline with --update, after which the check is clean', () => {
    const { root, baseline } = fixture({ 'components/Row.tsx': dirty })
    const update = run(['--root', root, '--baseline', baseline, '--update'])
    expect(update.status).toBe(0)
    expect(update.out).toContain('baseline written (3 strings in 1 files)')
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('ignores non-translatable tokens, symbols and dynamic expressions', () => {
    const { root, baseline } = fixture(
      {
        'components/Tokens.tsx': `export const T = () => (
  <div aria-label={label} className="tokens">
    <span>MCP</span>
    <span>—</span>
    <span>{count}</span>
  </div>
)
`,
      },
      { total: 0, files: {} },
    )
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('ignores code-shaped placeholders, keycaps and keyboard chords', () => {
    const { root, baseline } = fixture(
      {
        'components/Technical.tsx': `export const T = () => (
  <div>
    <input placeholder={'{"field": "value"}'} />
    <input placeholder={'Bash(npm test)'} />
    <span aria-label="Ctrl+K">K</span>
    <span title="https://example.com">MCP</span>
  </div>
)
`,
      },
      { total: 0, files: {} },
    )
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('counts .ts copy tables, returns and runtime call arguments', () => {
    const { root, baseline } = fixture(
      {
        'components/menu.ts': `export const MENU = { label: 'Restart session', description: 'Restart the session' }
export const KIND_LABEL = { error: 'Error', success: 'Success' }
export function statusLabel() {
  return 'Session ended'
}
export function internalReason() {
  return 'diagnostic detail'
}
export function notify(toast: { show: (kind: string, message: string) => void; error: (message: string) => void }) {
  toast.show('info', 'New version available')
  toast.error("Couldn't load settings")
}
`,
      },
      { total: 0, files: {} },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('components/menu.ts: 7 hard-coded strings (baseline 0)')
    expect(result.out).toContain('[prop:label] Restart session')
    expect(result.out).toContain('[var:KIND_LABEL.error] Error')
    expect(result.out).toContain('[return:statusLabel] Session ended')
    expect(result.out).toContain("[arg:toast.error] Couldn't load settings")
    expect(result.out).not.toContain('diagnostic detail')
  })

  it('counts rendered template/conditional copy but not class names', () => {
    const { root, baseline } = fixture(
      {
        'components/Expr.tsx': `export function Expr({ on }: { on: boolean }) {
  const statusText = on ? 'Resuming…' : 'Live'
  return (
    <div className={\`row \${on ? 'active' : ''}\`}>
      <span title={\`Permission mode: \${on ? 'on' : 'off'} · click\`}>{statusText}</span>
      <button aria-label={on ? 'Turn off' : 'Turn on'}>{'Nothing here'}</button>
      <input placeholder={'{"field": "value"}'} />
    </div>
  )
}
`,
      },
      { total: 0, files: {} },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('components/Expr.tsx: 6 hard-coded strings (baseline 0)')
    expect(result.out).toContain('[var:statusText] Resuming…')
    expect(result.out).toContain('[attr:title] Permission mode:')
    expect(result.out).toContain('[attr:aria-label] Turn off')
    expect(result.out).toContain('[child] Nothing here')
    expect(result.out).not.toContain('active')
  })

  it('counts default props and lower-case message/body/text properties', () => {
    const { root, baseline } = fixture(
      {
        'components/Dialog.tsx': `export function Dialog({ cancelLabel = 'Cancel', side = 'top' }: { cancelLabel?: string; side?: string }) {
  return <div />
}
export const empty = { message: 'No results', body: 'Try another search', text: 'Details' }
`,
      },
      { total: 0, files: {} },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('[default:cancelLabel] Cancel')
    expect(result.out).toContain('[prop:message] No results')
    expect(result.out).toContain('[prop:body] Try another search')
    expect(result.out).toContain('[prop:text] Details')
    expect(result.out).not.toContain('top')
  })

  it('does not count label maps that hold dictionary keys', () => {
    const { root, baseline } = fixture(
      {
        'components/keys.ts': `export const TRANSCRIPT_LABELS: Record<string, string> = {
  ready: 'transcript.ready',
  failed: 'transcript.failed',
}
`,
      },
      { total: 0, files: {} },
    )
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('ignores .ts tests, declarations and test utilities', () => {
    const { root, baseline } = fixture(
      {
        'components/Row.test.ts': `export const row = { label: 'Test copy' }`,
        'components/types.d.ts': `export declare const label: 'Declared copy'`,
        'test-utils/fixture.ts': `export const label = 'Fixture copy'`,
        'test/data.ts': `export const label = 'Fixture copy'`,
      },
      { total: 0, files: {} },
    )
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('ignores test files and the i18n runtime directory', () => {
    const { root, baseline } = fixture(
      {
        'components/Row.test.tsx': `it('renders', () => { render(<h4>English assertion</h4>) })`,
        'i18n/LocaleProvider.tsx': `export const P = () => <span>Runtime</span>`,
      },
      { total: 0, files: {} },
    )
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('rejects a component that imports the dictionary tables directly', () => {
    const { root, baseline } = fixture(
      {
        'components/Cheat.tsx': `import { DICTIONARIES } from '../../shared/i18n/dictionaries'\nexport const C = () => <p>{DICTIONARIES.en.settings['language.title']}</p>\n`,
      },
      { total: 0, files: {} },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('components must use useT')
  })

  it('rejects the ambient translator outside the above-provider boundary', () => {
    const { root, baseline } = fixture(
      {
        'components/Cheat.tsx': `import { tt } from '../i18n/ambient'\nexport const C = () => <p>{tt('common', 'crash.title')}</p>\n`,
      },
      { total: 0, files: {} },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('../i18n/ambient')
    expect(result.out).toContain('only for surfaces above LocaleProvider')
  })

  it('allows the root crash boundary to use the ambient translator', () => {
    const { root, baseline } = fixture(
      {
        'error-capture-boundary.tsx': `import { tt } from './i18n/ambient'\nexport const C = () => <p>{tt('common', 'crash.title')}</p>\n`,
      },
      { total: 0, files: {} },
    )
    expect(run(['--root', root, '--baseline', baseline]).status).toBe(0)
  })

  it('applies the dictionary-import rule to .ts modules too', () => {
    const { root, baseline } = fixture(
      {
        'utils/cheat.ts': `import { DICTIONARIES } from '../shared/i18n/dictionaries'\nexport const text = DICTIONARIES.en.common['x']\n`,
      },
      { total: 0, files: {} },
    )
    const result = run(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.out).toContain('components must use useT')
  })

  it('reports a missing baseline instead of silently passing', () => {
    const { root } = fixture({ 'components/Row.tsx': clean })
    const result = run(['--root', root, '--baseline', join(root, 'nope.json')])
    expect(result.status).toBe(2)
    expect(result.out).toContain('baseline not found')
  })
})
