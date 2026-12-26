import { describe, expect, it, vi } from 'vitest'
import { ARTIFACTS, cargoReleaseFilename, requiredPrebuildFiles } from '../scripts/native-artifacts.mjs'
import { ensureNativePrebuilds, missingPrebuilds, resolveTarget } from './prebuild-guard.mjs'

const WIN_KEY = 'native/prebuilds/win32-x64'

function existsFor(present: string[]): (path: string) => boolean {
  return (path) => present.some((rel) => path.replace(/\\/g, '/').endsWith(rel))
}

function winFiles(): string[] {
  return requiredPrebuildFiles('win32').map((file) => `${WIN_KEY}/${file}`)
}

describe('requiredPrebuildFiles', () => {
  it('lists the Windows runner, launcher and addons on win32', () => {
    expect(requiredPrebuildFiles('win32')).toEqual([
      'search.node',
      'win32.node',
      'pty.node',
      'crw-sandbox-runner.exe',
      'crw-daemon-launcher.exe',
    ])
  })

  it('lists the PTY helper beside the addons on darwin', () => {
    expect(requiredPrebuildFiles('darwin')).toEqual([
      'search.node',
      'win32.node',
      'pty.node',
      'crw-pty-spawn-helper',
    ])
  })

  it('lists only the addons on linux', () => {
    expect(requiredPrebuildFiles('linux')).toEqual(['search.node', 'win32.node', 'pty.node'])
  })
})

describe('cargoReleaseFilename', () => {
  const artifact = (name: string) => ARTIFACTS.find((a) => a.name === name)

  it('maps addons to the platform dylib cargo emits', () => {
    expect(cargoReleaseFilename(artifact('search'), 'win32')).toBe('search.dll')
    expect(cargoReleaseFilename(artifact('search'), 'darwin')).toBe('libsearch.dylib')
    expect(cargoReleaseFilename(artifact('pty'), 'linux')).toBe('libpty.so')
  })

  it('maps bins to the executable cargo emits', () => {
    expect(cargoReleaseFilename(artifact('crw-sandbox-runner'), 'win32')).toBe('crw-sandbox-runner.exe')
    expect(cargoReleaseFilename(artifact('crw-pty-spawn-helper'), 'darwin')).toBe('crw-pty-spawn-helper')
  })
})

describe('resolveTarget', () => {
  it('defaults to the host platform and arch when no selector is passed', () => {
    expect(resolveTarget([], 'win32', 'x64')).toEqual({ ok: true, platform: 'win32', arch: 'x64' })
  })

  it('accepts the matching platform flag', () => {
    expect(resolveTarget(['--win', '--publish', 'never'], 'win32', 'x64')).toEqual({
      ok: true,
      platform: 'win32',
      arch: 'x64',
    })
  })

  it('rejects cross-platform packaging', () => {
    const res = resolveTarget(['--mac'], 'win32', 'x64')
    expect(res.ok).toBe(false)
    expect(res.error).toContain('cross-platform packaging')
  })

  it('rejects conflicting platform flags', () => {
    expect(resolveTarget(['--win', '--linux'], 'win32', 'x64').error).toContain('conflicting platform')
  })

  it('rejects cross-arch packaging and universal builds', () => {
    expect(resolveTarget(['--win', '--arm64'], 'win32', 'x64').error).toContain('cross-arch packaging')
    expect(resolveTarget(['--mac', '--universal'], 'darwin', 'arm64').error).toContain('universal builds')
  })
})

describe('missingPrebuilds', () => {
  it('returns only the artifacts absent from the target prebuild dir', () => {
    const present = winFiles().filter((rel) => !rel.endsWith('pty.node'))
    expect(missingPrebuilds('/repo', 'win32', 'x64', existsFor(present))).toEqual([`${WIN_KEY}/pty.node`])
  })

  it('returns every required artifact when the prebuild dir is absent', () => {
    expect(missingPrebuilds('/repo', 'win32', 'x64', existsFor([]))).toEqual(winFiles())
  })
})

describe('ensureNativePrebuilds', () => {
  it('does nothing when every prebuild is present', () => {
    const runBuild = vi.fn()
    const res = ensureNativePrebuilds({
      root: '/repo',
      platform: 'win32',
      arch: 'x64',
      exists: existsFor(winFiles()),
      cargoPresent: false,
      runBuild,
    })
    expect(res).toEqual({ ok: true, built: false })
    expect(runBuild).not.toHaveBeenCalled()
  })

  it('fails closed with the missing files and fix when cargo is absent', () => {
    const runBuild = vi.fn()
    const res = ensureNativePrebuilds({
      root: '/repo',
      platform: 'win32',
      arch: 'x64',
      exists: existsFor([]),
      cargoPresent: false,
      runBuild,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain(`${WIN_KEY}/pty.node`)
    expect(res.error).toContain('npm run build:native')
    expect(runBuild).not.toHaveBeenCalled()
  })

  it('builds when cargo is present and re-checks the artifacts', () => {
    let built = false
    const runBuild = vi.fn(() => {
      built = true
    })
    const res = ensureNativePrebuilds({
      root: '/repo',
      platform: 'win32',
      arch: 'x64',
      exists: (path) => built && existsFor(winFiles())(path),
      cargoPresent: true,
      runBuild,
    })
    expect(runBuild).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ ok: true, built: true })
  })

  it('fails when the build finishes but artifacts are still missing', () => {
    const res = ensureNativePrebuilds({
      root: '/repo',
      platform: 'win32',
      arch: 'x64',
      exists: existsFor([]),
      cargoPresent: true,
      runBuild: () => {},
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('still missing')
  })

  it('fails when the native build throws', () => {
    const res = ensureNativePrebuilds({
      root: '/repo',
      platform: 'win32',
      arch: 'x64',
      exists: existsFor([]),
      cargoPresent: true,
      runBuild: () => {
        throw new Error('cargo blew up')
      },
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('cargo blew up')
  })
})
