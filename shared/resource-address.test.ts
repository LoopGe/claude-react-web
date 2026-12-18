// Address grammar for resource tabs. The builder normalizes (separators, `.`/
// `..`, query key order); the parser only decodes and validates. Identity is
// the verbatim address string — see docs/resource-tabs-research.md §11.

import { describe, it, expect } from 'vitest'
import {
  browserResource,
  buildResourceAddress,
  diffResource,
  fileResource,
  pageResource,
  parseBrowserResource,
  parseDiffResource,
  parseFileResource,
  parsePageResource,
  parsePluginPageResource,
  pluginPageResource,
  parseResourceAddress,
  parseSnapshotDiffResource,
  parseSubagentResource,
  parseTaskResource,
  parseUploadResource,
  resourceDescription,
  resourcePathSegments,
  resourceTitle,
  snapshotDiffResource,
  subagentResource,
  taskResource,
  turnDiffResource,
  parseTurnDiffResource,
  uploadResource,
} from './resource-address'

describe('parseResourceAddress', () => {
  it('rejects a foreign scheme', () => {
    expect(parseResourceAddress('dsh-resource://file/s1/repo/a.ts')).toBeNull()
  })

  it('rejects a malformed percent escape', () => {
    expect(parseResourceAddress('crw-resource://file/s1/%E0%A4%A')).toBeNull()
  })

  it('rejects a fragment', () => {
    expect(parseResourceAddress('crw-resource://file/s1/repo/a.ts#L10')).toBeNull()
  })

  it('parses an unknown protocol generically instead of rejecting it', () => {
    expect(parseResourceAddress('crw-resource://future/s1/x')).toEqual({
      protocol: 'future',
      segments: ['s1', 'x'],
      query: {},
    })
  })

  it('preserves empty path segments so a POSIX root survives', () => {
    expect(parseResourceAddress('crw-resource://file/s1//repo/a.ts')?.segments).toEqual([
      's1',
      '',
      'repo',
      'a.ts',
    ])
  })

  it('canonicalizes query key order and decodes values', () => {
    const address = buildResourceAddress('diff', ['s1', 'worktree', 'a.ts'], {
      z: '1',
      cwd: '/repo x',
      a: '2',
    })
    expect(address).toBe('crw-resource://diff/s1/worktree/a.ts?a=2&cwd=%2Frepo%20x&z=1')
    expect(parseResourceAddress(address)?.query).toEqual({ a: '2', cwd: '/repo x', z: '1' })
  })
})

describe('file addresses', () => {
  it('round-trips spaces, unicode and reserved characters', () => {
    const address = fileResource('s1', '/repo/src/文件 a#b?c%d.ts')
    expect(address).toBe(
      'crw-resource://file/s1//repo/src/%E6%96%87%E4%BB%B6%20a%23b%3Fc%25d.ts',
    )
    expect(parseFileResource(address)).toEqual({ sessionId: 's1', path: '/repo/src/文件 a#b?c%d.ts' })
  })

  it('keeps a Windows drive letter literal and normalizes backslashes', () => {
    const address = fileResource('s1', 'C:\\repo\\dir\\a.ts')
    expect(address).toBe('crw-resource://file/s1/C:/repo/dir/a.ts')
    expect(parseFileResource(address)).toEqual({ sessionId: 's1', path: 'C:/repo/dir/a.ts' })
  })

  it('preserves the double leading slash of a UNC path', () => {
    const address = fileResource('s1', '\\\\server\\share\\repo\\a.ts')
    expect(parseFileResource(address)).toEqual({ sessionId: 's1', path: '//server/share/repo/a.ts' })
  })

  it('drops "." segments and resolves ".." lexically, clamped at the root', () => {
    expect(parseFileResource(fileResource('s1', '/repo/./a/../b.ts'))?.path).toBe('/repo/b.ts')
    expect(parseFileResource(fileResource('s1', '/../../a.ts'))?.path).toBe('/a.ts')
    expect(parseFileResource(fileResource('s1', 'C:/../a.ts'))?.path).toBe('C:/a.ts')
  })

  it('keeps identity verbatim: no case folding, no trailing-slash tolerance', () => {
    expect(fileResource('s1', '/Repo/A.ts')).not.toBe(fileResource('s1', '/repo/a.ts'))
  })

  it('returns null for a non-file protocol', () => {
    expect(parseFileResource('crw-resource://diff/s1/worktree/a.ts')).toBeNull()
  })

  it('derives the title from the decoded basename', () => {
    expect(resourceTitle(fileResource('s1', '/repo/src/App.tsx'))).toBe('App.tsx')
  })
})

