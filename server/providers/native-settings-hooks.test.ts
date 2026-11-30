// Settings-file hooks bridge loader (native-only plan Phase 3a) — the DSH
// hooks-claude-code contract: an EXPLICIT path, read once, command handlers
// only, native-trigger events only, one invalid matcher regex refuses the
// WHOLE file, an unreadable file refuses loudly but never blocks the session.

import { describe, expect, it, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSettingsFileHooks, BRIDGE_HOOK_EVENTS } from './native-settings-hooks.js'
import { SUPPORTED_HOOK_EVENTS, NATIVE_NO_TRIGGER_HOOK_EVENTS } from '../../shared/hooks.js'

const dirs: string[] = []
function plant(doc: unknown, raw?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-settings-hooks-'))
  dirs.push(dir)
  const file = join(dir, 'settings.json')
  writeFileSync(file, raw ?? JSON.stringify(doc), 'utf8')
  return file
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const commandGroup = (command: string, matcher?: string) => ({
  ...(matcher !== undefined ? { matcher } : {}),
  hooks: [{ type: 'command', command }],
})

describe('loadSettingsFileHooks', () => {
  it('loads command hooks from a settings.json hooks key', () => {
    const file = plant({ hooks: { PreToolUse: [commandGroup('echo hi', 'Bash')] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config.PreToolUse?.[0].hooks[0]).toMatchObject({ type: 'command', command: 'echo hi' })
    expect(r.config.PreToolUse?.[0].matcher).toBe('Bash')
  })

  it('loads a bare hooks.json map (no hooks key)', () => {
    const file = plant({ Stop: [commandGroup('echo done')] })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config.Stop?.[0].hooks[0]).toMatchObject({ type: 'command', command: 'echo done' })
  })

  it('skips non-command hook types with a warning', () => {
    const file = plant({
      hooks: {
        PreToolUse: [{
          hooks: [
            { type: 'command', command: 'echo keep' },
            { type: 'http', url: 'https://example.com/hook' },
            { type: 'prompt', prompt: 'judge' },
          ],
        }],
      },
    })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config.PreToolUse?.[0].hooks).toHaveLength(1)
    expect(r.warnings.join('\n')).toMatch(/http/)
    expect(r.warnings.join('\n')).toMatch(/prompt/)
  })

  it('drops a matcher group left empty after filtering, with a warning', () => {
    const file = plant({ hooks: { PreToolUse: [{ hooks: [{ type: 'agent', prompt: 'x' }] }] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config.PreToolUse ?? []).toHaveLength(0)
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it('skips events without a native trigger with a warning', () => {
    const file = plant({ hooks: { SessionEnd: [commandGroup('echo e')], Setup: [commandGroup('echo s')] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config.SessionEnd).toBeUndefined()
    expect(r.config.Setup).toBeUndefined()
    expect(r.warnings.join('\n')).toMatch(/SessionEnd/)
    expect(r.warnings.join('\n')).toMatch(/Setup/)
  })

  it('refuses the WHOLE file on one invalid matcher regex', () => {
    const file = plant({
      hooks: {
        PreToolUse: [commandGroup('echo good', 'Bash')],
        Stop: [commandGroup('echo bad', '[')],
      },
    })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('refuses an unreadable file without throwing', () => {
    const r = loadSettingsFileHooks(join(tmpdir(), 'native-settings-hooks-missing', 'nope.json'))
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('refuses invalid JSON without throwing', () => {
    const file = plant(null, '{not json')
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('refuses the whole file on a config validation error', () => {
    const file = plant({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 42 }] }] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('an empty document loads as an empty config', () => {
    const file = plant({})
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config).toEqual({})
  })

  it('the bridge set is exactly the supported events minus the no-trigger set (tracks the engine)', () => {
    const expected = SUPPORTED_HOOK_EVENTS.filter((e) => !NATIVE_NO_TRIGGER_HOOK_EVENTS.includes(e))
    expect([...BRIDGE_HOOK_EVENTS].sort()).toEqual([...expected].sort())
  })

  it('bridges the post-layer-1 events the engine dispatches', () => {
    const events = ['Notification', 'InstructionsLoaded', 'Elicitation', 'ElicitationResult', 'TaskCreated', 'TaskCompleted', 'WorktreeCreate', 'WorktreeRemove'] as const
    const hooks: Record<string, unknown> = {}
    for (const e of events) hooks[e] = [commandGroup('echo x')]
    const r = loadSettingsFileHooks(plant({ hooks }))
    expect(r.error).toBeUndefined()
    for (const e of events) expect(r.config[e]?.length, e).toBe(1)
    expect(r.warnings).toEqual([])
  })

  it('strips a UTF-8 BOM (Windows editors)', () => {
    const file = plant(null, '﻿' + JSON.stringify({ hooks: { Stop: [commandGroup('echo b')] } }))
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config.Stop?.[0].hooks[0]).toMatchObject({ type: 'command', command: 'echo b' })
  })

  it('refuses the whole file on a hook missing its type (validator territory)', () => {
    const file = plant({ hooks: { PreToolUse: [{ hooks: [{ command: 'echo x' }] }] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('a settings document without a hooks key bridges nothing with one clear warning', () => {
    const file = plant({ model: 'some-model', permissions: { allow: [] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config).toEqual({})
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toMatch(/no hooks/)
  })

  it('a settings document with a top-level array but no event keys is still no-hooks', () => {
    const file = plant({ model: 'some-model', additionalDirectories: ['/tmp'] })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.config).toEqual({})
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toMatch(/no hooks/)
  })

  it('a malformed bare map with known event keys refuses wholesale', () => {
    // A forgotten array wrapper: the value is an object, not matcher groups.
    const file = plant({ PreToolUse: { hooks: [{ type: 'command', command: 'echo x' }] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('an unknown string hook type refuses wholesale (a typo is not a skip)', () => {
    const file = plant({ hooks: { PreToolUse: [{ hooks: [{ type: 'comand', command: 'echo x' }] }] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('a typo’d event name refuses wholesale (not a no-trigger skip)', () => {
    const file = plant({ hooks: { StopFalure: [commandGroup('echo x')] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeDefined()
    expect(r.config).toEqual({})
  })

  it('an originally empty hooks array passes through without a filtering warning', () => {
    const file = plant({ hooks: { PreToolUse: [{ hooks: [] }] } })
    const r = loadSettingsFileHooks(file)
    expect(r.error).toBeUndefined()
    expect(r.warnings.join('\n')).not.toMatch(/left empty/)
  })
})
