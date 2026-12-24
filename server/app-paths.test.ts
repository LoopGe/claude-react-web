// Tests for the Windows App Paths registry reader — the locator that proves
// where an installed executable lives regardless of install directory (the
// installer writes this key; ShellExecute/Win+R resolve through it).
//
// The boundary is the native win32 addon's `readAppPathValues` (RegGetValueW
// with RRF_NOEXPAND, wide strings, both hives in one call). The quote-strip /
// %VAR%-expand / verify chain stays here over injected facts; the real
// prebuild is smoke-tested on Windows.

import { describe, it, expect } from 'vitest'
import { hostAppPathsReadRegistry, readAppPathsTarget, type AppPathsHiveValues } from './app-paths.js'
import { nativeWin32 } from './win32-native.js'

describe('readAppPathsTarget', () => {
  function deps(overrides: {
    values?: AppPathsHiveValues | null
    throws?: boolean
    files?: readonly string[]
    env?: NodeJS.ProcessEnv
  }) {
    const calls: string[] = []
    const values = overrides.values ?? { hkcu: null, hklm: null }
    return {
      calls,
      deps: {
        readRegistryValues: (exeName: string): AppPathsHiveValues => {
          calls.push(exeName)
          if (overrides.throws) throw new Error('registry failed')
          return values
        },
        fileExists: async (p: string) => (overrides.files ?? []).includes(p),
        env: overrides.env ?? {},
      },
    }
  }

  it('resolves a per-user install from HKCU and verifies the file exists', async () => {
    const target = 'D:\\software\\Microsoft VS Code\\Code.exe'
    const { deps: d, calls } = deps({ values: { hkcu: target, hklm: null }, files: [target] })
    expect(await readAppPathsTarget('Code.exe', d)).toBe(target)
    expect(calls).toEqual(['Code.exe'])
  })

  it('falls through to HKLM when HKCU has no key', async () => {
    const target = 'C:\\Program Files\\X\\X.exe'
    expect(
      await readAppPathsTarget('Code.exe', deps({ values: { hkcu: null, hklm: target }, files: [target] }).deps),
    ).toBe(target)
  })

  it('prefers HKCU over HKLM (per-user installs shadow machine ones)', async () => {
    const user = 'D:\\user\\Code.exe'
    const machine = 'C:\\machine\\Code.exe'
    expect(
      await readAppPathsTarget(
        'Code.exe',
        deps({ values: { hkcu: user, hklm: machine }, files: [user, machine] }).deps,
      ),
    ).toBe(user)
  })

  it('rejects a registry value whose file is gone, then tries the next root', async () => {
    const stale = 'D:\\removed\\Code.exe'
    const live = 'C:\\Program Files\\X\\X.exe'
    expect(
      await readAppPathsTarget('Code.exe', deps({ values: { hkcu: stale, hklm: live }, files: [live] }).deps),
    ).toBe(live)
  })

  it('returns null when no root proves an existing file', async () => {
    expect(
      await readAppPathsTarget('Code.exe', deps({ values: { hkcu: 'D:\\gone\\Code.exe', hklm: null }, files: [] }).deps),
    ).toBeNull()
  })

  it('returns null when the registry read throws', async () => {
    expect(await readAppPathsTarget('Code.exe', deps({ throws: true }).deps)).toBeNull()
  })

  it('treats absent or empty hive values as proving nothing', async () => {
    expect(
      await readAppPathsTarget('Code.exe', deps({ values: { hkcu: '   ', hklm: null }, files: [''] }).deps),
    ).toBeNull()
  })

  it('strips surrounding quotes from the registered path', async () => {
    const target = 'D:\\software\\Kiro\\Kiro.exe'
    expect(
      await readAppPathsTarget('Kiro.exe', deps({ values: { hkcu: `"${target}"`, hklm: null }, files: [target] }).deps),
    ).toBe(target)
  })

  it('expands %VAR% in a raw expand-string value before verifying', async () => {
    const target = 'C:\\Users\\u\\AppData\\Local\\Programs\\Kiro\\Kiro.exe'
    expect(
      await readAppPathsTarget(
        'Kiro.exe',
        deps({
          values: { hkcu: '%LOCALAPPDATA%\\Programs\\Kiro\\Kiro.exe', hklm: null },
          files: [target],
          env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        }).deps,
      ),
    ).toBe(target)
  })

  it('returns null when a referenced variable is unset (unusable, not defaulted)', async () => {
    expect(
      await readAppPathsTarget(
        'Kiro.exe',
        deps({ values: { hkcu: '%MISSING%\\Kiro.exe', hklm: null }, files: [] }).deps,
      ),
    ).toBeNull()
  })

  it('decodes a non-ASCII install path intact', async () => {
    const target = 'D:\\软件\\Kiro\\Kiro.exe'
    expect(
      await readAppPathsTarget('Kiro.exe', deps({ values: { hkcu: target, hklm: null }, files: [target] }).deps),
    ).toBe(target)
  })
})

describe('hostAppPathsReadRegistry', () => {
  it('returns both hives absent when the addon or its registry export is absent', () => {
    expect(hostAppPathsReadRegistry('Code.exe', null)).toEqual({ hkcu: null, hklm: null })
    expect(hostAppPathsReadRegistry('Code.exe', {})).toEqual({ hkcu: null, hklm: null })
  })

  it('normalizes the native object and returns both-absent on throw', () => {
    const addon = { readAppPathValues: () => ({ hkcu: 'D:\\Code.exe', hklm: null as string | null }) }
    expect(hostAppPathsReadRegistry('Code.exe', addon)).toEqual({ hkcu: 'D:\\Code.exe', hklm: null })
    const throwing = {
      readAppPathValues: (): never => {
        throw new Error('boom')
      },
    }
    expect(hostAppPathsReadRegistry('Code.exe', throwing)).toEqual({ hkcu: null, hklm: null })
  })

  it('reads a missing App Paths key as no value through the real prebuild on win32', () => {
    if (process.platform !== 'win32') return
    expect(typeof nativeWin32?.readAppPathValues).toBe('function')
    const values = nativeWin32!.readAppPathValues!('crw-no-such-exe-9f3c1d.exe')
    expect(values.hkcu ?? null).toBeNull()
    expect(values.hklm ?? null).toBeNull()
    expect(hostAppPathsReadRegistry('crw-no-such-exe-9f3c1d.exe')).toEqual({ hkcu: null, hklm: null })
  })
})