describe('diff addresses', () => {
  const base = { sessionId: 's1', cwd: '/repo', path: 'src/a.ts' }

  it('round-trips the worktree basis', () => {
    const address = diffResource({ ...base, basis: { type: 'worktree' } })
    expect(address).toBe('crw-resource://diff/s1/src/a.ts?basis=worktree&cwd=%2Frepo')
    expect(parseDiffResource(address)).toEqual({ ...base, basis: { type: 'worktree' } })
  })

  it('round-trips staged / commit / range bases with a canonical query', () => {
    expect(
      parseDiffResource(diffResource({ ...base, basis: { type: 'staged' } })),
    ).toEqual({ ...base, basis: { type: 'staged' } })

    const commit = diffResource({ ...base, basis: { type: 'commit', sha: 'abc123' } })
    expect(commit).toBe('crw-resource://diff/s1/src/a.ts?basis=commit&cwd=%2Frepo&sha=abc123')
    expect(parseDiffResource(commit)).toEqual({
      ...base,
      basis: { type: 'commit', sha: 'abc123' },
    })

    const range = diffResource({
      ...base,
      basis: { type: 'range', from: 'main', to: 'origin/feat', mergeBase: true },
    })
    expect(range).toBe(
      'crw-resource://diff/s1/src/a.ts?basis=range&cwd=%2Frepo&from=main&mode=mergeBase&to=origin%2Ffeat',
    )
    expect(parseDiffResource(range)).toEqual({
      ...base,
      basis: { type: 'range', from: 'main', to: 'origin/feat', mergeBase: true },
    })
  })

  it('keeps a ref containing a slash inside one segment', () => {
    const address = diffResource({
      ...base,
      basis: { type: 'range', from: 'release/1.0', to: 'main', mergeBase: false },
    })
    expect(parseDiffResource(address)?.basis).toEqual({
      type: 'range',
      from: 'release/1.0',
      to: 'main',
      mergeBase: false,
    })
  })

  it('treats each basis as a distinct identity', () => {
    expect(diffResource({ ...base, basis: { type: 'worktree' } })).not.toBe(
      diffResource({ ...base, basis: { type: 'staged' } }),
    )
  })

  it('rejects malformed diff addresses', () => {
    expect(
      parseDiffResource('crw-resource://diff/s1/src/a.ts?basis=nope&cwd=%2Frepo'),
    ).toBeNull()
    expect(parseDiffResource('crw-resource://diff/s1/src/a.ts?basis=worktree')).toBeNull()
    expect(
      parseDiffResource('crw-resource://diff/s1/src/a.ts?basis=commit&cwd=%2Frepo'),
    ).toBeNull()
    expect(parseDiffResource('crw-resource://diff/s1?basis=worktree&cwd=%2Frepo')).toBeNull()
    expect(
      parseDiffResource(
        'crw-resource://diff/s1/src/a.ts?basis=range&cwd=%2Frepo&from=main&to=dev',
      ),
    ).toBeNull()
    expect(
      parseDiffResource(
        'crw-resource://diff/s1/src/a.ts?basis=range&cwd=%2Frepo&from=main&to=dev&mode=other',
      ),
    ).toBeNull()
    expect(parseDiffResource('crw-resource://file/s1/src/a.ts')).toBeNull()
  })

  it('derives a diff title from the path basename plus the basis', () => {
    expect(resourceTitle(diffResource({ ...base, basis: { type: 'worktree' } }))).toBe(
      'a.ts · worktree',
    )
  })
})

