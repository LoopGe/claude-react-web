import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import { PresetStore } from './preset-store.js'

const builtin = `version: 1
name: builtin-review
enabled: true
description: Built in
prompt: You review.
`

function makeStore(extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-preset-'))
  const store = new PresetStore({ stateDir: dir, builtins: [builtin, ...extra] })
  return { dir, store }
}
function writePreset(dir: string, file: string, text: string) {
  mkdirSync(join(dir, 'presets'), { recursive: true })
  writeFileSync(join(dir, 'presets', file), text, 'utf8')
}
function safePath(dir: string, name: string) {
  const prefix = name.trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60)
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8)
  return join(dir, 'presets', `${prefix}-${hash}.yml`)
}

describe('PresetStore read path', () => {
  it('loads built-ins and custom files', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'reviewer.yml', `version: 1\nname: reviewer\nenabled: true\ndescription: R\nprompt: P\n`)
    await store.load()
    expect(store.listPresets().map((p) => p.doc.name).sort()).toEqual(['builtin-review', 'reviewer'])
    expect(store.get('reviewer')?.prompt).toBe('P')
  })

  it('lets a custom preset shadow a built-in with the same name', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'shadow.yml', `version: 1\nname: builtin-review\nenabled: true\ndescription: Custom\nprompt: Custom prompt\n`)
    await store.load()
    expect(store.get('builtin-review')?.description).toBe('Custom')
    const records = store.listPresets().filter((p) => p.doc.name === 'builtin-review')
    expect(records.map((p) => p.source).sort()).toEqual(['builtin', 'custom'])
    const shadowedBuiltin = records.find((p) => p.source === 'builtin')
    expect(shadowedBuiltin?.path).toBeNull()
    expect(shadowedBuiltin?.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('shadowed by custom preset'),
      }),
    )
    expect(store.getEnabledDefinitions()['builtin-review']?.description).toBe('Custom')
  })

  it('reports a missing extends target and excludes the preset from the read surface', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'orphan.yml', `version: 1\nname: orphan\nenabled: true\ndescription: O\nprompt: P\ncomposition:\n  extends: nowhere\n`)
    await store.load()
    const resolved = store.resolveDoc('orphan')
    expect(resolved?.diagnostics.some((d) => d.severity === 'error' && d.message.includes('nowhere'))).toBe(true)
    expect(store.get('orphan')).toBeUndefined()
  })

  it('rejects an extends chain deeper than the supported limit', async () => {
    const { dir, store } = makeStore()
    for (let i = 0; i < 10; i++) {
      const parent = i < 9 ? `composition:\n  extends: depth-${i + 1}\n` : ''
      writePreset(
        dir,
        `depth-${i}.yml`,
        `version: 1\nname: depth-${i}\nenabled: true\ndescription: D${i}\nprompt: P\n${parent}`,
      )
    }
    await store.load()
    const resolved = store.resolveDoc('depth-0')
    expect(
      resolved?.diagnostics.some((d) => d.severity === 'error' && d.message.includes('exceeds 8 levels')),
    ).toBe(true)
    expect(store.get('depth-0')).toBeUndefined()
  })

  it('excludes broken files from the read surface but keeps diagnostics', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'broken.yml', 'version: 1\nname: broken\nenabled: true\n')
    await store.load()
    expect(store.get('broken')).toBeUndefined()
    expect(store.listPresets().find((p) => p.doc.name === 'broken')?.diagnostics.length).toBeGreaterThan(0)
  })

  it('resolves extends and rejects cycles', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'base.yml', `version: 1\nname: base\nenabled: true\ndescription: B\nprompt: P\ntools: [Read]\ncomposition:\n  toolServers:\n    git-tools: true\n`)
    writePreset(dir, 'child.yml', `version: 1\nname: child\nenabled: true\ndescription: C\nprompt: P\ntools: [Grep]\ncomposition:\n  extends: base\n  mcpServers: [github]\n`)
    await store.load()
    const resolved = store.resolveDoc('child')
    expect(resolved?.chain).toEqual(['base', 'child'])
    expect(resolved?.doc.tools).toEqual(['Grep'])
    expect(resolved?.doc.composition?.toolServers).toEqual({ 'git-tools': true })
    expect(resolved?.doc.composition?.mcpServers).toEqual(['github'])

    writePreset(dir, 'a.yml', `version: 1\nname: a\nenabled: true\ndescription: A\nprompt: P\ncomposition:\n  extends: b\n`)
    writePreset(dir, 'b.yml', `version: 1\nname: b\nenabled: true\ndescription: B\nprompt: P\ncomposition:\n  extends: a\n`)
    await store.syncFromDisk()
    expect(store.resolveDoc('a')?.diagnostics.some((d) => d.message.includes('cycle'))).toBe(true)
    expect(store.get('a')).toBeUndefined()
  })

  it('strips bookkeeping from getEnabledDefinitions and filters disabled', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'off.yml', `version: 1\nname: off\nenabled: false\ndescription: O\nprompt: P\n`)
    await store.load()
    const defs = store.getEnabledDefinitions()
    expect(Object.keys(defs)).toEqual(['builtin-review'])
    expect(defs['builtin-review']).not.toHaveProperty('name')
    expect(defs['builtin-review']).not.toHaveProperty('enabled')
  })

  it('keeps native-only hooks on get but strips them from the SDK payload', async () => {
    const { dir, store } = makeStore()
    writePreset(
      dir,
      'hooked.yml',
      `version: 1
name: hooked
enabled: true
description: H
prompt: P
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: echo hi
`,
    )
    await store.load()
    const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] }
    expect(store.get('hooked')?.hooks).toEqual(hooks)
    expect(store.getEnabledDefinitions().hooked).not.toHaveProperty('hooks')
  })

  it('ships a read-only built-in with the default permission mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-'))
    const store = new PresetStore({ stateDir: dir })
    await store.load()
    expect(store.get('read-only')).toMatchObject({
      name: 'read-only',
      enabled: true,
      tools: ['Read', 'Grep', 'Glob'],
      permissionMode: 'default',
    })
    expect(store.getPreset('read-only')?.source).toBe('builtin')
    expect(store.getPreset('read-only')?.path).toBeNull()
  })

  it('keeps the working built-in when a custom file with the same name is broken', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'shadow-broken.yml', 'version: 1\nname: builtin-review\nenabled: true\n')
    await store.load()
    expect(store.get('builtin-review')?.description).toBe('Built in')
    expect(store.listPresets().filter((p) => p.doc.name === 'builtin-review')[0]?.source).toBe('builtin')
    expect(store.listPresets().find((p) => p.path?.endsWith('shadow-broken.yml'))?.diagnostics.length).toBeGreaterThan(0)
  })
})

