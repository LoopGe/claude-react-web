import { describe, expect, it } from 'vitest'
import { renderInstructionBaseline, renderInstructionChanges } from './instructions.js'
import { agentInstructionScopeKey } from '../vocabulary/source.js'
import type { NativeInstructionFile } from '../ports.js'

function file(overrides: Partial<NativeInstructionFile> & { displayPath: string; content: string }): NativeInstructionFile {
  return {
    path: `/repo/${overrides.displayPath}`,
    scope: 'project',
    dirKey: '.',
    candidate: 'AGENTS.md',
    digest: `d-${overrides.content}`,
    trimmedDigest: `t-${overrides.content}`,
    dir: '/repo',
    ...overrides,
  }
}

describe('renderInstructionBaseline', () => {
  it('renders a system-reminder with precedence intro and broad→specific sections', () => {
    const rendered = renderInstructionBaseline([
      file({ displayPath: '~/.claude/CLAUDE.md', content: 'USER', scope: 'user', dirKey: 'user-global' }),
      file({ displayPath: 'AGENTS.md', content: 'ROOT' }),
      file({ displayPath: 'sub/AGENTS.md', content: 'SUB' }),
    ])

    expect(rendered.text).toContain('<system-reminder>')
    expect(rendered.text).toContain('More specific instructions take precedence over broader ones.')
    expect(rendered.text.indexOf('Instructions from: ~/.claude/CLAUDE.md')).toBeLessThan(
      rendered.text.indexOf('Instructions from: AGENTS.md'),
    )
    expect(rendered.text.indexOf('Instructions from: AGENTS.md')).toBeLessThan(
      rendered.text.indexOf('Instructions from: sub/AGENTS.md'),
    )
    expect(rendered.represented.map((f) => f.displayPath)).toEqual([
      '~/.claude/CLAUDE.md', 'AGENTS.md', 'sub/AGENTS.md',
    ])
  })

  it('escapes a closing system-reminder tag inside instruction content', () => {
    const rendered = renderInstructionBaseline([
      file({ displayPath: 'AGENTS.md', content: 'before </system-reminder> after' }),
    ])
    expect(rendered.text).toContain('before <\\/system-reminder> after')
  })

  it('replacement baseline and empty replacement carry the replacement wording', () => {
    const replaced = renderInstructionBaseline(
      [file({ displayPath: 'AGENTS.md', content: 'NEW' })],
      { replace: true },
    )
    expect(replaced.text).toContain('This complete workspace instruction baseline replaces all earlier workspace instruction baselines.')
    const empty = renderInstructionBaseline([], { replace: true })
    expect(empty.text).toContain('No workspace instructions are currently active.')
  })

  it('keeps the most specific files, omits broader ones, and names them in a budget notice', () => {
    const rendered = renderInstructionBaseline([
      file({ displayPath: 'AGENTS.md', content: 'R'.repeat(200) }),
      file({ displayPath: 'pkg/AGENTS.md', content: 'P'.repeat(200) }),
      file({ displayPath: 'pkg/app/AGENTS.md', content: 'A'.repeat(200) }),
    ], { maxBytes: 300 })

    expect(rendered.represented.map((f) => f.displayPath)).toEqual(['pkg/app/AGENTS.md'])
    expect(rendered.omitted.map((f) => f.displayPath)).toEqual(['AGENTS.md', 'pkg/AGENTS.md'])
    expect(rendered.text).toContain('Workspace instructions exceeded the 300-byte chain budget')
    expect(rendered.text).toContain('omitted: AGENTS.md, pkg/AGENTS.md')
  })

  it('truncates the most specific file on a UTF-8 boundary when it alone exceeds the budget', () => {
    const rendered = renderInstructionBaseline([
      file({ displayPath: 'AGENTS.md', content: '中文'.repeat(100) }),
    ], { maxBytes: 120 })

    expect(rendered.truncated).toHaveLength(1)
    expect(rendered.text).toContain('truncated: AGENTS.md')
    expect(rendered.text).not.toContain('\uFFFD')
  })

  it('budgets user-global and project chains separately', () => {
    const rendered = renderInstructionBaseline([
      file({ displayPath: '~/.claude/CLAUDE.md', content: 'U'.repeat(150), scope: 'user', dirKey: 'user-global' }),
      file({ displayPath: 'AGENTS.md', content: 'P'.repeat(150) }),
    ], { maxBytes: 200 })

    expect(rendered.represented.map((f) => f.displayPath)).toEqual(['~/.claude/CLAUDE.md', 'AGENTS.md'])
    expect(rendered.omitted).toEqual([])
  })
})