describe('snapshot-diff addresses', () => {
  it('round-trips and derives a short title', () => {
    const address = snapshotDiffResource('s1', '1234567890abcdef')
    expect(address).toBe('crw-resource://snapshot-diff/s1/1234567890abcdef')
    expect(parseSnapshotDiffResource(address)).toEqual({
      sessionId: 's1',
      messageId: '1234567890abcdef',
    })
    expect(resourceTitle(address)).toBe('Changes 12345678')
  })

  it('rejects malformed snapshot-diff addresses', () => {
    expect(parseSnapshotDiffResource('crw-resource://snapshot-diff/s1')).toBeNull()
    expect(parseSnapshotDiffResource('crw-resource://snapshot-diff//abc')).toBeNull()
    expect(parseSnapshotDiffResource('crw-resource://snapshot-diff/s1/m1/junk')).toBeNull()
  })
})

describe('turn-diff addresses', () => {
  it('round-trips and derives a short title', () => {
    const address = turnDiffResource('s1', 'fedcba9876543210')
    expect(address).toBe('crw-resource://turn-diff/s1/fedcba9876543210')
    expect(parseTurnDiffResource(address)).toEqual({
      sessionId: 's1',
      resultUuid: 'fedcba9876543210',
    })
    expect(resourceTitle(address)).toBe('Changes fedcba98')
    expect(resourceDescription(address)).toBe('turn changes fedcba9876543210')
    expect(resourcePathSegments(address)).toEqual(['fedcba9876543210'])
  })

  it('rejects malformed turn-diff addresses', () => {
    expect(parseTurnDiffResource('crw-resource://turn-diff/s1')).toBeNull()
    expect(parseTurnDiffResource('crw-resource://turn-diff//abc')).toBeNull()
    expect(parseTurnDiffResource('crw-resource://turn-diff/s1/r1/junk')).toBeNull()
  })
})

describe('task and subagent addresses', () => {
  it('round-trips a task address and derives a short title', () => {
    const address = taskResource('s1', 'task-123456789')
    expect(address).toBe('crw-resource://task/s1/task-123456789')
    expect(parseTaskResource(address)).toEqual({ sessionId: 's1', taskId: 'task-123456789' })
    expect(resourceTitle(address)).toBe('Task task-123')
  })

  it('round-trips a subagent address and derives a short title', () => {
    const address = subagentResource('s1', 'toolu_abcdef123')
    expect(address).toBe('crw-resource://subagent/s1/toolu_abcdef123')
    expect(parseSubagentResource(address)).toEqual({
      sessionId: 's1',
      toolUseId: 'toolu_abcdef123',
    })
    expect(resourceTitle(address)).toBe('Agent toolu_ab')
  })

  it('rejects malformed task / subagent addresses', () => {
    expect(parseTaskResource('crw-resource://task/s1')).toBeNull()
    expect(parseTaskResource('crw-resource://task//abc')).toBeNull()
    expect(parseTaskResource('crw-resource://task/s1/t/junk')).toBeNull()
    expect(parseTaskResource('crw-resource://subagent/s1/t')).toBeNull()
    expect(parseSubagentResource('crw-resource://subagent//t')).toBeNull()
    expect(parseSubagentResource('crw-resource://subagent/s1/t/junk')).toBeNull()
  })
})