describe('PresetStore write path', () => {
  it('creates a minimal preset file and is immediately readable', async () => {
    const { dir, store } = makeStore()
    await store.load()
    const created = await store.createFromMinimal({ name: 'quick', description: 'Quick one' })
    expect(created.doc.prompt).toContain('quick')
    expect(existsSync(join(dir, 'presets'))).toBe(true)
    expect(store.get('quick')?.description).toBe('Quick one')
    expect(readFileSync(created.path!, 'utf8')).toContain('version: 1')
  })

  it('removes a custom preset and its file', async () => {
    const { store } = makeStore()
    await store.load()
    const created = await store.createFromMinimal({ name: 'remove-me', description: 'R' })
    expect(existsSync(created.path!)).toBe(true)
    await store.remove('remove-me')
    expect(existsSync(created.path!)).toBe(false)
    expect(store.get('remove-me')).toBeUndefined()
    expect(store.getPreset('remove-me')).toBeUndefined()
  })

  it('refuses to overwrite or remove a built-in', async () => {
    const { store } = makeStore()
    await store.load()
    await expect(
      store.write(
        'builtin-review',
        `version: 1\nname: builtin-review\nenabled: true\ndescription: Changed\nprompt: Changed.\n`,
      ),
    ).rejects.toThrow(/built-in and read-only/)
    await expect(store.remove('builtin-review')).rejects.toThrow(/built-in and read-only/)
  })

  it('rejects a save whose YAML name differs from the route name', async () => {
    const { store } = makeStore()
    await store.load()
    await expect(store.write('quick', `version: 1\nname: other\nenabled: true\ndescription: D\nprompt: P\n`)).rejects.toThrow()
  })

  it('migrates legacy agent-definitions.json once and keeps a backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-'))
    const legacy = { name: 'legacy', enabled: true, description: 'Old', prompt: 'Old prompt', createdAt: 1, updatedAt: 1, tools: ['Read'] }
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')
    const store = new PresetStore({ stateDir: dir, builtins: [] })
    await store.load()
    expect(store.get('legacy')?.tools).toEqual(['Read'])
    expect(existsSync(join(dir, 'agent-definitions.json.migrated'))).toBe(true)
    expect(existsSync(join(dir, 'agent-definitions.json'))).toBe(false)

    const second = new PresetStore({ stateDir: dir, builtins: [] })
    await second.load()
    expect(second.get('legacy')?.prompt).toBe('Old prompt')
  })

  it('skips a legacy agent whose name already belongs to a custom preset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-custom-'))
    const customPath = join(dir, 'presets', 'legacy-custom.yml')
    const customYaml = `version: 1\nname: legacy\nenabled: false\ndescription: Custom\nprompt: Keep me\n`
    mkdirSync(join(dir, 'presets'), { recursive: true })
    writeFileSync(customPath, customYaml, 'utf8')
    const legacy = { name: 'legacy', enabled: true, description: 'Old', prompt: 'Old prompt', createdAt: 1, updatedAt: 1 }
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')

    const store = new PresetStore({ stateDir: dir, builtins: [] })
    const result = await store.migrateLegacyDefinitions()
    expect(result).toEqual({
      migrated: [],
      skipped: [{ name: 'legacy', reason: 'a preset with this name already exists' }],
    })
    expect(readFileSync(customPath, 'utf8')).toBe(customYaml)
    expect(existsSync(safePath(dir, 'legacy'))).toBe(false)
    expect(existsSync(join(dir, 'agent-definitions.json.migrated'))).toBe(true)

    await store.load()
    expect(store.get('legacy')?.description).toBe('Custom')
    expect(store.get('legacy')?.enabled).toBe(false)
  })

  it('leaves a built-in intact when a legacy agent has the same name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-builtin-'))
    const legacy = {
      name: 'builtin-review',
      enabled: true,
      description: 'Legacy',
      prompt: 'Legacy prompt',
      createdAt: 1,
      updatedAt: 1,
    }
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')

    const store = new PresetStore({ stateDir: dir, builtins: [builtin] })
    const result = await store.migrateLegacyDefinitions()
    expect(result).toEqual({
      migrated: [],
      skipped: [{ name: 'builtin-review', reason: 'a preset with this name already exists' }],
    })
    expect(existsSync(safePath(dir, 'builtin-review'))).toBe(false)

    await store.load()
    expect(store.get('builtin-review')?.description).toBe('Built in')
    const records = store.listPresets().filter((preset) => preset.doc.name === 'builtin-review')
    expect(records.map((preset) => preset.source)).toEqual(['builtin'])
  })

  it('reports malformed legacy entries instead of dropping them silently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-malformed-'))
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([{ name: 'broken' }, 42]), 'utf8')

    const store = new PresetStore({ stateDir: dir, builtins: [] })
    const result = await store.migrateLegacyDefinitions()
    expect(result).toEqual({
      migrated: [],
      skipped: [
        { name: 'broken', reason: 'invalid agent definition shape' },
        { name: '#1', reason: 'invalid agent definition shape' },
      ],
    })
  })

  it('skips a legacy entry whose name cannot be written to a preset file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-invalid-'))
    const legacy = {
      name: 'bad\nname',
      enabled: true,
      description: 'Bad',
      prompt: 'Bad prompt',
      createdAt: 1,
      updatedAt: 1,
    }
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')

    const store = new PresetStore({ stateDir: dir, builtins: [] })
    const result = await store.migrateLegacyDefinitions()
    expect(result.migrated).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.name).toBe('bad\nname')
    expect(result.skipped[0]?.reason).toContain('invalid preset document')
    expect(existsSync(join(dir, 'presets'))).toBe(false)

    await store.load()
    expect(store.get('bad\nname')).toBeUndefined()
    expect(existsSync(join(dir, 'agent-definitions.json'))).toBe(false)
    expect(existsSync(join(dir, 'agent-definitions.json.migrated'))).toBe(true)
  })

  it('never overwrites an existing migration backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-backup-'))
    const legacy = { name: 'fresh', enabled: true, description: 'D', prompt: 'P', createdAt: 1, updatedAt: 1 }
    const json = JSON.stringify([legacy])
    writeFileSync(join(dir, 'agent-definitions.json'), json, 'utf8')
    writeFileSync(join(dir, 'agent-definitions.json.migrated'), 'older backup', 'utf8')

    const store = new PresetStore({ stateDir: dir, builtins: [] })
    await store.load()

    expect(readFileSync(join(dir, 'agent-definitions.json.migrated'), 'utf8')).toBe('older backup')
    expect(readFileSync(join(dir, 'agent-definitions.json.migrated.1'), 'utf8')).toBe(json)
    expect(existsSync(join(dir, 'agent-definitions.json'))).toBe(false)
    expect(store.get('fresh')?.prompt).toBe('P')
  })

  it('does not overwrite a different preset occupying the deterministic target path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-target-'))
    const target = safePath(dir, 'clash')
    const original = `version: 1\nname: different\nenabled: true\ndescription: Different\nprompt: Keep me\n`
    mkdirSync(join(dir, 'presets'), { recursive: true })
    writeFileSync(target, original, 'utf8')
    const legacy = {
      name: 'clash',
      enabled: true,
      description: 'Clash',
      prompt: 'Clash prompt',
      createdAt: 1,
      updatedAt: 1,
    }
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')

    const store = new PresetStore({ stateDir: dir, builtins: [] })
    const result = await store.migrateLegacyDefinitions()
    expect(result).toEqual({
      migrated: [],
      skipped: [{ name: 'clash', reason: 'target file already exists' }],
    })
    expect(readFileSync(target, 'utf8')).toBe(original)

    await store.load()
    expect(store.get('different')?.prompt).toBe('Keep me')
    expect(store.get('clash')).toBeUndefined()
  })

  it('keeps the legacy JSON in place when a migration write fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-preset-migrate-fail-'))
    const legacy = { name: 'blocked', enabled: true, description: 'D', prompt: 'P', createdAt: 1, updatedAt: 1 }
    writeFileSync(join(dir, 'agent-definitions.json'), JSON.stringify([legacy]), 'utf8')
    // A directory at the deterministic target makes the final rename fail.
    mkdirSync(safePath(dir, 'blocked'), { recursive: true })
    const store = new PresetStore({ stateDir: dir, builtins: [] })
    await store.load()
    expect(existsSync(join(dir, 'agent-definitions.json'))).toBe(true)
    expect(existsSync(join(dir, 'agent-definitions.json.migrated'))).toBe(false)
    expect(existsSync(join(dir, 'agent-definitions.json.migrated.1'))).toBe(false)
    expect(store.get('blocked')).toBeUndefined()
  })

  it('toggles enabled and keeps the preset name', async () => {
    const { store } = makeStore()
    await store.load()
    const created = await store.createFromMinimal({ name: 'toggle-me', description: 'T' })
    await store.setEnabled('toggle-me', false)
    expect(store.get('toggle-me')?.enabled).toBe(false)
    expect(store.getPreset('toggle-me')?.doc.name).toBe('toggle-me')
    expect(readFileSync(created.path!, 'utf8')).toContain('enabled: false')
    await expect(store.setEnabled('builtin-review', false)).rejects.toThrow()
  })

  it('updates an existing custom file in place instead of creating a second file', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'hand-named.yml', `version: 1\nname: hand-named\nenabled: true\ndescription: Old\nprompt: Old prompt\n`)
    await store.load()
    const updated = await store.write(
      'hand-named',
      `version: 1\nname: hand-named\nenabled: true\ndescription: New\nprompt: New prompt\n`,
    )
    expect(updated.path).toBe(join(dir, 'presets', 'hand-named.yml'))
    expect(updated.doc.description).toBe('New')
    expect(store.listPresets().filter((p) => p.doc.name === 'hand-named')).toHaveLength(1)
  })

  it('refuses to create or save over a file occupying the deterministic target path', async () => {
    const { dir, store } = makeStore()
    const target = safePath(dir, 'occupied')
    const original = `version: 1\nname: hand-named\nenabled: true\ndescription: Hand\nprompt: Keep me\n`
    mkdirSync(join(dir, 'presets'), { recursive: true })
    writeFileSync(target, original, 'utf8')
    await store.load()

    await expect(store.createFromMinimal({ name: 'occupied', description: 'O' })).rejects.toThrow(
      /already occupied/,
    )
    await expect(
      store.write('occupied', `version: 1\nname: occupied\nenabled: true\ndescription: O\nprompt: P\n`),
    ).rejects.toThrow(/already occupied/)
    expect(readFileSync(target, 'utf8')).toBe(original)
    expect(store.get('hand-named')?.prompt).toBe('Keep me')
  })
})

describe('PresetStore read surface', () => {
  it('returns a valid disabled preset from get/list but not from getEnabledDefinitions', async () => {
    const { dir, store } = makeStore()
    writePreset(dir, 'off.yml', `version: 1\nname: off\nenabled: false\ndescription: O\nprompt: P\n`)
    await store.load()
    expect(store.get('off')).toMatchObject({ name: 'off', enabled: false })
    expect(store.list().map((def) => def.name).sort()).toEqual(['builtin-review', 'off'])
    expect(store.getEnabledDefinitions()).not.toHaveProperty('off')
  })

  it('satisfies the native agent read surface', async () => {
    const { store } = makeStore()
    await store.load()
    const surface: AgentStoreReadSurface = store
    expect(surface.list()).toHaveLength(1)
    expect(surface.get('builtin-review')).toMatchObject({ name: 'builtin-review', enabled: true })
    expect(surface.has('builtin-review')).toBe(true)
    expect(surface.getEnabledDefinitions()).toHaveProperty('builtin-review')
  })
})
