import { describe, expect, it } from 'vitest'
import { extractNpmTarball, WECOM_CLI_INTEGRITY } from './wecom-cli.js'
import { parseAuthShow, WECOM_SKILLS } from './service.js'
import { buildTarGz } from '../../../server/__test-utils__/upstream-tar.js'

describe('WeCom plugin helpers', () => {
  it('extracts regular files from an npm tarball under package/ and rejects traversal', () => {
    const archive = buildTarGz([
      { path: 'package/', type: '5' },
      { path: 'package/bin/wecom-cli.exe', content: 'binary' },
      { path: 'package/LICENSE', content: 'MIT' },
    ])
    const files = extractNpmTarball(archive)
    expect(files.get('bin/wecom-cli.exe')?.toString()).toBe('binary')
    expect(files.get('LICENSE')?.toString()).toBe('MIT')

    expect(() => extractNpmTarball(buildTarGz([
      { path: 'package/../evil', content: 'x' },
    ]))).toThrow(/unsafe tar path/)
  })

  it('parses auth show output into authorized / unauthorized states', () => {
    expect(parseAuthShow('Status: authorized\nBot ID: bot_123\n')).toEqual({
      state: 'authorized',
      botId: 'bot_123',
    })
    expect(parseAuthShow('Status: authorized\n')).toEqual({ state: 'authorized' })
    expect(parseAuthShow('Status: unauthorized\n')).toEqual({ state: 'unauthorized' })
    expect(parseAuthShow('Status: something else\n')).toBeNull()
  })

  it('pins an integrity hash for every supported platform and the upstream guide set', () => {
    expect(Object.keys(WECOM_CLI_INTEGRITY).sort()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ])
    expect(WECOM_SKILLS.repository).toBe('WecomTeam/wecom-cli')
    expect(WECOM_SKILLS.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})
