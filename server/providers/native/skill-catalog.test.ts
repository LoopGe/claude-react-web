import { describe, expect, it } from 'vitest'
import {
  digestSkillCatalog,
  foldVisibleSkillCatalog,
  reconcileSkillCatalog,
} from './skill-catalog.js'
import type { NativeSkillCatalogData } from './skills.js'
import { createUserMessage, type RequestMessage, type UserMessage } from './vocabulary/message.js'
import type { SkillCatalogEntry, SkillCatalogSource } from './vocabulary/source.js'

function catalogOf(
  entries: readonly SkillCatalogEntry[],
  incomplete = false,
): NativeSkillCatalogData {
  return {
    entries: entries.map((entry) => ({ ...entry })),
    lines: entries.map(({ name, description }) => description ? `- ${name}: ${description}` : `- ${name}`),
    incomplete,
  }
}

function catalogSourceOf(message: RequestMessage): SkillCatalogSource {
  expect(message.role).toBe('user')
  const source = (message as UserMessage).source
  if (source.kind !== 'skill-catalog') throw new Error(`expected a skill-catalog message, got ${source.kind}`)
  return source
}

function textOf(message: RequestMessage): string {
  return message.content
    .map((block) => block.type === 'text' ? block.text : '')
    .join('')
}

describe('foldVisibleSkillCatalog', () => {
  it('returns null when no skill-catalog message exists', () => {
    expect(foldVisibleSkillCatalog([])).toBeNull()
    const plain = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const instructions = createUserMessage({
      content: [{ type: 'text', text: 'rules' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
    })
    expect(foldVisibleSkillCatalog([instructions, plain])).toBeNull()
  })

  it('folds the latest skill-catalog message and ignores malformed entries', () => {
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        entries: [{ name: 'old', description: 'old skill' }],
      },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        update: true,
        incomplete: true,
        entries: [
          { name: 'demo', description: 'Demo skill' },
          null,
          { name: 'bad-type', description: 42 },
          { name: 'name-only', description: '' },
        ] as unknown as SkillCatalogEntry[],
      },
    })
    expect(foldVisibleSkillCatalog([first, second])).toEqual({
      entries: [
        { name: 'demo', description: 'Demo skill' },
        { name: 'name-only', description: '' },
      ],
      incomplete: true,
    })
  })
})

describe('digestSkillCatalog', () => {
  it('is stable and distinguishes entries and the incomplete flag', () => {
    const entries: SkillCatalogEntry[] = [
      { name: 'alpha', description: 'Alpha' },
      { name: 'beta', description: '' },
    ]
    expect(digestSkillCatalog(entries, false)).toBe(digestSkillCatalog([...entries], false))
    expect(digestSkillCatalog(entries, false)).not.toBe(digestSkillCatalog(entries, true))
    expect(digestSkillCatalog(entries, false)).not.toBe(
      digestSkillCatalog([{ name: 'alpha', description: 'Changed' }, ...entries.slice(1)], false),
    )
    expect(digestSkillCatalog(entries, false)).not.toBe(
      digestSkillCatalog([{ name: 'alpha', description: 'Alpha' }], false),
    )
  })
})

