import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createUpstreamSkillsService } from './service.js'
import { digestUpstreamFiles } from './archive.js'
import { buildTarGz, type TestTarEntry } from '../__test-utils__/upstream-tar.js'
import type { UpstreamSkillSet } from '../../shared/app-plugins/connector.js'

const COMMIT = 'b'.repeat(40)

const FILES = [
  { path: 'LICENSE', data: Buffer.from('MIT') },
  { path: 'skills/guide/SKILL.md', data: Buffer.from('# Guide\n') },
]

function archive(extra: TestTarEntry[] = []): Buffer {
  return buildTarGz([
    { path: 'repo-b/', type: '5' },
    { path: 'repo-b/LICENSE', content: 'MIT' },
    { path: 'repo-b/skills/guide/SKILL.md', content: '# Guide\n' },
    ...extra,
  ])
}

function set(overrides: Partial<UpstreamSkillSet> = {}): UpstreamSkillSet {
  return {
    repository: 'vendor/repo',
    commit: COMMIT,
    directory: 'skills',
    license: 'LICENSE',
    bytes: 1000,
    sha256: digestUpstreamFiles(FILES),
    ...overrides,
  }
}

describe('upstream skills service', () => {
  let stateDir: string
  let pluginDir: string
  let entryFile: string

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'crw-upstream-state-'))
    pluginDir = mkdtempSync(join(tmpdir(), 'crw-upstream-plugin-'))
    entryFile = join(pluginDir, 'SKILL.md')
    writeFileSync(entryFile, '---\nname: acme\ndescription: Acme guides\n---\n\nSee skills/guide/SKILL.md\n', 'utf8')
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const digest16 = () => digestUpstreamFiles(FILES).slice(0, 16)

  it('downloads, verifies and publishes the pinned archive, then lists the entry skill', async () => {
    const fetchBuffer = vi.fn(async () => archive())
    const service = createUpstreamSkillsService({
      stateDir,
      pluginId: 'com.acme.connector',
      fetchBuffer,
    })
    const handle = service.register({ name: 'acme', entry: entryFile, set: set() })
    expect(handle.installed()).toBe(false)
    expect(handle.entrySkill()).toBeNull()
    const expectedDir = join(stateDir, 'app-plugins', 'data', 'com.acme.connector', 'upstream-skills', 'acme', `skills-${digest16()}`)
    expect(handle.directory).toBe(expectedDir)

    await handle.install()
    expect(handle.installed()).toBe(true)
    expect(readFileSync(join(expectedDir, 'skills', 'guide', 'SKILL.md'), 'utf8')).toBe('# Guide\n')
    expect(readFileSync(join(expectedDir, 'LICENSE'), 'utf8')).toBe('MIT')
    expect(fetchBuffer).toHaveBeenCalledWith(
      `https://codeload.github.com/vendor/repo/tar.gz/${COMMIT}`,
      expect.objectContaining({ timeoutMs: 120_000 }),
    )

    const skill = handle.entrySkill()
    expect(skill).toMatchObject({
      scope: 'plugin',
      name: 'acme',
      description: 'Acme guides',
      path: entryFile,
      baseDir: expectedDir,
      readOnly: true,
      valid: true,
    })

    // Already installed: install is a no-op and does not fetch again.
    await handle.install()
    expect(fetchBuffer).toHaveBeenCalledTimes(1)
    handle.dispose()
  })

  it('tries configured prefixes in order and shares one download across concurrent installs', async () => {
    let release!: (buf: Buffer) => void
    const fetchBuffer = vi.fn((url: string) => {
      if (url.startsWith('https://first.example')) return Promise.reject(new Error('mirror down'))
      return new Promise<Buffer>((resolve) => { release = resolve })
    })
    const service = createUpstreamSkillsService({
      stateDir,
      pluginId: 'com.acme.connector',
      urls: ['https://first.example', 'https://second.example'],
      fetchBuffer,
    })
    const handle = service.register({ name: 'acme', entry: entryFile, set: set() })
    const first = handle.install()
    const second = handle.install()
    await vi.waitFor(() => expect(fetchBuffer).toHaveBeenCalledTimes(2))
    expect(fetchBuffer.mock.calls.map(([url]) => String(url))).toEqual([
      `https://first.example/vendor/repo/tar.gz/${COMMIT}`,
      `https://second.example/vendor/repo/tar.gz/${COMMIT}`,
    ])
    release(archive())
    await Promise.all([first, second])
    expect(handle.installed()).toBe(true)
    handle.dispose()
  })

  it('rejects when the download is aborted or every prefix fails', async () => {
    const failing = createUpstreamSkillsService({
      stateDir,
      pluginId: 'com.acme.connector',
      fetchBuffer: async () => { throw new Error('nope') },
    })
    const handle = failing.register({ name: 'acme', entry: entryFile, set: set() })
    await expect(handle.install()).rejects.toThrow(/failed to download upstream skills/)
    handle.dispose()

    const controller = new AbortController()
    let rejectFetch!: (err: Error) => void
    const hanging = createUpstreamSkillsService({
      stateDir,
      pluginId: 'com.acme.connector',
      fetchBuffer: (_url, opts) => new Promise<Buffer>((_resolve, reject) => {
        rejectFetch = reject
        opts.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      }),
    })
    const h2 = hanging.register({ name: 'acme', entry: entryFile, set: set() })
    const pending = h2.install(controller.signal)
    controller.abort()
    rejectFetch(new Error('aborted'))
    await expect(pending).rejects.toThrow(/aborted/)
    expect(h2.installed()).toBe(false)
    h2.dispose()
  })

  it('uses a configured skillsDir without downloading and rejects a missing directory', async () => {
    const skillsDir = join(pluginDir, 'prepared-skills')
    mkdirSync(skillsDir, { recursive: true })
    const fetchBuffer = vi.fn(async () => { throw new Error('should not fetch') })
    const service = createUpstreamSkillsService({ stateDir, pluginId: 'com.acme.connector', fetchBuffer })
    const handle = service.register({ name: 'acme', entry: entryFile, set: set(), skillsDir })
    expect(handle.directory).toBe(skillsDir)
    expect(handle.installed()).toBe(true)
    await handle.install()
    expect(fetchBuffer).not.toHaveBeenCalled()
    expect(handle.entrySkill()?.baseDir).toBe(skillsDir)
    handle.dispose()

    expect(() => service.register({
      name: 'acme', entry: entryFile, set: set(), skillsDir: join(pluginDir, 'missing'),
    })).toThrow(/skillsDir is not a directory/)
  })

  it('replaces the previous pinned digest directory once a new digest is published', async () => {
    const fetchBuffer = vi.fn(async () => archive())
    const service = createUpstreamSkillsService({ stateDir, pluginId: 'com.acme.connector', fetchBuffer })
    const first = service.register({ name: 'acme', entry: entryFile, set: set() })
    await first.install()
    const oldDir = first.directory!
    expect(existsSync(oldDir)).toBe(true)
    first.dispose()

    const changed = [
      { path: 'LICENSE', data: Buffer.from('MIT') },
      { path: 'skills/guide/SKILL.md', data: Buffer.from('# Guide v2\n') },
    ]
    const nextSet = set({ sha256: digestUpstreamFiles(changed) })
    vi.mocked(fetchBuffer).mockImplementation(async () => buildTarGz([
      { path: 'repo-b/', type: '5' },
      { path: 'repo-b/LICENSE', content: 'MIT' },
      { path: 'repo-b/skills/guide/SKILL.md', content: '# Guide v2\n' },
    ]))
    const second = service.register({ name: 'acme', entry: entryFile, set: nextSet })
    await second.install()
    expect(existsSync(second.directory!)).toBe(true)
    await vi.waitFor(() => expect(existsSync(oldDir)).toBe(false))
    second.dispose()
  })

  it('validates the entry skill and pinned set', () => {
    const service = createUpstreamSkillsService({ stateDir, pluginId: 'com.acme.connector', fetchBuffer: vi.fn() })
    expect(() => service.register({ name: 'Bad Name', entry: entryFile, set: set() })).toThrow(/invalid upstream skill name/)
    expect(() => service.register({ name: 'acme', entry: 'relative/SKILL.md', set: set() })).toThrow(/absolute path/)
    expect(() => service.register({ name: 'acme', entry: entryFile, set: set({ commit: 'abc' }) })).toThrow(/full lowercase commit/)
    expect(() => service.register({ name: 'acme', entry: entryFile, set: set({ sha256: 'xyz' }) })).toThrow(/sha256/)
    expect(() => service.register({ name: 'acme', entry: entryFile, set: set({ bytes: 0 }) })).toThrow(/bytes/)

    const badEntry = join(pluginDir, 'BAD.md')
    writeFileSync(badEntry, 'no frontmatter', 'utf8')
    expect(() => service.register({ name: 'acme', entry: badEntry, set: set() })).toThrow(/invalid entry skill/)

    expect(() => createUpstreamSkillsService({
      stateDir, pluginId: 'p', urls: ['http://insecure.example'], fetchBuffer: vi.fn(),
    })).toThrow(/plain HTTPS/)
    expect(() => createUpstreamSkillsService({
      stateDir, pluginId: 'p', urls: [], fetchBuffer: vi.fn(),
    })).toThrow(/at least one/)
  })
})
