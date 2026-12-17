import { describe, expect, it } from 'vitest'
import { digestUpstreamFiles, extractUpstreamFiles } from './archive.js'
import { buildTarGz, type TestTarEntry } from '../__test-utils__/upstream-tar.js'
import type { UpstreamSkillSet } from '../../shared/app-plugins/connector.js'

const COMMIT = 'a'.repeat(40)

function kept() {
  return [
    { path: 'LICENSE', data: Buffer.from('MIT') },
    { path: 'skills/guide/SKILL.md', data: Buffer.from('guide') },
    { path: 'skills/guide/ref.md', data: Buffer.from('ref') },
  ]
}

function set(overrides: Partial<UpstreamSkillSet> = {}): UpstreamSkillSet {
  return {
    repository: 'vendor/repo',
    commit: COMMIT,
    directory: 'skills',
    exclude: ['guide/scripts/secret.py'],
    license: 'LICENSE',
    bytes: 1000,
    sha256: digestUpstreamFiles(kept()),
    ...overrides,
  }
}

function entries(extra: TestTarEntry[] = []): TestTarEntry[] {
  return [
    { path: 'repo-abc/', type: '5' },
    { path: 'repo-abc/LICENSE', content: 'MIT' },
    { path: 'repo-abc/skills/guide/SKILL.md', content: 'guide' },
    { path: 'repo-abc/skills/guide/ref.md', content: 'ref' },
    { path: 'repo-abc/skills/guide/scripts/secret.py', content: 'do not keep' },
    { path: 'repo-abc/README.md', content: 'not kept' },
    ...extra,
  ]
}

describe('extractUpstreamFiles', () => {
  it('keeps the pinned directory files plus the license, applies excludes, and verifies the digest', () => {
    const files = extractUpstreamFiles(buildTarGz(entries()), set())
    expect(files.map((file) => file.path).sort()).toEqual([
      'LICENSE', 'skills/guide/SKILL.md', 'skills/guide/ref.md',
    ])
    expect(files.find((file) => file.path === 'skills/guide/SKILL.md')?.data.toString()).toBe('guide')
  })

  it('digests kept files with the DSH path/NUL/length/NUL/content algorithm', () => {
    expect(digestUpstreamFiles(kept())).toBe('509a0c553fe6fda9b44509090421e196bafc52ee6fab0c3e85225242888d987e')
  })

  it('accepts excludes relative to either the directory or the repository root', () => {
    const repoRelative = extractUpstreamFiles(buildTarGz(entries()), set({
      exclude: ['skills/guide/scripts/secret.py'],
    }))
    expect(repoRelative.map((file) => file.path).sort()).toEqual([
      'LICENSE', 'skills/guide/SKILL.md', 'skills/guide/ref.md',
    ])
  })

  it('supports pax and GNU long-name entries', () => {
    const longRel = `skills/guide/${'nested/'.repeat(10)}${'a'.repeat(60)}.md`
    const data = Buffer.from('long')
    const longKept = [...kept(), { path: longRel, data }]
    const pax = extractUpstreamFiles(buildTarGz(entries([
      { path: 'ignored.txt', paxPath: `repo-abc/${longRel}`, content: 'long' },
    ])), set({ sha256: digestUpstreamFiles(longKept) }))
    expect(pax.some((file) => file.path === longRel)).toBe(true)

    const gnu = extractUpstreamFiles(buildTarGz(entries([
      { path: 'ignored.txt', longName: `repo-abc/${longRel}`, content: 'long' },
    ])), set({ sha256: digestUpstreamFiles(longKept) }))
    expect(gnu.some((file) => file.path === longRel)).toBe(true)
  })

  it('rejects a digest mismatch, a missing license, and an over-budget archive', () => {
    expect(() => extractUpstreamFiles(buildTarGz(entries()), set({ sha256: '0'.repeat(64) })))
      .toThrow(/digest mismatch/)
    expect(() => extractUpstreamFiles(
      buildTarGz(entries().filter((entry) => entry.path !== 'repo-abc/LICENSE')),
      set(),
    )).toThrow(/license file missing/)
    expect(() => extractUpstreamFiles(buildTarGz(entries()), set({ bytes: 5 })))
      .toThrow(/byte budget/)
  })

  it('rejects links, traversal, duplicate entries, backslashes, and multiple top-level directories', () => {
    expect(() => extractUpstreamFiles(
      buildTarGz(entries([{ path: 'repo-abc/skills/link.md', type: '2', linkname: '/etc/passwd' }])),
      set(),
    )).toThrow(/unsupported tar entry type/)
    expect(() => extractUpstreamFiles(
      buildTarGz(entries([{ path: 'repo-abc/skills/../../../etc/passwd', content: 'x' }])),
      set(),
    )).toThrow(/unsafe archive path/)
    expect(() => extractUpstreamFiles(
      buildTarGz(entries([{ path: 'repo-abc/skills/guide/SKILL.md', content: 'guide' }])),
      set(),
    )).toThrow(/duplicate archive entry/)
    expect(() => extractUpstreamFiles(
      buildTarGz(entries([{ path: 'repo-abc/skills\\evil.md', content: 'x' }])),
      set(),
    )).toThrow(/unsafe archive path/)
    expect(() => extractUpstreamFiles(
      buildTarGz(entries([{ path: 'other-top/evil.md', content: 'x' }])),
      set(),
    )).toThrow(/more than one top-level/)
  })

  it('rejects a corrupt gzip buffer', () => {
    expect(() => extractUpstreamFiles(Buffer.from('not gzip'), set())).toThrow(/invalid gzip/)
  })
})