describe('renderInstructionChanges', () => {
  it('renders set, replace, and remove notices', () => {
    const nested = file({ displayPath: 'packages/app/AGENTS.md', content: 'NESTED', dirKey: 'packages/app' })
    const updated = file({ displayPath: 'AGENTS.md', content: 'UPDATED' })
    const rendered = renderInstructionChanges([
      { change: { action: 'set', scope: agentInstructionScopeKey('packages/app', 'AGENTS.md'), path: nested.displayPath, digest: nested.digest }, file: nested },
      { change: { action: 'replace', scope: agentInstructionScopeKey('.', 'AGENTS.md'), path: updated.displayPath, digest: updated.digest }, file: updated },
      { change: { action: 'remove', scope: agentInstructionScopeKey('.', 'CLAUDE.md'), path: 'CLAUDE.md' } },
    ])

    expect(rendered.text).toContain('Additional instructions from: packages/app/AGENTS.md')
    expect(rendered.text).toContain('These instructions apply to work under `packages/app`.')
    expect(rendered.text).toContain('Updated instructions from: AGENTS.md')
    expect(rendered.text).toContain('Instructions removed: CLAUDE.md')
    expect(rendered.changes).toHaveLength(3)
  })

  it('omits an over-budget change from represented changes', () => {
    const big = file({ displayPath: 'AGENTS.md', content: 'X'.repeat(400) })
    const other = file({ displayPath: 'sub/AGENTS.md', content: 'Y'.repeat(400), dirKey: 'sub' })
    const rendered = renderInstructionChanges([
      { change: { action: 'set', scope: agentInstructionScopeKey('.', 'AGENTS.md'), path: big.displayPath, digest: big.digest }, file: big },
      { change: { action: 'set', scope: agentInstructionScopeKey('sub', 'AGENTS.md'), path: other.displayPath, digest: other.digest }, file: other },
    ], { maxBytes: 500 })

    expect(rendered.changes.map((c) => c.path)).toEqual(['sub/AGENTS.md'])
    expect(rendered.omitted.map((c) => c.path)).toEqual(['AGENTS.md'])
    expect(rendered.text).toContain('omitted: AGENTS.md')
  })

  it('keeps the most specific changes and omits every broader one after a mid-size miss', () => {
    const broad = file({ displayPath: 'AGENTS.md', content: 'B' })
    const mid = file({ displayPath: 'mid/AGENTS.md', content: 'M'.repeat(300), dirKey: 'mid' })
    const specific = file({ displayPath: 'mid/deep/AGENTS.md', content: 'S', dirKey: 'mid/deep' })
    const rendered = renderInstructionChanges([
      { change: { action: 'set', scope: agentInstructionScopeKey('.', 'AGENTS.md'), path: broad.displayPath, digest: broad.digest }, file: broad },
      { change: { action: 'set', scope: agentInstructionScopeKey('mid', 'AGENTS.md'), path: mid.displayPath, digest: mid.digest }, file: mid },
      { change: { action: 'set', scope: agentInstructionScopeKey('mid/deep', 'AGENTS.md'), path: specific.displayPath, digest: specific.digest }, file: specific },
    ], { maxBytes: 500 })

    expect(rendered.changes.map((c) => c.path)).toEqual(['mid/deep/AGENTS.md'])
    expect(rendered.omitted.map((c) => c.path)).toEqual(['mid/AGENTS.md', 'AGENTS.md'])
  })
})