describe('upload addresses', () => {
  it('round-trips id, name and size with a canonical query', () => {
    const address = uploadResource({ id: 'u-1', name: 'report 2026.pdf', size: 12345 })
    expect(address).toBe('crw-resource://upload/u-1/report%202026.pdf?size=12345')
    expect(parseUploadResource(address)).toEqual({ id: 'u-1', name: 'report 2026.pdf', size: 12345 })
  })

  it('carries unicode and reserved characters through one encoded name segment', () => {
    const address = uploadResource({ id: 'u-2', name: '文档#1?.md', size: 10 })
    expect(parseUploadResource(address)).toEqual({ id: 'u-2', name: '文档#1?.md', size: 10 })
    expect(resourceTitle(address)).toBe('文档#1?.md')
  })

  it('keeps a slash inside the name within one segment', () => {
    const address = uploadResource({ id: 'u-3', name: 'weird/name.txt', size: 3 })
    expect(parseUploadResource(address)).toEqual({ id: 'u-3', name: 'weird/name.txt', size: 3 })
  })

  it('accepts size 0 (empty upload) and rejects missing / malformed sizes', () => {
    expect(parseUploadResource(uploadResource({ id: 'u-4', name: 'empty.txt', size: 0 }))).toEqual({
      id: 'u-4',
      name: 'empty.txt',
      size: 0,
    })
    expect(parseUploadResource('crw-resource://upload/u-1/a.txt')).toBeNull()
    expect(parseUploadResource('crw-resource://upload/u-1/a.txt?size=')).toBeNull()
    expect(parseUploadResource('crw-resource://upload/u-1/a.txt?size=abc')).toBeNull()
    expect(parseUploadResource('crw-resource://upload/u-1/a.txt?size=-1')).toBeNull()
  })

  it('rejects malformed upload addresses and foreign protocols', () => {
    expect(parseUploadResource('crw-resource://upload//a.txt?size=1')).toBeNull()
    expect(parseUploadResource('crw-resource://upload/u-1/?size=1')).toBeNull()
    expect(parseUploadResource(fileResource('s1', '/a.ts'))).toBeNull()
  })

  it('derives chip labels: title = name, segments disambiguate equal names', () => {
    const a = uploadResource({ id: 'u-5', name: 'log.txt', size: 1 })
    const b = uploadResource({ id: 'u-6', name: 'log.txt', size: 2 })
    expect(resourceTitle(a)).toBe('log.txt')
    expect(resourcePathSegments(a)).toEqual(['u-5', 'log.txt'])
    expect(resourcePathSegments(b)).toEqual(['u-6', 'log.txt'])
    expect(resourceDescription(a)).toBe('log.txt — upload u-5')
  })
})

describe('page addresses', () => {
  it('round-trips a known side-panel page', () => {
    const address = pageResource('overview')
    expect(address).toBe('crw-resource://page/overview')
    expect(parsePageResource(address)).toBe('overview')
  })

  it('rejects unknown pages and foreign protocols', () => {
    expect(parsePageResource('crw-resource://page/nope')).toBeNull()
    expect(parsePageResource('crw-resource://page/overview/extra')).toBeNull()
    expect(parsePageResource('crw-resource://task/s/t')).toBeNull()
  })
})

describe('plugin side-panel page addresses', () => {
  it('round-trips plugin and panel ids (dotted plugin ids included)', () => {
    const address = pluginPageResource('git-panel.claude-react-web', 'git')
    expect(address).toBe('crw-resource://plugin/git-panel.claude-react-web/git')
    expect(parsePluginPageResource(address)).toEqual({ pluginId: 'git-panel.claude-react-web', panelId: 'git' })
  })

  it('rejects other protocols and wrong segment counts', () => {
    expect(parsePluginPageResource(pageResource('overview'))).toBeNull()
    expect(parsePluginPageResource('crw-resource://plugin/only-one')).toBeNull()
    expect(parsePluginPageResource('crw-resource://plugin/a/b/c')).toBeNull()
  })
})

describe('browser tab addresses', () => {
  it('round-trips session and uid', () => {
    const address = browserResource('s-1', 'u-9')
    expect(address).toBe('crw-resource://browser/s-1/u-9')
    expect(parseBrowserResource(address)).toEqual({ sessionId: 's-1', uid: 'u-9' })
  })

  it('rejects other protocols and wrong segment counts', () => {
    expect(parseBrowserResource(pageResource('overview'))).toBeNull()
    expect(parseBrowserResource('crw-resource://browser/only-session')).toBeNull()
    expect(parseBrowserResource('crw-resource://browser/a/b/c')).toBeNull()
  })

  it('keeps tab identity independent of the visited URL (uid, not content)', () => {
    // Two tabs of one session differ only by uid; neither address carries a URL.
    const a = browserResource('s-1', 'u-1')
    const b = browserResource('s-1', 'u-2')
    expect(a).not.toBe(b)
    expect(a).not.toContain('http')
  })
})
