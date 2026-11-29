// server/additional-directories.test.ts
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeAdditionalDirectories } from './additional-directories.js'

describe('normalizeAdditionalDirectories', () => {
  it('treats a missing or non-array value as "no extra directories"', () => {
    expect(normalizeAdditionalDirectories('/work/app', undefined)).toBeUndefined()
    expect(normalizeAdditionalDirectories('/work/app', null)).toBeUndefined()
    expect(normalizeAdditionalDirectories('/work/app', '/work/lib')).toBeUndefined()
    expect(normalizeAdditionalDirectories('/work/app', [''])).toBeUndefined()
    expect(normalizeAdditionalDirectories('/work/app', ['   '])).toBeUndefined()
  })

  it('resolves relative entries against the session cwd and keeps absolute ones', () => {
    expect(normalizeAdditionalDirectories('/work/app', ['../lib', '/opt/shared'])).toEqual([
      resolve('/work/lib'),
      resolve('/opt/shared'),
    ])
  })

  it('expands a leading ~ like the CLI does', () => {
    expect(normalizeAdditionalDirectories('/work/app', ['~/notes'])).toEqual([resolve(homedir(), 'notes')])
  })

  it('skips non-string entries and dedupes exact repeats', () => {
    expect(normalizeAdditionalDirectories('/work/app', ['/opt/a', 3, null, '/opt/a', ' /opt/b '])).toEqual([
      resolve('/opt/a'),
      resolve('/opt/b'),
    ])
  })

  it('falls back to the process cwd when the session cwd is unknown', () => {
    expect(normalizeAdditionalDirectories(undefined, ['rel'])).toEqual([resolve(process.cwd(), 'rel')])
  })
})
