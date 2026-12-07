import { describe, expect, it } from 'vitest'
import { parseSkillContent } from './skill-frontmatter'

describe('parseSkillContent', () => {
  it('folds a plain multi-line description into the preview table value', () => {
    const parsed = parseSkillContent([
      '---',
      'name: vercel-composition-patterns',
      'description:',
      '  React composition patterns that scale. Use when refactoring components',
      '  with boolean prop proliferation.',
      '---',
      '',
      '# Body',
    ].join('\n'))

    expect(parsed.parseError).toBeUndefined()
    expect(parsed.frontmatter.description).toBe(
      'React composition patterns that scale. Use when refactoring components with boolean prop proliferation.',
    )
    expect(parsed.body).toBe('# Body')
  })

  it('reads `>` folded and `|` literal block scalars', () => {
    const folded = parseSkillContent('---\nname: demo\ndescription: >-\n  one\n  two\n---\nBody\n')
    expect(folded.frontmatter.description).toBe('one two')
    const literal = parseSkillContent('---\nname: demo\ndescription: |\n  one\n  two\n---\nBody\n')
    expect(literal.frontmatter.description).toBe('one\ntwo')
  })

  it('keeps nested mapping rows flattened (historical preview display)', () => {
    const parsed = parseSkillContent([
      '---',
      'name: demo',
      'metadata:',
      '  author: vercel',
      '  version: 1.0.0',
      '---',
      '',
    ].join('\n'))

    expect(parsed.frontmatter).toEqual({
      name: 'demo',
      metadata: '',
      author: 'vercel',
      version: '1.0.0',
    })
  })

  it('still reports structural failures', () => {
    expect(parseSkillContent('no frontmatter').parseError).toBe('Content does not start with YAML frontmatter (---)')
    expect(parseSkillContent('---\nname: demo\n').parseError).toBe('Missing closing --- for frontmatter')
  })
})