describe('reconcileSkillCatalog', () => {
  it('publishes nothing for an empty complete catalog with no visible predecessor', () => {
    expect(reconcileSkillCatalog(catalogOf([]), [])).toBeNull()
  })

  it('publishes an initial catalog once, then reconciles to nothing while unchanged', () => {
    const history: RequestMessage[] = []
    const entries = [{ name: 'demo', description: 'Demo skill' }]
    const first = reconcileSkillCatalog(catalogOf(entries), history)
    expect(first).not.toBeNull()
    const source = catalogSourceOf(first!)
    expect(source).toMatchObject({
      kind: 'skill-catalog',
      form: 'catalog',
      entries: [{ name: 'demo', description: 'Demo skill' }],
    })
    expect(source.update).toBeUndefined()
    expect(source.incomplete).toBeUndefined()
    expect(textOf(first!)).toContain('A skill is a reusable set of task-specific instructions.')
    expect(textOf(first!)).toContain('<available_skills>\n- demo: Demo skill\n</available_skills>')

    history.push(first!)
    expect(reconcileSkillCatalog(catalogOf(entries), history)).toBeNull()
  })

  it('publishes a replacement when entries change', () => {
    const history: RequestMessage[] = []
    const first = reconcileSkillCatalog(catalogOf([{ name: 'demo', description: 'v1' }]), history)!
    history.push(first)

    const update = reconcileSkillCatalog(catalogOf([{ name: 'demo', description: 'v2' }]), history)
    expect(update).not.toBeNull()
    const source = catalogSourceOf(update!)
    expect(source.update).toBe(true)
    expect(source.entries).toEqual([{ name: 'demo', description: 'v2' }])
    expect(textOf(update!)).toContain('This catalog of currently available skills replaces every earlier available-skills list in this session:')
    expect(textOf(update!)).toContain('- demo: v2')

    history.push(update!)
    expect(reconcileSkillCatalog(catalogOf([{ name: 'demo', description: 'v2' }]), history)).toBeNull()
  })

  it('publishes a replacement when completeness flips, including the notice', () => {
    const history: RequestMessage[] = []
    const entries = [{ name: 'demo', description: 'Demo skill' }]
    history.push(reconcileSkillCatalog(catalogOf(entries, false), history)!)

    const degraded = reconcileSkillCatalog(catalogOf(entries, true), history)
    expect(degraded).not.toBeNull()
    const degradedSource = catalogSourceOf(degraded!)
    expect(degradedSource.update).toBe(true)
    expect(degradedSource.incomplete).toBe(true)
    expect(textOf(degraded!)).toContain('Some skills could not be checked.')
    history.push(degraded!)

    const recovered = reconcileSkillCatalog(catalogOf(entries, false), history)
    expect(recovered).not.toBeNull()
    const recoveredSource = catalogSourceOf(recovered!)
    expect(recoveredSource.update).toBe(true)
    expect(recoveredSource.incomplete).toBeUndefined()
    expect(textOf(recovered!)).not.toContain('Some skills could not be checked.')
  })

  it('publishes an explicit retirement when a visible catalog empties, then stays quiet', () => {
    const history: RequestMessage[] = []
    history.push(reconcileSkillCatalog(catalogOf([{ name: 'demo', description: 'Demo skill' }]), history)!)

    const retired = reconcileSkillCatalog(catalogOf([]), history)
    expect(retired).not.toBeNull()
    const source = catalogSourceOf(retired!)
    expect(source.update).toBe(true)
    expect(source.entries).toEqual([])
    expect(textOf(retired!)).toContain('No skills are currently available in this session.')
    history.push(retired!)

    expect(reconcileSkillCatalog(catalogOf([]), history)).toBeNull()
  })

  it('publishes an empty incomplete initial catalog, then a replacement once skills appear', () => {
    const history: RequestMessage[] = []
    const initial = reconcileSkillCatalog(catalogOf([], true), history)
    expect(initial).not.toBeNull()
    const source = catalogSourceOf(initial!)
    expect(source.update).toBeUndefined()
    expect(source.incomplete).toBe(true)
    expect(textOf(initial!)).toContain('No skills could be confirmed in this discovery attempt.')
    history.push(initial!)
    expect(reconcileSkillCatalog(catalogOf([], true), history)).toBeNull()

    const appeared = reconcileSkillCatalog(catalogOf([{ name: 'demo', description: '' }]), history)
    expect(appeared).not.toBeNull()
    expect(catalogSourceOf(appeared!).update).toBe(true)
    expect(textOf(appeared!)).toContain('<available_skills>\n- demo\n</available_skills>')
  })

  it('renders name-only entries from the policy-applied lines', () => {
    const history: RequestMessage[] = []
    const message = reconcileSkillCatalog(
      catalogOf([{ name: 'demo', description: '' }, { name: 'other', description: 'Other skill' }]),
      history,
    )!
    expect(textOf(message)).toContain('<available_skills>\n- demo\n- other: Other skill\n</available_skills>')
    expect(catalogSourceOf(message).entries).toEqual([
      { name: 'demo', description: '' },
      { name: 'other', description: 'Other skill' },
    ])
  })
})
