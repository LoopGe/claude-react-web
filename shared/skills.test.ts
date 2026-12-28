import { describe, expect, it } from 'vitest'
import {
  CANONICAL_SKILL_NAME,
  isProjectSkillScope,
  isSlashInvocation,
  slashInvocationName,
  isUserSkillScope,
  isWritableSkillScope,
  matchSearchHit,
  parseFrontmatterLines,
  parseOwnerRepo,
  parseSkillFrontmatter,
  policyToDynamicSkillOverrides,
  policyToInitialSkillsOption,
  projectRootOfSkill,
  resolveEffectiveSkillPolicy,
  skillScopePrecedence,
  WRITABLE_SKILL_SCOPES,
  type SessionSkillOverride,
} from './skills.js'

describe('resolveEffectiveSkillPolicy', () => {
  it('inherits the global default mode when no override is present', () => {
    expect(resolveEffectiveSkillPolicy(undefined, 'default', [])).toEqual({
      mode: 'default',
      allowlist: [],
    })
  })

  it('inherits the global all mode', () => {
    expect(resolveEffectiveSkillPolicy({ kind: 'inherit' }, 'all', ['a', 'b'])).toEqual({
      mode: 'all',
      allowlist: ['a', 'b'],
    })
  })

  it('inherits the global allowlist mode', () => {
    expect(
      resolveEffectiveSkillPolicy({ kind: 'inherit' }, 'allowlist', ['scout', 'gardener']),
    ).toEqual({ mode: 'allowlist', allowlist: ['scout', 'gardener'] })
  })

  it('returns disabled when the session pinned disabled regardless of global', () => {
    for (const global of ['default', 'all', 'allowlist'] as const) {
      expect(resolveEffectiveSkillPolicy({ kind: 'disabled' }, global, ['x'])).toEqual({
        mode: 'disabled',
        allowlist: [],
      })
    }
  })

  it('returns the session-pinned mode and allowlist when overridden', () => {
    const override: SessionSkillOverride = {
      kind: 'mode',
      mode: 'allowlist',
      allowlist: ['only-this-one'],
    }
    expect(resolveEffectiveSkillPolicy(override, 'all', ['ignored'])).toEqual({
      mode: 'allowlist',
      allowlist: ['only-this-one'],
    })
  })

  it('clones the allowlist arrays so callers cannot mutate config state', () => {
    const globalAllowlist = ['shared']
    const r1 = resolveEffectiveSkillPolicy({ kind: 'inherit' }, 'allowlist', globalAllowlist)
    r1.allowlist.push('mutated')
    expect(globalAllowlist).toEqual(['shared'])

    const sessionList = ['only']
    const r2 = resolveEffectiveSkillPolicy(
      { kind: 'mode', mode: 'allowlist', allowlist: sessionList },
      'default',
      [],
    )
    r2.allowlist.push('mutated')
    expect(sessionList).toEqual(['only'])
  })

  it('falls back to an empty allowlist when override.allowlist is undefined', () => {
    expect(
      resolveEffectiveSkillPolicy({ kind: 'mode', mode: 'allowlist' }, 'all', ['ignored']),
    ).toEqual({ mode: 'allowlist', allowlist: [] })
  })
})

describe('policyToInitialSkillsOption', () => {
  it("returns 'all' when mode is 'all'", () => {
    expect(policyToInitialSkillsOption({ mode: 'all', allowlist: [] })).toBe('all')
  })

  it('returns the allowlist array (cloned) when mode is allowlist', () => {
    const list = ['a', 'b']
    const out = policyToInitialSkillsOption({ mode: 'allowlist', allowlist: list })
    expect(out).toEqual(['a', 'b'])
    ;(out as string[]).push('c')
    expect(list).toEqual(['a', 'b'])
  })

  it('returns an empty array when mode is disabled (no skills loaded at spawn)', () => {
    expect(policyToInitialSkillsOption({ mode: 'disabled', allowlist: [] })).toEqual([])
  })

  it("returns undefined for 'default' so the SDK picks its own behavior", () => {
    expect(policyToInitialSkillsOption({ mode: 'default', allowlist: [] })).toBeUndefined()
  })
})

