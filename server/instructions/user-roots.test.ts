import { describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveUserInstructionRoots, userInstructionDirKey } from './user-roots.js'
import {
  AGENTS_GLOBAL_DIR_KEY,
  USER_GLOBAL_DIR_KEY,
  instructionCandidateGroupKey,
  instructionGroupOfScopeDir,
  instructionScopeDirKey,
} from '../providers/native/vocabulary/instruction-files.js'

const fakeHome = join(tmpdir(), 'crw-user-roots-home')
const fakeStateDir = join(tmpdir(), 'crw-user-roots-state')

describe('resolveUserInstructionRoots', () => {
  it('orders the state dir before the shared ~/.agents root', () => {
    const roots = resolveUserInstructionRoots({ stateDir: fakeStateDir, home: fakeHome })
    expect(roots).toEqual([
      { dir: resolve(fakeStateDir), dirKey: 'user-global' },
      { dir: resolve(join(fakeHome, '.agents')), dirKey: 'agents-global' },
    ])
  })

  it('omits the state-dir root when absent or blank', () => {
    for (const stateDir of [undefined, '', '   ']) {
      const roots = resolveUserInstructionRoots({ stateDir, home: fakeHome })
      expect(roots).toEqual([{ dir: resolve(join(fakeHome, '.agents')), dirKey: AGENTS_GLOBAL_DIR_KEY }])
    }
  })

  it('deduplicates roots that resolve to the same directory, keeping state-dir identity', () => {
    const roots = resolveUserInstructionRoots({
      stateDir: join(fakeHome, '.agents'),
      home: fakeHome,
    })
    expect(roots).toEqual([{ dir: resolve(join(fakeHome, '.agents')), dirKey: USER_GLOBAL_DIR_KEY }])
  })
})

describe('userInstructionDirKey', () => {
  const roots = resolveUserInstructionRoots({ stateDir: fakeStateDir, home: fakeHome })

  it('maps each fixed root to its logical key and falls back for other user files', () => {
    expect(userInstructionDirKey(join(fakeStateDir, 'AGENTS.md'), roots)).toBe(USER_GLOBAL_DIR_KEY)
    expect(userInstructionDirKey(join(fakeHome, '.agents', 'AGENTS.md'), roots)).toBe(AGENTS_GLOBAL_DIR_KEY)
    expect(userInstructionDirKey(join(fakeHome, '.claude', 'CLAUDE.md'), roots)).toBe(USER_GLOBAL_DIR_KEY)
  })
})

describe('scope and group helpers', () => {
  it('keeps user-root keys distinct in scope keys while sharing one candidate group', () => {
    expect(instructionScopeDirKey(USER_GLOBAL_DIR_KEY, 'user')).toBe('user-global')
    expect(instructionScopeDirKey(AGENTS_GLOBAL_DIR_KEY, 'user')).toBe('agents-global')
    expect(instructionCandidateGroupKey(USER_GLOBAL_DIR_KEY, 'user')).toBe('user-global')
    expect(instructionCandidateGroupKey(AGENTS_GLOBAL_DIR_KEY, 'user')).toBe('user-global')
    expect(instructionGroupOfScopeDir('agents-global')).toBe('user-global')
    expect(instructionGroupOfScopeDir('user-global')).toBe('user-global')
  })

  it('escapes project directories that collide with reserved user keys', () => {
    expect(instructionScopeDirKey('user-global', 'project')).toBe('./user-global')
    expect(instructionScopeDirKey('agents-global', 'project')).toBe('./agents-global')
    expect(instructionScopeDirKey('packages/app', 'project')).toBe('packages/app')
    expect(instructionCandidateGroupKey('user-global', 'project')).toBe('./user-global')
    expect(instructionGroupOfScopeDir('./user-global')).toBe('./user-global')
  })
})