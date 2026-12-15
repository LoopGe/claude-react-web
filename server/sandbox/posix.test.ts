import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bwrapProfileArgs, createBwrapProvider, probeBwrap } from './bwrap.js'
import {
  createLandlockProvider,
  landlockGrantArgs,
  parseLandlockProbe,
  probeLandlock,
  resolveLandlockLauncher,
} from './landlock.js'
import { createSeatbeltProvider, probeSeatbelt, seatbeltProfile, seatbeltProfileArgs } from './seatbelt.js'
import { workspaceWritableRoots } from './roots.js'
import type { SandboxExecutionPolicy } from './provider.js'

const dirs: string[] = []

function tempDir(prefix = 'crw-posix-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function canon(path: string): string {
  try {
    const real = realpathSync.native(path)
    return process.platform === 'win32' && real.startsWith('\\\\?\\') ? real.slice(4) : real
  } catch {
    return path
  }
}

function sbpl(path: string): string {
  return path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)
}

function policy(workspaceRoot: string, writableRoots: string[] = []): SandboxExecutionPolicy {
  return { mode: 'workspace-write', workspaceRoot, writableRoots, sessionId: 's1' }
}

describe('workspace writable roots', () => {
  it('canonicalizes and dedupes the workspace plus explicit additional directories', () => {
    const ws = tempDir()
    const extra = tempDir()
    expect(workspaceWritableRoots(policy(ws, [extra, ws, extra]))).toEqual([canon(ws), canon(extra)])
  })

  it('rejects a missing additional writable directory', () => {
    const ws = tempDir()
    expect(() => workspaceWritableRoots(policy(ws, [join(ws, 'missing')])))
      .toThrow(/Invalid additional writable directory/)
  })

  it('rejects a non-directory additional root', () => {
    const ws = tempDir()
    const file = join(ws, 'file.txt')
    writeFileSync(file, 'x')
    expect(() => workspaceWritableRoots(policy(ws, [file]))).toThrow(/Invalid additional writable directory/)
  })
})

describe('bwrap profile', () => {
  it('reads the host tree read-only, adds an ephemeral /tmp and rebinds the writable roots', () => {
    const ws = tempDir()
    const extra = tempDir()
    expect(bwrapProfileArgs(policy(ws, [extra]))).toEqual([
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--unshare-pid',
      '--proc', '/proc',
      '--die-with-parent',
      '--tmpfs', '/tmp',
      '--bind', canon(ws), canon(ws),
      '--bind', canon(extra), canon(extra),
    ])
  })

  it('confines argv with the bwrap runner and its dialect', async () => {
    const ws = tempDir()
    const provider = createBwrapProvider({ bwrap: '/fake/bwrap' })
    expect(provider.backend).toBe('bwrap')
    expect(provider.enforcement).toBe('full')
    const confined = await provider.confine(['bash', '-c', 'echo hi'], policy(ws))
    expect(confined.argv).toEqual(['/fake/bwrap', ...bwrapProfileArgs(policy(ws)), '--', 'bash', '-c', 'echo hi'])
    expect(confined.env).toBe(process.env)
    expect(confined.enforcement).toBe('full')
    expect(confined.denialSignatures).toEqual(['read-only file system'])
    expect(confined.runnerFailure).toEqual({ stderrPrefix: 'bwrap: ' })
  })
})

describe('landlock profile', () => {
  it('grants read-only /, writable /dev/null and /tmp, then the workspace-owned roots', () => {
    const ws = tempDir()
    const extra = tempDir()
    expect(landlockGrantArgs(policy(ws, [extra]))).toEqual([
      '--ro', '/',
      '--rw', '/dev/null',
      '--rw', '/tmp',
      '--rw', canon(ws),
      '--rw', canon(extra),
    ])
  })

  it('confines argv with the launcher and reports the probed enforcement', async () => {
    const ws = tempDir()
    const provider = createLandlockProvider({ launcher: '/opt/landlock-run', enforcement: 'partial' })
    expect(provider.backend).toBe('landlock')
    expect(provider.enforcement).toBe('partial')
    const confined = await provider.confine(['bash', '-c', 'true'], policy(ws))
    expect(confined.argv).toEqual(['/opt/landlock-run', ...landlockGrantArgs(policy(ws)), '--', 'bash', '-c', 'true'])
    expect(confined.env).toBe(process.env)
    expect(confined.enforcement).toBe('partial')
    expect(confined.denialSignatures).toEqual(['permission denied'])
    expect(confined.runnerFailure).toEqual({ exitCodes: [125], stderrPrefix: 'landlock-run: ' })
  })

  it('parses the launcher probe report into full/partial/unusable', () => {
    expect(parseLandlockProbe(0, 'landlock: fully enforced\n')).toBe('full')
    expect(parseLandlockProbe(0, 'landlock: partially enforced (older ABI)\n')).toBe('partial')
    expect(parseLandlockProbe(125, 'landlock: fully enforced\n')).toBe('unusable')
    expect(parseLandlockProbe(null, '')).toBe('unusable')
  })

  it('resolves the launcher from the optional platform package', () => {
    const pkgDir = tempDir()
    writeFileSync(join(pkgDir, 'package.json'), '{}')
    const resolved = resolveLandlockLauncher('linux', 'x64', (specifier) => {
      expect(specifier).toBe('@deepseek-ai/node-addon-system-linux-x64/package.json')
      return join(pkgDir, 'package.json')
    })
    expect(resolved).toBe(join(pkgDir, 'bin', 'landlock-run'))
  })

  it('maps the arm64 Linux launcher package too', () => {
    const pkgDir = tempDir()
    const resolved = resolveLandlockLauncher('linux', 'arm64', () => join(pkgDir, 'package.json'))
    expect(resolved).toBe(join(pkgDir, 'bin', 'landlock-run'))
  })

  it('returns undefined for unsupported platforms/arches and missing packages', () => {
    expect(resolveLandlockLauncher('darwin', 'arm64', () => { throw new Error('no') })).toBeUndefined()
    expect(resolveLandlockLauncher('freebsd', 'x64', () => { throw new Error('no') })).toBeUndefined()
    expect(resolveLandlockLauncher('linux', 'x64', () => { throw new Error('missing') })).toBeUndefined()
  })

  it('prefers the app.asar.unpacked twin for desktop packages', () => {
    const root = tempDir()
    const packedPkg = join(root, 'app.asar', 'node_modules', '@deepseek-ai', 'node-addon-system-linux-x64', 'package.json')
    const unpackedBin = join(root, 'app.asar.unpacked', 'node_modules', '@deepseek-ai', 'node-addon-system-linux-x64', 'bin', 'landlock-run')
    mkdirSync(dirname(unpackedBin), { recursive: true })
    writeFileSync(unpackedBin, '')
    expect(resolveLandlockLauncher('linux', 'x64', () => packedPkg)).toBe(unpackedBin)
  })
})

