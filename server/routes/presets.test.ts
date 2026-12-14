import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildPresetsRouter } from './presets.js'
import { PresetStore } from '../preset-store.js'
import { createPresetResolver } from '../preset-resolver.js'
import { tempDir, rmRf, json } from '../__test-utils__/index.js'

const BASE = '/api/presets'

const BUILTIN = `version: 1
name: builtin-agent
enabled: true
description: Built in
prompt: You are built in.
`

const PORTS = {
  selectionTokens: () => ['plugin@market'],
  toolServerNames: () => ['git-tools'],
  mcpServerNames: () => ['github'],
}

function presetYaml(name: string, description = `${name} description`, extra = ''): string {
  return `version: 1
name: ${name}
enabled: true
description: ${description}
prompt: You are ${name}.
${extra}`
}

const REVIEWER = presetYaml(
  'reviewer',
  'Reviews code',
  `composition:
  toolServers:
    git-tools: true
  contributionSources: [plugin@market]
  mcpServers: [github]
  thinking: adaptive
`,
)

const jsonReq = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('preset routes', () => {
  let dir: string
  let store: PresetStore
  let app: Hono
  let changes: number

  beforeEach(async () => {
    dir = tempDir('preset-routes')
    store = new PresetStore({ stateDir: dir, builtins: [BUILTIN] })
    await store.load()
    changes = 0
    app = new Hono()
    app.route(BASE, buildPresetsRouter(store, createPresetResolver(store, PORTS), () => { changes += 1 }))
  })

  afterEach(() => {
    rmRf(dir)
  })

  describe('GET /', () => {
    it('lists built-in and custom presets', async () => {
      await store.createFromMinimal({ name: 'reviewer', description: 'Reviews code', prompt: 'You review.' })
      const res = await app.request(BASE)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.diagnostics).toEqual([])
      const presets = body.presets as Array<Record<string, unknown>>
      expect(presets.find((preset) => preset.name === 'builtin-agent')).toMatchObject({
        source: 'builtin',
        enabled: true,
      })
      expect(presets.find((preset) => preset.name === 'reviewer')).toMatchObject({
        source: 'custom',
        description: 'Reviews code',
        enabled: true,
      })
    })

    it('lists broken files with their diagnostics', async () => {
      writeFileSync(
        join(store.presetsDir, 'broken.yml'),
        'version: 1\nname: broken\nenabled: true\ndescription: Broken prompt\nprompt: ""\n',
        'utf8',
      )
      await store.syncFromDisk()

      const res = await app.request(BASE)
      expect(res.status).toBe(200)
      const presets = (await json(res)).presets as Array<Record<string, unknown>>
      const broken = presets.find((preset) => preset.name === 'broken')
      expect(broken?.source).toBe('custom')
      expect((broken?.diagnostics as unknown[]).length).toBeGreaterThan(0)
    })

    it('dedupes a built-in shadowed by a custom preset', async () => {
      writeFileSync(
        join(store.presetsDir, 'shadow.yml'),
        presetYaml('builtin-agent', 'Custom shadow'),
        'utf8',
      )
      await store.syncFromDisk()

      const res = await app.request(BASE)
      expect(res.status).toBe(200)
      const presets = (await json(res)).presets as Array<Record<string, unknown>>
      const matches = presets.filter((preset) => preset.name === 'builtin-agent')
      expect(matches).toHaveLength(1)
      expect(matches[0]).toMatchObject({
        name: 'builtin-agent',
        source: 'custom',
        description: 'Custom shadow',
      })
      const messages = (matches[0].diagnostics as Array<Record<string, unknown>>).map(
        (diagnostic) => diagnostic.message,
      )
      expect(messages).toContain('shadowed by custom preset "builtin-agent"')
    })

    it('dedupes two custom files declaring the same name', async () => {
      writeFileSync(join(store.presetsDir, 'first.yml'), presetYaml('twin', 'First twin'), 'utf8')
      writeFileSync(join(store.presetsDir, 'second.yml'), presetYaml('twin', 'Second twin'), 'utf8')
      await store.syncFromDisk()

      const res = await app.request(BASE)
      expect(res.status).toBe(200)
      const presets = (await json(res)).presets as Array<Record<string, unknown>>
      const matches = presets.filter((preset) => preset.name === 'twin')
      expect(matches).toHaveLength(1)
      expect(matches[0]).toMatchObject({
        name: 'twin',
        source: 'custom',
        description: 'First twin',
      })
      const messages = (matches[0].diagnostics as Array<Record<string, unknown>>).map(
        (diagnostic) => diagnostic.message,
      )
      expect(messages.some((message) => String(message).includes('duplicate preset name "twin"'))).toBe(true)
    })

    it('surfaces a missing extends target as an error diagnostic', async () => {
      const res = await app.request(BASE, jsonReq('POST', {
        yaml: presetYaml('orphan', 'Orphan', 'composition:\n  extends: missing-teamplate\n'),
      }))
      expect(res.status).toBe(201)

      const list = await app.request(BASE)
      expect(list.status).toBe(200)
      const presets = (await json(list)).presets as Array<Record<string, unknown>>
      const orphan = presets.find((preset) => preset.name === 'orphan')
      expect(orphan).toBeDefined()
      const errors = (orphan?.diagnostics as Array<Record<string, unknown>>).filter(
        (diagnostic) => diagnostic.severity === 'error',
      )
      expect(errors.some((diagnostic) => String(diagnostic.message).includes('missing-teamplate'))).toBe(true)
    })

    it('surfaces unknown composition references as error diagnostics', async () => {
      const res = await app.request(BASE, jsonReq('POST', {
        yaml: presetYaml('bad-ref', 'Bad ref', 'composition:\n  mcpServers: [nope]\n'),
      }))
      expect(res.status).toBe(201)

      const list = await app.request(BASE)
      expect(list.status).toBe(200)
      const presets = (await json(list)).presets as Array<Record<string, unknown>>
      const badRef = presets.find((preset) => preset.name === 'bad-ref')
      expect(badRef).toBeDefined()
      const errors = (badRef?.diagnostics as Array<Record<string, unknown>>).filter(
        (diagnostic) => diagnostic.severity === 'error',
      )
      expect(errors.some((diagnostic) => String(diagnostic.message).includes('nope'))).toBe(true)
    })
  })

  describe('GET /:name', () => {
    it('returns the record, raw YAML and diagnostics', async () => {
      await app.request(BASE, jsonReq('POST', { yaml: REVIEWER }))
      const res = await app.request(`${BASE}/reviewer`)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect((body.preset as Record<string, unknown>).name).toBe('reviewer')
      expect(body.yaml).toBe(REVIEWER)
      expect(body.diagnostics).toEqual([])
    })

    it('reads a broken record so the editor can repair it', async () => {
      const brokenYaml = 'version: 1\nname: broken\nenabled: true\ndescription: Broken prompt\nprompt: ""\n'
      writeFileSync(join(store.presetsDir, 'broken.yml'), brokenYaml, 'utf8')
      await store.syncFromDisk()

      const res = await app.request(`${BASE}/broken`)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect((body.preset as Record<string, unknown>).name).toBe('broken')
      expect(body.yaml).toBe(brokenYaml)
      expect((body.diagnostics as unknown[]).length).toBeGreaterThan(0)
    })

    it('returns a missing extends target as an error diagnostic', async () => {
      await app.request(BASE, jsonReq('POST', {
        yaml: presetYaml('orphan', 'Orphan', 'composition:\n  extends: missing-teamplate\n'),
      }))

      const res = await app.request(`${BASE}/orphan`)
      expect(res.status).toBe(200)
      const diagnostics = (await json(res)).diagnostics as Array<Record<string, unknown>>
      expect(
        diagnostics.some(
          (diagnostic) =>
            diagnostic.severity === 'error' && String(diagnostic.message).includes('missing-teamplate'),
        ),
      ).toBe(true)
    })

    it('returns unknown composition references as error diagnostics', async () => {
      await app.request(BASE, jsonReq('POST', {
        yaml: presetYaml('bad-ref', 'Bad ref', 'composition:\n  mcpServers: [nope]\n'),
      }))

      const res = await app.request(`${BASE}/bad-ref`)
      expect(res.status).toBe(200)
      const diagnostics = (await json(res)).diagnostics as Array<Record<string, unknown>>
      expect(
        diagnostics.some(
          (diagnostic) => diagnostic.severity === 'error' && String(diagnostic.message).includes('nope'),
        ),
      ).toBe(true)
    })

    it('404s an unknown preset', async () => {
      const res = await app.request(`${BASE}/nope`)
      expect(res.status).toBe(404)
    })
  })

  describe('POST /', () => {
    it('creates from the minimal dialog shape and returns 201', async () => {
      const res = await app.request(BASE, jsonReq('POST', {
        name: 'reviewer',
        description: 'Reviews code',
        prompt: 'You review.',
      }))
      expect(res.status).toBe(201)
      const preset = (await json(res)).preset as Record<string, unknown>
      expect(preset).toMatchObject({ name: 'reviewer', source: 'custom', enabled: true })

      const files = readdirSync(store.presetsDir).filter((file) => file.endsWith('.yml'))
      expect(files).toHaveLength(1)
      expect(store.get('reviewer')?.name).toBe('reviewer')
    })

    it('creates from YAML and returns 201', async () => {
      const res = await app.request(BASE, jsonReq('POST', { yaml: REVIEWER }))
      expect(res.status).toBe(201)
      expect((await json(res)).preset).toMatchObject({ name: 'reviewer', source: 'custom' })
      expect(store.get('reviewer')?.prompt).toBe('You are reviewer.')
    })

    it('409s a duplicate name', async () => {
      await app.request(BASE, jsonReq('POST', { name: 'reviewer', description: 'Reviews code', prompt: 'You review.' }))
      const res = await app.request(BASE, jsonReq('POST', { name: 'reviewer', description: 'Other', prompt: 'Other.' }))
      expect(res.status).toBe(409)
    })

    it('400s invalid YAML with diagnostics and writes nothing', async () => {
      const res = await app.request(BASE, jsonReq('POST', {
        yaml: 'version: 1\nname: bad\nenabled: true\ndescription: Bad\nprompt: ""\n',
      }))
      expect(res.status).toBe(400)
      expect(((await json(res)).diagnostics as unknown[]).length).toBeGreaterThan(0)
      expect(store.getPreset('bad')).toBeUndefined()
    })
  })

  describe('PUT /:name', () => {
    beforeEach(async () => {
      await app.request(BASE, jsonReq('POST', { yaml: REVIEWER }))
    })

    it('updates YAML and returns the summary', async () => {
      const updated = presetYaml('reviewer', 'Updated description')
      const res = await app.request(`${BASE}/reviewer`, jsonReq('PUT', { yaml: updated }))
      expect(res.status).toBe(200)
      expect((await json(res)).preset).toMatchObject({ name: 'reviewer', description: 'Updated description' })
      expect(store.getPreset('reviewer')?.yaml).toBe(updated)
    })

    it('400s invalid YAML and leaves the old file unchanged', async () => {
      const res = await app.request(`${BASE}/reviewer`, jsonReq('PUT', {
        yaml: 'version: 1\nname: reviewer\nenabled: true\ndescription: Broken\nprompt: ""\n',
      }))
      expect(res.status).toBe(400)
      expect(((await json(res)).diagnostics as unknown[]).length).toBeGreaterThan(0)
      expect(store.getPreset('reviewer')?.yaml).toBe(REVIEWER)
    })

    it('400s YAML that renames the preset', async () => {
      const res = await app.request(`${BASE}/reviewer`, jsonReq('PUT', { yaml: presetYaml('other') }))
      expect(res.status).toBe(400)
      expect(store.getPreset('reviewer')?.yaml).toBe(REVIEWER)
    })

    it('404s an unknown preset', async () => {
      const res = await app.request(`${BASE}/nope`, jsonReq('PUT', { yaml: presetYaml('nope') }))
      expect(res.status).toBe(404)
    })

    it('403s a built-in preset', async () => {
      const res = await app.request(`${BASE}/builtin-agent`, jsonReq('PUT', { yaml: presetYaml('builtin-agent') }))
      expect(res.status).toBe(403)
    })
  })

  describe('PATCH /:name', () => {
    beforeEach(async () => {
      await app.request(BASE, jsonReq('POST', { yaml: REVIEWER }))
    })

    it('toggles enabled and persists the flag', async () => {
      const res = await app.request(`${BASE}/reviewer`, jsonReq('PATCH', { enabled: false }))
      expect(res.status).toBe(200)
      expect((await json(res)).preset).toMatchObject({ name: 'reviewer', enabled: false })
      expect(store.getPreset('reviewer')?.doc.enabled).toBe(false)
      expect(store.get('reviewer')?.enabled).toBe(false)
    })

    it('403s a built-in preset', async () => {
      const res = await app.request(`${BASE}/builtin-agent`, jsonReq('PATCH', { enabled: false }))
      expect(res.status).toBe(403)
    })

    it('400s a non-boolean flag', async () => {
      const res = await app.request(`${BASE}/reviewer`, jsonReq('PATCH', { enabled: 'no' }))
      expect(res.status).toBe(400)
    })

    it('404s an unknown preset', async () => {
      const res = await app.request(`${BASE}/nope`, jsonReq('PATCH', { enabled: false }))
      expect(res.status).toBe(404)
    })
  })

  describe('DELETE /:name', () => {
    beforeEach(async () => {
      await app.request(BASE, jsonReq('POST', { yaml: REVIEWER }))
    })

    it('deletes a custom preset with 204', async () => {
      const res = await app.request(`${BASE}/reviewer`, { method: 'DELETE' })
      expect(res.status).toBe(204)
      expect(store.getPreset('reviewer')).toBeUndefined()
    })

    it('403s a built-in preset', async () => {
      const res = await app.request(`${BASE}/builtin-agent`, { method: 'DELETE' })
      expect(res.status).toBe(403)
      expect(store.getPreset('builtin-agent')).toBeDefined()
    })

    it('404s an unknown preset', async () => {
      const res = await app.request(`${BASE}/nope`, { method: 'DELETE' })
      expect(res.status).toBe(404)
    })
  })

  describe('POST /validate', () => {
    it('returns diagnostics for invalid YAML without writing', async () => {
      const res = await app.request(`${BASE}/validate`, jsonReq('POST', {
        yaml: 'version: 1\nname: bad\nenabled: true\ndescription: Bad\nprompt: ""\n',
      }))
      expect(res.status).toBe(200)
      expect(((await json(res)).diagnostics as unknown[]).length).toBeGreaterThan(0)
      expect(store.getPreset('bad')).toBeUndefined()
      expect(readdirSync(store.presetsDir)).toHaveLength(0)
    })

    it('returns an empty diagnostic list for valid YAML', async () => {
      const res = await app.request(`${BASE}/validate`, jsonReq('POST', { yaml: REVIEWER }))
      expect(res.status).toBe(200)
      expect((await json(res)).diagnostics).toEqual([])
      expect(store.getPreset('reviewer')).toBeUndefined()
    })
  })

  describe('GET /:name/resolved', () => {
    it('returns the compiled definition and session mapping', async () => {
      await app.request(BASE, jsonReq('POST', { yaml: REVIEWER }))
      const res = await app.request(`${BASE}/reviewer/resolved`)
      expect(res.status).toBe(200)
      const preset = (await json(res)).preset as Record<string, unknown>
      expect(preset.name).toBe('reviewer')
      expect((preset.definition as Record<string, unknown>).prompt).toBe('You are reviewer.')
      expect(preset.session).toEqual({
        firstPartyTools: { 'git-tools': true },
        enabledPlugins: ['plugin@market'],
        enabledMcpServers: ['github'],
        thinking: 'adaptive',
      })
    })

    it('400s unknown composition references with diagnostics', async () => {
      await app.request(BASE, jsonReq('POST', {
        yaml: presetYaml('bad-ref', 'Bad ref', 'composition:\n  mcpServers: [missing]\n'),
      }))
      const res = await app.request(`${BASE}/bad-ref/resolved`)
      expect(res.status).toBe(400)
      const diagnostics = (await json(res)).diagnostics as Array<Record<string, unknown>>
      expect(diagnostics.some((diagnostic) => String(diagnostic.message).includes('missing'))).toBe(true)
    })

    it('400s a broken extends chain', async () => {
      await app.request(BASE, jsonReq('POST', {
        yaml: presetYaml('orphan', 'Orphan', 'composition:\n  extends: absent\n'),
      }))
      const res = await app.request(`${BASE}/orphan/resolved`)
      expect(res.status).toBe(400)
      expect(((await json(res)).diagnostics as unknown[]).length).toBeGreaterThan(0)
    })

    it('404s an unknown preset', async () => {
      const res = await app.request(`${BASE}/nope/resolved`)
      expect(res.status).toBe(404)
    })
  })

  describe('settings notification', () => {
    it('fires onChange for writes and not for reads', async () => {
      await app.request(BASE)
      await app.request(`${BASE}/reviewer`)
      expect(changes).toBe(0)

      await app.request(BASE, jsonReq('POST', { name: 'reviewer', description: 'Reviews code', prompt: 'You review.' }))
      expect(changes).toBe(1)

      await app.request(`${BASE}/reviewer`, jsonReq('PUT', { yaml: presetYaml('reviewer') }))
      expect(changes).toBe(2)

      await app.request(`${BASE}/reviewer`, jsonReq('PATCH', { enabled: false }))
      expect(changes).toBe(3)

      await app.request(`${BASE}/reviewer`, { method: 'DELETE' })
      expect(changes).toBe(4)
    })
  })
})