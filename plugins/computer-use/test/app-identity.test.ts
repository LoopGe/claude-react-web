import { describe, expect, it } from 'vitest'
import {
  appIdentityFromPath,
  appIdentityFromProcess,
  attributesOf,
  aumidAppIdentity,
  canonicalExecutablePath,
  executableAppIdentity,
  mergeAttributes,
  sharesIdentityAttribute,
  weakProcessAppIdentity,
} from '../src/app-identity.js'

describe('application identity', () => {
  it('derives one stable id per executable path regardless of case or separators', () => {
    const a = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const b = executableAppIdentity('c:/apps/editor.exe')
    expect(a.id).toMatch(/^[a-f0-9]{64}$/)
    expect(a.id).toBe(b.id)
    expect(a.name).toBe('Editor')
    expect(b.name).toBe('editor')
    expect(a.weak).toBeUndefined()
  })

  it('prefers the executable path and falls back to a weak process identity', () => {
    const strong = appIdentityFromProcess({ processName: 'Editor.exe', executablePath: 'C:\\Apps\\Editor.exe' })
    expect(strong).toMatchObject({ name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe' })
    expect(strong?.weak).toBeUndefined()

    const weak = appIdentityFromProcess({ processName: 'Editor.exe' })
    expect(weak?.weak).toBe(true)
    expect(weak?.executablePath).toBeUndefined()
    expect(weak?.id).toBe(weakProcessAppIdentity('editor.exe').id)

    expect(appIdentityFromProcess({ processName: '  ', executablePath: null })).toBeNull()
  })

  it('strips .exe and derives a fallback name from the path', () => {
    expect(weakProcessAppIdentity('  Notepad.exe ').name).toBe('Notepad')
    expect(appIdentityFromPath('C:\\Windows\\System32\\notepad.exe').name).toBe('notepad')
  })

  it('canonicalizes trailing separators and relative segments', () => {
    expect(canonicalExecutablePath('C:\\Apps\\\\Editor.exe')).toBe('c:\\apps\\editor.exe')
    expect(canonicalExecutablePath('C:/Apps/Sub/../Editor.exe')).toBe('c:\\apps\\editor.exe')
  })

  it('prefers a packaged/UWP AUMID while retaining path and package attributes', () => {
    const aumid = 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App'
    const path = 'C:\\Windows\\System32\\ApplicationFrameHost.exe'
    const identity = appIdentityFromProcess({
      processName: 'ApplicationFrameHost.exe',
      executablePath: path,
      aumid,
    })
    expect(identity).toMatchObject({
      id: aumidAppIdentity(aumid).id,
      executablePath: path,
      attributes: {
        'windows.aumid': [aumid.toLowerCase()],
        'windows.packageFamily': ['microsoft.windowscalculator_8wekyb3d8bbwe'],
      },
    })
    expect(identity?.attributes?.['windows.executablePath']).toBeUndefined()
    expect(identity?.name).toBe('Microsoft.WindowsCalculator')
    expect(identity?.weak).toBeUndefined()
  })

  it('treats AUMIDs as case-insensitive for the digest and matching attributes', () => {
    const lower = aumidAppIdentity('contoso.editor_abc!app', { nameHint: 'Editor.exe' })
    const upper = aumidAppIdentity('Contoso.Editor_ABC!App', { nameHint: 'Editor.exe' })
    expect(upper.id).toBe(lower.id)
    expect(sharesIdentityAttribute(lower, upper)).toBe(true)
    expect(upper.attributes).toEqual(lower.attributes)
    expect(() => aumidAppIdentity('   ')).toThrow(/AUMID/)
  })

  it('refuses ApplicationFrameHost windows that have no AUMID', () => {
    const path = 'C:\\Windows\\System32\\ApplicationFrameHost.exe'
    expect(appIdentityFromProcess({ processName: 'ApplicationFrameHost.exe', executablePath: path })).toBeNull()
    expect(appIdentityFromProcess({ processName: 'ApplicationFrameHost.exe' })).toBeNull()
  })

  it('matches legacy path identities with AUMID identities through shared attributes', () => {
    const path = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const packaged = aumidAppIdentity('Contoso.Editor_abc!App', {
      nameHint: 'Editor.exe',
      executablePath: 'C:\\Apps\\Editor.exe',
    })
    expect(path.id).not.toBe(packaged.id)
    expect(sharesIdentityAttribute(path, packaged)).toBe(true)
    expect(attributesOf(path)).toEqual({
      'windows.executablePath': ['c:\\apps\\editor.exe'],
    })
    const merged = mergeAttributes(path.attributes, packaged.attributes)
    expect(merged).toMatchObject({
      'windows.executablePath': ['c:\\apps\\editor.exe'],
      'windows.aumid': ['contoso.editor_abc!app'],
      'windows.packageFamily': ['contoso.editor_abc'],
    })
  })

  it('keeps two packaged apps distinct even when they share the frame host executable', () => {
    const path = 'C:\\Windows\\System32\\ApplicationFrameHost.exe'
    const calc = appIdentityFromProcess({
      processName: 'ApplicationFrameHost.exe',
      executablePath: path,
      aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
    })
    const notepad = appIdentityFromProcess({
      processName: 'ApplicationFrameHost.exe',
      executablePath: path,
      aumid: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
    })
    expect(calc?.id).not.toBe(notepad?.id)
    expect(sharesIdentityAttribute(calc!, notepad!)).toBe(false)

    const missingName = appIdentityFromProcess({
      executablePath: path,
      aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
    })
    expect(missingName?.attributes?.['windows.executablePath']).toBeUndefined()
    expect(missingName?.name).toBe('Microsoft.WindowsCalculator')
  })
})