describe('policyToDynamicSkillOverrides', () => {
  const available = ['scout', 'gardener', 'librarian']

  it("returns undefined for 'default' so the flag layer can be cleared", () => {
    expect(
      policyToDynamicSkillOverrides({ mode: 'default', allowlist: [] }, available),
    ).toBeUndefined()
  })

  it("flips every available skill to 'on' for 'all'", () => {
    expect(policyToDynamicSkillOverrides({ mode: 'all', allowlist: [] }, available)).toEqual({
      scout: 'on',
      gardener: 'on',
      librarian: 'on',
    })
  })

  it("flips every available skill to 'off' for 'disabled'", () => {
    expect(
      policyToDynamicSkillOverrides({ mode: 'disabled', allowlist: [] }, available),
    ).toEqual({ scout: 'off', gardener: 'off', librarian: 'off' })
  })

  it('flips listed allowlist entries on and the rest off', () => {
    expect(
      policyToDynamicSkillOverrides(
        { mode: 'allowlist', allowlist: ['scout', 'librarian'] },
        available,
      ),
    ).toEqual({ scout: 'on', gardener: 'off', librarian: 'on' })
  })

  it('handles allowlist entries that are not present in the available set', () => {
    expect(
      policyToDynamicSkillOverrides(
        { mode: 'allowlist', allowlist: ['ghost'] },
        available,
      ),
    ).toEqual({ scout: 'off', gardener: 'off', librarian: 'off' })
  })
})

describe('parseOwnerRepo', () => {
  it('accepts owner/repo shorthand', () => {
    expect(parseOwnerRepo('vercel-labs/agent-skills')).toEqual({ owner: 'vercel-labs', repo: 'agent-skills' })
  })
  it('accepts a github.com URL and strips .git', () => {
    expect(parseOwnerRepo('https://github.com/vercel-labs/agent-skills.git')).toEqual({ owner: 'vercel-labs', repo: 'agent-skills' })
  })
  it('rejects non-github hosts and bare words', () => {
    expect(parseOwnerRepo('https://gitlab.com/a/b')).toBeNull()
    expect(parseOwnerRepo('react')).toBeNull()
    expect(parseOwnerRepo('a/b/c')).toBeNull()
  })
})

describe('matchSearchHit', () => {
  const skills = [
    { name: 'pdf', description: '', relativePath: 'skills/pdf' },
    { name: 'docx', description: '', relativePath: 'skills/docx' },
    { name: 'pdf', description: '', relativePath: 'other/pdf' },
  ]
  it('prefers basename(relativePath) === skillId', () => {
    const r = matchSearchHit(skills, { skillId: 'docx', name: 'pdf' })
    expect(r.skill?.relativePath).toBe('skills/docx')
    expect(r.matchCount).toBe(1)
  })
  it('falls back to discovered name when skillId misses', () => {
    const r = matchSearchHit([{ name: 'pdf', description: '', relativePath: 'skills/pdf' }], { skillId: 'nope', name: 'pdf' })
    expect(r.skill?.relativePath).toBe('skills/pdf')
    expect(r.matchCount).toBe(1)
  })
  it('returns zero matches when neither skillId nor name matches', () => {
    const r = matchSearchHit(skills, { skillId: 'zzz', name: 'yyy' })
    expect(r.skill).toBeNull()
    expect(r.matchCount).toBe(0)
  })
  it('reports matchCount above 1 when several dirs share a basename', () => {
    const r = matchSearchHit(skills, { skillId: 'pdf', name: 'pdf' })
    expect(r.matchCount).toBe(2)
    expect(r.skill?.relativePath).toBe('skills/pdf')  // first in order
  })
})

describe('scope level helpers', () => {
  it('classifies the four writable scopes by level', () => {
    expect(isProjectSkillScope('project')).toBe(true)
    expect(isProjectSkillScope('agents-project')).toBe(true)
    expect(isProjectSkillScope('user')).toBe(false)
    expect(isProjectSkillScope('agents-user')).toBe(false)
    expect(isProjectSkillScope('plugin')).toBe(false)
    expect(isUserSkillScope('user')).toBe(true)
    expect(isUserSkillScope('agents-user')).toBe(true)
    expect(isUserSkillScope('project')).toBe(false)
    expect(isUserSkillScope('agents-project')).toBe(false)
    expect(isUserSkillScope('plugin')).toBe(false)
  })

  it('exposes the writable scope set as one shared enumeration', () => {
    expect([...WRITABLE_SKILL_SCOPES]).toEqual(['user', 'project', 'agents-user', 'agents-project'])
  })

  it('ranks same-name resolution: project .claude > project .agents > user .claude > user .agents > plugin', () => {
    expect(skillScopePrecedence('project')).toBeGreaterThan(skillScopePrecedence('agents-project'))
    expect(skillScopePrecedence('agents-project')).toBeGreaterThan(skillScopePrecedence('user'))
    expect(skillScopePrecedence('user')).toBeGreaterThan(skillScopePrecedence('agents-user'))
    expect(skillScopePrecedence('agents-user')).toBeGreaterThan(skillScopePrecedence('plugin'))
  })

  it('isWritableSkillScope accepts exactly the enumeration and rejects plugin/unknown', () => {
    for (const scope of WRITABLE_SKILL_SCOPES) expect(isWritableSkillScope(scope)).toBe(true)
    expect(isWritableSkillScope('plugin')).toBe(false)
    expect(isWritableSkillScope('nope')).toBe(false)
    expect(isWritableSkillScope(undefined)).toBe(false)
  })

})

