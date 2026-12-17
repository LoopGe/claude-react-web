import { describe, expect, it } from 'vitest'
import {
  appIdentityFromPath,
  appIdentityFromProcess,
  canonicalExecutablePath,
  executableAppIdentity,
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
})