describe('seatbelt profile', () => {
  it('denies file writes except /dev/null and the canonical workspace, extra, /tmp and temp roots', () => {
    const ws = tempDir()
    const extra = tempDir()
    const profile = seatbeltProfile(policy(ws, [extra]))
    expect(profile.startsWith('(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null"))')).toBe(true)
    for (const root of new Set([canon(ws), canon(extra), canon('/tmp'), canon(tmpdir())])) {
      expect(profile).toContain(`(subpath "${sbpl(root)}")`)
    }
  })

  it('dedupes a workspace that already is the user temp directory', () => {
    const profile = seatbeltProfile(policy(tmpdir()))
    const grant = `(subpath "${sbpl(canon(tmpdir()))}")`
    expect(profile.split(grant)).toHaveLength(2)
  })

  it('escapes quotes and backslashes in SBPL path literals', () => {
    const profile = seatbeltProfile(policy('/tmp/a"b\\c'))
    expect(profile).toContain('(subpath "/tmp/a\\"b\\\\c")')
  })

  it('confines argv with sandbox-exec and its dialect', async () => {
    const ws = tempDir()
    const provider = createSeatbeltProvider({ seatbeltExec: '/usr/bin/sandbox-exec' })
    expect(provider.backend).toBe('seatbelt')
    expect(provider.enforcement).toBe('full')
    const confined = await provider.confine(['bash', '-c', 'true'], policy(ws))
    expect(confined.argv).toEqual(['/usr/bin/sandbox-exec', ...seatbeltProfileArgs(policy(ws)), '--', 'bash', '-c', 'true'])
    expect(confined.env).toBe(process.env)
    expect(confined.enforcement).toBe('full')
    expect(confined.denialSignatures).toEqual(['operation not permitted'])
    expect(confined.runnerFailure).toEqual({ stderrPrefix: 'sandbox-exec: ' })
  })
})

describe.runIf(process.platform !== 'win32')('POSIX probe execution', () => {
  it('parses real fake launcher probe output', () => {
    const dir = tempDir()
    const launcher = join(dir, 'landlock-run')
    writeFileSync(launcher, '#!/bin/sh\nif [ "$1" = "--probe" ]; then echo "landlock: partially enforced (older ABI)"; exit 0; fi\nexit 125\n', { mode: 0o755 })
    chmodSync(launcher, 0o755)
    expect(probeLandlock(launcher)).toBe('partial')
  })

  it('reads a failing launcher probe as unusable', () => {
    const dir = tempDir()
    const launcher = join(dir, 'landlock-run')
    writeFileSync(launcher, '#!/bin/sh\nexit 125\n', { mode: 0o755 })
    chmodSync(launcher, 0o755)
    expect(probeLandlock(launcher)).toBe('unusable')
  })

  it('probes seatbelt and bwrap executables by exit status', () => {
    const dir = tempDir()
    const ok = join(dir, 'ok-exec')
    writeFileSync(ok, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    chmodSync(ok, 0o755)
    const fail = join(dir, 'fail-exec')
    writeFileSync(fail, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    chmodSync(fail, 0o755)
    expect(probeSeatbelt({ seatbeltExec: ok })).toBe(true)
    expect(probeSeatbelt({ seatbeltExec: fail })).toBe(false)
    expect(probeBwrap({ bwrap: ok })).toBe(true)
    expect(probeBwrap({ bwrap: fail })).toBe(false)
  })
})