describe('projectRootOfSkill', () => {
  it('strips the .claude/skills tail from a project skill path', () => {
    expect(projectRootOfSkill({ scope: 'project', path: '/work/proj/.claude/skills/find-skills/SKILL.md' })).toBe('/work/proj')
  })

  it('handles Windows backslash paths', () => {
    expect(projectRootOfSkill({ scope: 'project', path: 'C:\\proj\\.claude\\skills\\demo\\SKILL.md' })).toBe('C:\\proj')
  })

  it('returns null for user scope and for paths outside a skills root', () => {
    expect(projectRootOfSkill({ scope: 'user', path: '/home/u/.claude/skills/demo/SKILL.md' })).toBeNull()
    expect(projectRootOfSkill({ scope: 'project', path: '/elsewhere/SKILL.md' })).toBeNull()
  })

  it('strips the .agents/skills tail from an agents-project skill path', () => {
    expect(projectRootOfSkill({ scope: 'agents-project', path: '/work/proj/.agents/skills/demo/SKILL.md' })).toBe('/work/proj')
    expect(projectRootOfSkill({ scope: 'agents-project', path: 'C:\\proj\\.agents\\skills\\demo\\SKILL.md' })).toBe('C:\\proj')
  })

  it('returns null for agents-user scope', () => {
    expect(projectRootOfSkill({ scope: 'agents-user', path: '/home/u/.agents/skills/demo/SKILL.md' })).toBeNull()
  })
})

describe('CANONICAL_SKILL_NAME', () => {
  it.each(['demo', 'my.skill', 'a-b_c', 'plugin:skill', 'superpowers:brainstorming', 'plugin:frontend:component', 'a:b:c', 'demo:--', 'demo:----', 'demo:-bad', 'demo:--:--'])('accepts %s', (n) => {
    expect(CANONICAL_SKILL_NAME.test(n)).toBe(true)
  })
  it.each(['plugin:', ':skill', 'a::b', '-bad', '', 'demo:a b', 'demo:--:', 'demo: '])('rejects %s', (n) => {
    expect(CANONICAL_SKILL_NAME.test(n)).toBe(false)
  })
  // Raw CJK command/agent names (CLI command parity): composed segments accept
  // Unicode letters/digits, so a raw CJK segment lists AND invocates.
  it.each(['demo:中文命令', 'demo:前端:组件', 'demo:审查员', 'parity:中文命令', 'demo:组件2', 'demo:测试命令'])('accepts raw CJK composed name %s', (n) => {
    expect(CANONICAL_SKILL_NAME.test(n)).toBe(true)
  })
  // The FIRST segment stays ASCII-led (the plugin prefix); a bare CJK name and
  // a spaced CJK segment still reject — the widening adds letters/digits only.
  it.each(['中文命令', 'demo:中文 命令', 'demo:中文:命令 ', '中文:命令'])('rejects %s', (n) => {
    expect(CANONICAL_SKILL_NAME.test(n)).toBe(false)
  })
})

// The steering gate's recognizer: grammar-only (no catalog lookup), the same
// shape the provider's turn-start interception matches.
describe('isSlashInvocation', () => {
  it.each([
    '/compact',
    '/compact keep API decisions',
    '/COMPACT Keep X',
    '/demo:中文 args',
    '/a',
    '/compact\nmore lines',
    '/unknown-name whatever',
  ])('recognizes %s', (text) => {
    expect(isSlashInvocation(text)).toBe(true)
  })

  it.each([
    'plain prose',
    ' /compact', // leading space — the turn-start grammar anchors at ^/
    '/usr/local/bin', // a path: the second / is outside the name grammar
    '/中文命令', // ASCII-led first segment, same as the name validator
    '/',
    '',
  ])('does not recognize %s', (text) => {
    expect(isSlashInvocation(text)).toBe(false)
  })
})

describe('slashInvocationName', () => {
  it('extracts the authored name and keeps its case', () => {
    expect(slashInvocationName('/create-plugin make a demo')).toBe('create-plugin')
    expect(slashInvocationName('/Create-Plugin')).toBe('Create-Plugin')
    expect(slashInvocationName('/plugin:sub args')).toBe('plugin:sub')
    expect(slashInvocationName('/compact\nmore')).toBe('compact')
  })

  it('returns null for non-invocations', () => {
    expect(slashInvocationName('plain text')).toBeNull()
    expect(slashInvocationName(' /create-plugin')).toBeNull()
    expect(slashInvocationName('/')).toBeNull()
  })
})

// The hand-rolled frontmatter grammar must still accept valid YAML scalar
// shapes: the Vercel skill pack ships descriptions as an indented plain
// multi-line scalar, and block scalars are common elsewhere. A line-based
// `key: value` reader saw those as an empty description and marked the skill
// invalid (dropped from the catalog entirely).
describe('parseSkillFrontmatter — YAML scalar shapes', () => {
  it('folds a plain multi-line description (indented continuation lines)', () => {
    const parsed = parseSkillFrontmatter([
      '---',
      'name: vercel-composition-patterns',
      'description:',
      '  React composition patterns that scale. Use when refactoring components',
      '  with boolean prop proliferation.',
      'license: MIT',
      'metadata:',
      '  author: vercel',
      "  version: '1.0.0'",
      '---',
      '',
    ].join('\n'))

    expect(parsed.errors).toEqual([])
    expect(parsed.description).toBe(
      'React composition patterns that scale. Use when refactoring components with boolean prop proliferation.',
    )
  })

  it('keeps a plain scalar that starts inline and continues on indented lines', () => {
    const parsed = parseSkillFrontmatter('---\nname: demo\ndescription: Starts here\n  and continues\n---\n')
    expect(parsed.description).toBe('Starts here and continues')
  })

  it('folds `>` block scalars and keeps `|` line breaks', () => {
    const folded = parseSkillFrontmatter('---\nname: demo\ndescription: >-\n  one\n  two\n---\n')
    expect(folded.description).toBe('one two')
    const literal = parseSkillFrontmatter('---\nname: demo\ndescription: |\n  one\n  two\n---\n')
    expect(literal.description).toBe('one\ntwo')
  })

  it('turns a blank line inside a scalar into a paragraph break', () => {
    const parsed = parseSkillFrontmatter('---\nname: demo\ndescription: |-\n  first\n\n  second\n---\n')
    expect(parsed.description).toBe('first\n\nsecond')
  })

  it('still parses single-line values and strips surrounding quotes', () => {
    const parsed = parseSkillFrontmatter("---\nname: demo\ndescription: 'Demo skill'\n---\n")
    expect(parsed.description).toBe('Demo skill')
  })

  it('flattens nested mapping entries to bare keys (preview-table display)', () => {
    expect(
      parseFrontmatterLines(['name: demo', 'metadata:', '  author: vercel', '  version: 1.0.0']),
    ).toEqual([
      { key: 'name', value: 'demo' },
      { key: 'metadata', value: '' },
      { key: 'author', value: 'vercel' },
      { key: 'version', value: '1.0.0' },
    ])
  })

  it('skips comment lines around nested mapping entries', () => {
    expect(
      parseFrontmatterLines(['metadata:', '  # owners', '  author: vercel']),
    ).toEqual([
      { key: 'metadata', value: '' },
      { key: 'author', value: 'vercel' },
    ])
  })

  it('treats a trailing comment on the key line as an empty value', () => {
    expect(
      parseFrontmatterLines(['metadata: # owners', '  author: vercel']),
    ).toEqual([
      { key: 'metadata', value: '' },
      { key: 'author', value: 'vercel' },
    ])
    expect(
      parseSkillFrontmatter('---\nname: demo\ndescription: # why\n  Real text\n---\n').description,
    ).toBe('Real text')
  })

  it('keeps every blank line of a paragraph break and skips comments in plain blocks', () => {
    expect(
      parseSkillFrontmatter('---\nname: demo\ndescription: >-\n  one\n\n\n  two\n---\n').description,
    ).toBe('one\n\ntwo')
    expect(
      parseSkillFrontmatter('---\nname: demo\ndescription:\n  real text\n  # a note\n---\n').description,
    ).toBe('real text')
  })

  it('recognizes a block-scalar header with a trailing comment', () => {
    expect(
      parseSkillFrontmatter('---\nname: demo\ndescription: > # folded\n  one\n  two\n---\n').description,
    ).toBe('one two')
    expect(
      parseSkillFrontmatter('---\nname: demo\ndescription: | # literal\n  one\n  two\n---\n').description,
    ).toBe('one\ntwo')
  })

  it('keeps quote stripping when a single-line value is followed only by comments', () => {
    const parsed = parseSkillFrontmatter("---\nname: 'demo'\ndescription: \"Demo skill\"\n  # note\n---\n")
    expect(parsed.errors).toEqual([])
    expect(parsed.name).toBe('demo')
    expect(parsed.description).toBe('Demo skill')
  })
})
