import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { buildProfilesRouter } from './profiles.js'
import { createErrorHandler } from '../errors.js'
import { loadConfig } from '../config.js'

// The test route dynamically imports the real probe; stub it so these tests
// assert which model the route asks it to test, without touching the network.
vi.mock('../config-test-connection.js', () => ({
  testConnection: vi.fn(async () => ({ status: 200, body: { ok: true } })),
}))

function appWith(configDir: string) {
  const app = new Hono()
  app.onError(createErrorHandler('[profiles]'))
  app.route('/', buildProfilesRouter(configDir))
  return app
}

describe('profiles router', () => {
  it('round-trips CRUD and masks tokens', async () => {
    // Use a temp dir seeded with a Default profile via fs (same as config tests).
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-routes-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'default', name: 'Default', authToken: 'sk-ant-abcdef', baseUrl: 'https://api.anthropic.com', modelList: ['m1'], recapModel: 'r' }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)

    const created = await app.request('/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second', authToken: 'tok-two', baseUrl: 'https://gw2', modelList: ['m2'] }),
    })
    expect(created.status).toBe(201)
    const createdJson = (await created.json()) as { profile: { id: string; authTokenMasked: string } }
    expect(createdJson.profile.id).toBeTruthy()
    expect(createdJson.profile.authTokenMasked).toBe('****-two')

    const list = (await (await app.request('/profiles')).json()) as { profiles: Array<{ authTokenMasked: string }> }
    expect(list.profiles).toHaveLength(2)
    expect(list.profiles[0].authTokenMasked).toBe('****cdef')

    const del = await app.request('/profiles/default', { method: 'DELETE' })
    expect(del.status).toBe(400) // active profile cannot be deleted
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('templates an all-blank modelList from the active profile instead of storing []', async () => {
    // A stored `modelList: []` reads back as absent, so the reader would
    // substitute the hardcoded DEFAULT ids — unroutable on a third-party
    // gateway. POST is the third writer of this field; PUT /profiles/:id 400s
    // on an empty list and /config/setup filters first.
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-blank-models-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'default', name: 'Default', authToken: 'sk-ant-abcdef', baseUrl: 'https://api.anthropic.com', modelList: ['gw/model-x'], recapModel: 'r' }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)
    // POST /profiles templates the missing fields from the ACTIVE profile, which
    // it reads off the live config — so this fixture has to be loaded, not just
    // written. (Sibling tests get this for free from an earlier write's
    // applyParsedConfig; this one must not depend on that ordering.)
    await loadConfig(dir)

    const created = await app.request('/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second', modelList: ['', '   '] }),
    })
    expect(created.status).toBe(201)

    const written = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8')) as {
      profiles: { name: string; modelList: string[] }[]
    }
    expect(written.profiles.find((p) => p.name === 'Second')?.modelList).toEqual(['gw/model-x'])
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('clears the recap model when the client sends null ("(default)")', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    // Namespace import, not destructuring: `config` is a reassigned `let`
    // binding, so a destructured copy would keep pointing at the object from
    // an earlier test's loadConfig.
    const configMod = await import('../config.js')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-clear-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/model-a'],        recapModel: 'vendor/recap',
      }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)

    // src/components/ProfilesSettingsTab.tsx sends `recapModel: <id> || null`,
    // so picking "(default)" in the dropdown arrives here as null.
    const res = await app.request('/profiles/default', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recapModel: null }),
    })
    expect(res.status).toBe(200)

    const onDisk = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8'))
    expect(onDisk.profiles[0].recapModel).toBe('')
    // And the reloaded config resolves it to "use the session's model",
    // instead of the old behaviour of skipping null and keeping 'vendor/recap'.
    expect(configMod.config.recapModel).toBe('')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('treats an explicit null recap model on create as unset, like PUT does', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-create-null-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/model-a'],        recapModel: 'vendor/inherited',
      }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)

    // The settings tab's convention is `value || null`, so a create call can
    // legitimately carry null for "unset" — it must not silently inherit the
    // active profile's model (that is what "absent" means).
    const res = await app.request('/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second', recapModel: null }),
    })
    expect(res.status).toBe(201)
    const onDisk = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8'))
    expect(onDisk.profiles[1].recapModel).toBe('')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('rejects the required fields when sent blank', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-required-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/model-a'],
        recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)
    const put = (body: Record<string, unknown>) =>
      app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    // The required fields reject an explicit blank instead of silently
    // keeping the old value while the card shows the field cleared.
    expect((await put({ baseUrl: null })).status).toBe(400)
    expect((await put({ baseUrl: '   ' })).status).toBe(400)
    expect((await put({ modelList: null })).status).toBe(400)
    expect((await put({ modelList: [] })).status).toBe(400)
    expect((await put({ name: '' })).status).toBe(400)

    // …and the failures left the stored profile untouched.
    const afterRejects = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8'))
    expect(afterRejects.profiles[0].baseUrl).toBe('https://gw.example')
    expect(afterRejects.profiles[0].modelList).toEqual(['vendor/model-a'])
    expect(afterRejects.profiles[0].name).toBe('Gateway')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('probes the profile model by default and the sentinel when asked for none', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const { testConnection } = await import('../config-test-connection.js')
    const mockProbe = vi.mocked(testConnection)
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-probe-model-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/model-a'], recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)

    mockProbe.mockClear()
    await app.request('/profiles/default/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(mockProbe.mock.calls[0][2]).toMatchObject({ model: 'vendor/model-a' })

    mockProbe.mockClear()
    await app.request('/profiles/default/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: '' }),
    })
    // '' is the "unset" convention, so it must mean "no model" (the free
    // sentinel probe), not "fall back to modelList[0]".
    expect(mockProbe.mock.calls[0][2]).toMatchObject({ model: '' })
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('preserves model context windows when an edit does not touch them', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const configMod = await import('../config.js')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-context-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/a'], recapModel: '',
        modelContextWindows: { 'vendor/a': 1_000_000, 'vendor/b': 128_000 },
      }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)

    const res = await app.request('/profiles/default', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed' }),
    })
    expect(res.status).toBe(200)

    const onDisk = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8'))
    expect(onDisk.profiles[0].modelContextWindows).toEqual({ 'vendor/a': 1_000_000, 'vendor/b': 128_000 })
    expect(configMod.config.profiles[0].modelContextWindows).toEqual({ 'vendor/a': 1_000_000, 'vendor/b': 128_000 })
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('deletes every copy when two raw entries share an id', async () => {
    // The reader resolves the LAST copy (dedup, last wins). Removing only that
    // index would leave a shadowed duplicate that the id still resolves to, so
    // the delete would report success while GET /profiles kept listing it.
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-dup-id-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [
        { id: 'default', name: 'Default', authToken: 'sk-ant-abcdef', baseUrl: 'https://api.anthropic.com', modelList: ['m1'], recapModel: 'r' },
        { id: 'p_b', name: 'B-first', authToken: 't1', baseUrl: 'https://gw', modelList: ['m1'], recapModel: '' },
        { id: 'p_b', name: 'B-second', authToken: 't2', baseUrl: 'https://gw', modelList: ['m1'], recapModel: '' },
      ],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)
    await loadConfig(dir)

    const del = await app.request('/profiles/p_b', { method: 'DELETE' })
    expect(del.status).toBe(200)

    const listed = (await (await app.request('/profiles')).json()) as { profiles: { id: string }[] }
    expect(listed.profiles.map((p) => p.id)).toEqual(['default'])
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('edits and deletes the entry a padded raw id resolves to', async () => {
    // The coercion TRIMS ids, so GET /profiles lists 'p_two' while the raw entry
    // reads ' p_two '. Hand-matching the raw string 404s the edit and silently
    // no-ops the delete — a profile the UI shows but can never change.
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-padded-id-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [
        { id: 'default', name: 'Default', authToken: 'sk-ant-abcdef', baseUrl: 'https://api.anthropic.com', modelList: ['m1'], recapModel: 'r' },
        { id: ' p_two ', name: 'Second', authToken: 'tok-two', baseUrl: 'https://gw2', modelList: ['m2'], recapModel: '' },
      ],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)
    await loadConfig(dir)

    const put = await app.request('/profiles/p_two', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed' }),
    })
    expect(put.status).toBe(200)

    const del = await app.request('/profiles/p_two', { method: 'DELETE' })
    expect(del.status).toBe(200)

    const written = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8')) as {
      profiles: { id: string; name: string }[]
    }
    // The padded entry is the one that was renamed and removed.
    expect(written.profiles).toHaveLength(1)
    expect(written.profiles[0].id).toBe('default')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('rejects a non-object body without a 500, and writes nothing', async () => {
    // safeJson returns `null` for a JSON `null` body, so every handler that
    // dereferences `body.<field>` used to throw a TypeError → opaque 500. This
    // covers all four body-taking handlers in this router, plus the arms beyond
    // `null`: PUT used to accept `[]` as a silent no-op write (200 ok).
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-null-body-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'default', name: 'Default', authToken: 'sk-ant-abcdef', baseUrl: 'https://api.anthropic.com', modelList: ['m1'], recapModel: 'r' }],
      activeProfileId: 'default',
    }))
    const original = await fs.readFile(join(dir, 'config.json'), 'utf8')
    const app = appWith(dir)
    await loadConfig(dir)

    try {
      const send = (path: string, method: string, body?: string) => app.request(path, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body }),
      })

      for (const bad of ['null', '[]', '"x"', '42']) {
        for (const [path, method] of [
          ['/profiles', 'POST'],
          ['/profiles/default', 'PUT'],
          ['/profiles/activate', 'POST'],
          ['/profiles/default/test', 'POST'],
        ] as const) {
          const res = await send(path, method, bad)
          expect(res.status, `${method} ${path} with ${bad}`).toBe(400)
          expect(((await res.json()) as { error: string }).error)
            .toMatch(/must be a JSON object/)
        }
      }

      // A rejected write must not have touched the file.
      expect(await fs.readFile(join(dir, 'config.json'), 'utf8')).toBe(original)

      // The test endpoint still accepts a MISSING body — its long-standing
      // leniency ("no body is fine") means "probe the saved credentials".
      expect((await send('/profiles/default/test', 'POST')).status).toBe(200)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('profiles router: POST /profiles template', () => {
  /** Seed a config.json with the given profiles and load it, returning the
   *  app under test. The POST route reads `active` off the LIVE config, so
   *  every template test needs loadConfig — same reason the blank-modelList
   *  sibling above loads explicitly. */
  async function seed(profiles: unknown[], activeProfileId = 'default') {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-template-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({ profiles, activeProfileId }))
    await loadConfig(dir)
    const app = appWith(dir)
    const readDisk = async () =>
      JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8')) as {
        profiles: Array<Record<string, unknown>>
      }
    const cleanup = () => fs.rm(dir, { recursive: true, force: true })
    return { app, readDisk, cleanup }
  }

  const ACTIVE = {
    id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
    modelList: ['active/model-a'],    recapModel: 'active-recap',
  }

  it('copies non-credential fields from the named profile when template is a profile id', async () => {
    const OTHER = {
      id: 'p_other', name: 'Other', authToken: 'sk-other', baseUrl: 'https://other.example',
      modelList: ['other/model-1', 'other/model-2'],
      recapModel: 'other-recap',
    }
    const { app, readDisk, cleanup } = await seed([ACTIVE, OTHER])
    try {
      const res = await app.request('/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Third', template: 'p_other' }),
      })
      expect(res.status).toBe(201)

      const onDisk = await readDisk()
      const created = onDisk.profiles.find((p) => p.name === 'Third')
      expect(created).toBeDefined()
      // Everything the template carries except its credentials.
      expect(created?.baseUrl).toBe('https://other.example')
      expect(created?.modelList).toEqual(['other/model-1', 'other/model-2'])
      expect(created?.recapModel).toBe('other-recap')
      // The token is NEVER templated — the user must type one.
      expect(created?.authToken).toBe('')
    } finally {
      await cleanup()
    }
  })

  it('templates from the active profile when template is "active" or absent', async () => {
    const { app, readDisk, cleanup } = await seed([ACTIVE])
    try {
      for (const body of [{ name: 'ViaActive', template: 'active' }, { name: 'ViaAbsent' }]) {
        const res = await app.request('/profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(201)
      }

      const onDisk = await readDisk()
      for (const name of ['ViaActive', 'ViaAbsent']) {
        const created = onDisk.profiles.find((p) => p.name === name)
        expect(created?.baseUrl, name).toBe('https://gw.example')
        expect(created?.modelList, name).toEqual(['active/model-a'])
        expect(created?.recapModel, name).toBe('active-recap')
      }
    } finally {
      await cleanup()
    }
  })

  it('creates a blank profile from built-in defaults when template is "blank"', async () => {
    const { app, readDisk, cleanup } = await seed([ACTIVE])
    try {
      const res = await app.request('/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Fresh', template: 'blank' }),
      })
      expect(res.status).toBe(201)

      const onDisk = await readDisk()
      const created = onDisk.profiles.find((p) => p.name === 'Fresh')
      // Built-in defaults — NOT the active profile's gateway/model set.
      expect(created?.baseUrl).toBe('https://api.anthropic.com')
      expect(created?.modelList).toEqual([
        'anthropic/claude-sonnet-4-20250514',
        'claude-opus-4-20250514',
        'claude-haiku-3-5-20241022',
      ])
      expect(created?.recapModel).toBe('')
      expect(created?.authToken).toBe('')
    } finally {
      await cleanup()
    }
  })

  it('lets explicitly-sent fields win over the chosen template', async () => {
    // Pre-existing rule: an explicitly-sent field beats templating (the
    // recap tests above pin it for the active path). The template
    // switch must not change it for blank either.
    const { app, readDisk, cleanup } = await seed([ACTIVE])
    try {
      const res = await app.request('/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Mixed', template: 'blank', modelList: ['custom/model'] }),
      })
      expect(res.status).toBe(201)

      const onDisk = await readDisk()
      const created = onDisk.profiles.find((p) => p.name === 'Mixed')
      expect(created?.modelList).toEqual(['custom/model'])
      // The untouched fields still come from the blank template.
      expect(created?.baseUrl).toBe('https://api.anthropic.com')
    } finally {
      await cleanup()
    }
  })

  it('rejects an unknown template profile id and a non-string template with 400', async () => {
    const { app, readDisk, cleanup } = await seed([ACTIVE])
    try {
      for (const template of ['p_nope', 42, true, { id: 'p_other' }]) {
        const res = await app.request('/profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Bad', template }),
        })
        expect(res.status, `template=${JSON.stringify(template)}`).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBeTruthy()
      }

      // A rejected create must not have written anything.
      const onDisk = await readDisk()
      expect(onDisk.profiles).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })
})

describe('declared model capabilities on the wire', () => {
  /** Temp config dir + router, loaded so GET reads the seeded profiles. */
  async function seed(profiles: Array<Record<string, unknown>>, activeProfileId = 'default') {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-caps-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({ profiles, activeProfileId }))
    await loadConfig(dir)
    const readDisk = async () =>
      JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8')) as {
        profiles: Array<Record<string, unknown>>
      }
    return { dir, app: appWith(dir), readDisk, cleanup: () => fs.rm(dir, { recursive: true, force: true }) }
  }

  const seedProfile = (extra: Record<string, unknown> = {}) => ({
    id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example',
    modelList: ['vendor/model-a'], recapModel: 'r',
    ...extra,
  })

  it('stores the map, projects it on GET, and echoes the saved profile', async () => {
    const { app, readDisk, cleanup } = await seed([seedProfile()])
    try {
      const declarations = {
        'vendor/model-a': { thinking: true, reasoningEfforts: { low: 'low', max: 'max' } },
        // A declaration for an id outside modelList is kept: the read path
        // never deletes user data, and the card surfaces it as an orphan.
        'vendor/ghost': { fastMode: true },
      }
      const res = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelCapabilities: declarations }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        ok: boolean
        profile?: { modelCapabilities?: unknown }
        apply?: { changed: boolean; pending: string[] }
      }
      expect(body.ok).toBe(true)
      expect(body.profile?.modelCapabilities).toEqual(declarations)
      // No session manager in this fixture: nothing can be pending, but the map
      // really did change.
      expect(body.apply).toEqual({ changed: true, pending: [] })

      expect((await readDisk()).profiles[0].modelCapabilities).toEqual(declarations)

      const list = (await (await app.request('/profiles')).json()) as {
        profiles: Array<{ modelCapabilities?: unknown }>
      }
      expect(list.profiles[0].modelCapabilities).toEqual(declarations)
    } finally {
      await cleanup()
    }
  })

  it('stores context windows, projects them, and rejects invalid values', async () => {
    const { app, readDisk, cleanup } = await seed([seedProfile()])
    try {
      const windows = { 'vendor/model-a': 1_000_000, 'vendor/ghost': 64_000 }
      const res = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelContextWindows: windows }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        profile?: { modelContextWindows?: unknown }
        apply?: { changed: boolean; pending: string[] }
      }
      expect(body.profile?.modelContextWindows).toEqual(windows)
      expect(body.apply).toEqual({ changed: true, pending: [] })
      expect((await readDisk()).profiles[0].modelContextWindows).toEqual(windows)

      const list = (await (await app.request('/profiles')).json()) as {
        profiles: Array<{ modelContextWindows?: unknown }>
      }
      expect(list.profiles[0].modelContextWindows).toEqual(windows)

      for (const bad of [
        { '': 1_000_000 },
        { 'vendor/model-a': 0 },
        { 'vendor/model-a': -1 },
        { 'vendor/model-a': 1.5 },
        { 'vendor/model-a': '1M' },
        { 'vendor/model-a': null },
        [],
        'nope',
      ]) {
        const refused = await app.request('/profiles/default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelContextWindows: bad }),
        })
        expect(refused.status).toBe(400)
      }
      // A refused write leaves the stored map untouched.
      expect((await readDisk()).profiles[0].modelContextWindows).toEqual(windows)

      const cleared = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelContextWindows: null }),
      })
      expect(cleared.status).toBe(200)
      const clearedBody = (await cleared.json()) as {
        profile?: { modelContextWindows?: unknown }
        apply?: { changed: boolean; pending: string[] }
      }
      expect(clearedBody.profile?.modelContextWindows).toBeUndefined()
      expect(clearedBody.apply).toEqual({ changed: true, pending: [] })
      expect((await readDisk()).profiles[0].modelContextWindows).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('stores output caps (profile ceiling + exact-model map), projects them, and rejects invalid values', async () => {
    const { app, readDisk, cleanup } = await seed([seedProfile()])
    try {
      const caps = { 'vendor/model-a': 200_000, 'vendor/ghost': 64_000 }
      const res = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxOutputTokens: 96_000, modelMaxOutputTokens: caps }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        profile?: { maxOutputTokens?: unknown; modelMaxOutputTokens?: unknown }
        apply?: { changed: boolean; pending: string[] }
      }
      expect(body.profile?.maxOutputTokens).toBe(96_000)
      expect(body.profile?.modelMaxOutputTokens).toEqual(caps)
      expect(body.apply).toEqual({ changed: true, pending: [] })
      expect((await readDisk()).profiles[0].maxOutputTokens).toBe(96_000)
      expect((await readDisk()).profiles[0].modelMaxOutputTokens).toEqual(caps)

      const list = (await (await app.request('/profiles')).json()) as {
        profiles: Array<{ maxOutputTokens?: unknown; modelMaxOutputTokens?: unknown }>
        globalMaxOutputTokens?: number
      }
      expect(list.profiles[0].maxOutputTokens).toBe(96_000)
      expect(list.profiles[0].modelMaxOutputTokens).toEqual(caps)
      expect(list.globalMaxOutputTokens).toBe(128_000)

      for (const bad of [-1, 1.5, '1M', [], {}]) {
        const refused = await app.request('/profiles/default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ maxOutputTokens: bad }),
        })
        expect(refused.status, `maxOutputTokens=${JSON.stringify(bad)}`).toBe(400)
      }
      for (const bad of [{ '': 1_000 }, { 'vendor/model-a': 0 }, { 'vendor/model-a': 1.5 }, { 'vendor/model-a': '1M' }, 'nope', []]) {
        const refused = await app.request('/profiles/default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelMaxOutputTokens: bad }),
        })
        expect(refused.status, `modelMaxOutputTokens=${JSON.stringify(bad)}`).toBe(400)
      }
      // Refused writes leave the stored values untouched.
      expect((await readDisk()).profiles[0].maxOutputTokens).toBe(96_000)
      expect((await readDisk()).profiles[0].modelMaxOutputTokens).toEqual(caps)

      // `0` is the config-file spelling of "unset" (the card sends null).
      const cleared = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxOutputTokens: 0, modelMaxOutputTokens: null }),
      })
      expect(cleared.status).toBe(200)
      const clearedBody = (await cleared.json()) as {
        profile?: { maxOutputTokens?: unknown; modelMaxOutputTokens?: unknown }
      }
      expect(clearedBody.profile?.maxOutputTokens).toBeUndefined()
      expect(clearedBody.profile?.modelMaxOutputTokens).toBeUndefined()
      expect((await readDisk()).profiles[0].maxOutputTokens).toBeUndefined()
      expect((await readDisk()).profiles[0].modelMaxOutputTokens).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('templates output caps on create, keeping only the served ids', async () => {
    const caps = { 'vendor/model-a': 200_000, 'vendor/ghost': 64_000 }
    const { app, readDisk, cleanup } = await seed([seedProfile({ maxOutputTokens: 96_000, modelMaxOutputTokens: caps })])
    try {
      const res = await app.request('/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Copy', template: 'default' }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        profile?: { maxOutputTokens?: unknown; modelMaxOutputTokens?: unknown }
      }
      expect(body.profile?.maxOutputTokens).toBe(96_000)
      expect(body.profile?.modelMaxOutputTokens).toEqual({ 'vendor/model-a': 200_000 })
      const created = (await readDisk()).profiles.find((p) => p.name === 'Copy')
      expect(created?.maxOutputTokens).toBe(96_000)
      expect(created?.modelMaxOutputTokens).toEqual({ 'vendor/model-a': 200_000 })
    } finally {
      await cleanup()
    }
  })

  it('separates "the map changed" from "sessions are behind"', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const declarations = { 'vendor/model-a': { thinking: true, effort: ['low'] } }
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-caps-apply-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [seedProfile({ modelCapabilities: declarations })],
      activeProfileId: 'default',
    }))
    await loadConfig(dir)
    const sm = {
      // A census-shaped stub on purpose: the route must not trust it blindly.
      pendingSessionsOnProfile: () => ['s1', 's2'],
    } as never
    const app = new Hono()
    app.onError(createErrorHandler('[profiles]'))
    app.route('/', buildProfilesRouter(dir, sm))
    try {
      // The card submits the whole map on every save, so renaming a profile
      // must not announce stale sessions: the declarations did not move.
      const unchanged = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed', modelCapabilities: declarations }),
      })
      expect(unchanged.status).toBe(200)
      expect(((await unchanged.json()) as { apply?: unknown }).apply)
        .toEqual({ changed: false, pending: [] })

      const changed = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelCapabilities: { 'vendor/model-a': { thinking: true, effort: ['low', 'max'] } },
        }),
      })
      expect(changed.status).toBe(200)
      expect(((await changed.json()) as { apply?: unknown }).apply)
        .toEqual({ changed: true, pending: ['s1', 's2'] })

      // A context-window change is model settings too: the same receipt must
      // report it, even when the declarations did not move.
      const windowsChanged = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelContextWindows: { 'vendor/model-a': 256_000 } }),
      })
      expect(windowsChanged.status).toBe(200)
      expect(((await windowsChanged.json()) as { apply?: unknown }).apply)
        .toEqual({ changed: true, pending: ['s1', 's2'] })

      // Re-submitting the identical window (a name-only save does this) stays
      // quiet — the map was present, not edited.
      const windowsUnchanged = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed again', modelContextWindows: { 'vendor/model-a': 256_000 } }),
      })
      expect(windowsUnchanged.status).toBe(200)
      expect(((await windowsUnchanged.json()) as { apply?: unknown }).apply)
        .toEqual({ changed: false, pending: [] })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('answers 400 with per-field issues and leaves the file untouched', async () => {
    const { app, readDisk, cleanup } = await seed([
      seedProfile({ modelCapabilities: { 'vendor/model-a': { thinking: false } } }),
    ])
    try {
      const res = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelCapabilities: {
            'vendor/model-a': { thinkingg: true },
            'vendor/model-b': { effort: ['bad id'] },
          },
        }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string; issues: unknown[] }
      expect(body.issues).toEqual([
        { model: 'vendor/model-a', reason: 'unknown-field', detail: 'thinkingg' },
        { model: 'vendor/model-b', field: 'effort', reason: 'invalid-effort', detail: 'bad id' },
      ])
      // Refusal is atomic: `queueConfigWrite` throws before writeAtomic, so the
      // previous declaration is still the one on disk.
      expect((await readDisk()).profiles[0].modelCapabilities).toEqual({
        'vendor/model-a': { thinking: false },
      })
    } finally {
      await cleanup()
    }
  })

  it('refuses a non-object with a plain 400 instead of silently clearing', async () => {
    const { app, readDisk, cleanup } = await seed([
      seedProfile({ modelCapabilities: { 'vendor/model-a': { thinking: true } } }),
    ])
    try {
      for (const bad of [[], 'nope', 7]) {
        const res = await app.request('/profiles/default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelCapabilities: bad }),
        })
        expect(res.status).toBe(400)
      }
      expect((await readDisk()).profiles[0].modelCapabilities).toEqual({
        'vendor/model-a': { thinking: true },
      })
    } finally {
      await cleanup()
    }
  })

  it('clears the whole map when the client sends null', async () => {
    const { app, readDisk, cleanup } = await seed([
      seedProfile({ modelCapabilities: { 'vendor/model-a': { thinking: true } } }),
    ])
    try {
      const res = await app.request('/profiles/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelCapabilities: null }),
      })
      expect(res.status).toBe(200)
      expect((await readDisk()).profiles[0].modelCapabilities).toBeUndefined()
      const list = (await (await app.request('/profiles')).json()) as {
        profiles: Array<{ modelCapabilities?: unknown }>
      }
      // Absent, not `{}` — the reader's undefined and an empty map must stay
      // distinguishable on the client (an empty map would render as declared).
      expect(list.profiles[0].modelCapabilities).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('copies template declarations only for the ids the copy serves', async () => {
    const { app, readDisk, cleanup } = await seed([
      seedProfile({
        modelCapabilities: { 'vendor/model-a': { thinking: true }, 'vendor/ghost': { fastMode: true } },
        modelContextWindows: { 'vendor/model-a': 1_000_000, 'vendor/ghost': 64_000 },
      }),
    ])
    try {
      const res = await app.request('/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Copy', modelList: ['vendor/model-a', 'vendor/model-b'] }),
      })
      expect(res.status).toBe(201)
      const created = (await readDisk()).profiles.find((p) => p.name === 'Copy')
      expect(created?.modelCapabilities).toEqual({ 'vendor/model-a': { thinking: true } })
      expect(created?.modelContextWindows).toEqual({ 'vendor/model-a': 1_000_000 })
    } finally {
      await cleanup()
    }
  })
})

describe('POST /profiles/:id/restart-sessions', () => {
  it('reports busy separately, and recomputes what is still pending', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-restart-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example', modelList: ['m', 'n'] }],
      activeProfileId: 'default',
    }))
    await loadConfig(dir)
    const sm = {
      restartSessions: async (ids: string[]) => ({
        restarted: ['s1'],
        // s2 was mid-turn: no respawn happened, and nothing scheduled one.
        busy: ['s2'],
        skipped: ids.filter((id) => id !== 's1' && id !== 's2'),
      }),
      pendingSessionsOnProfile: () => ['s2'],
    } as never
    const app = new Hono()
    app.onError(createErrorHandler('[profiles]'))
    app.route('/', buildProfilesRouter(dir, sm))

    const res = await app.request('/profiles/default/restart-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['s1', 's2', 's3', 'nope'] }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      restarted: ['s1'],
      busy: ['s2'],
      skipped: ['s3', 'nope'],
      // Still behind after the attempt: the card keeps its retry affordance.
      pending: ['s2'],
    })
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('404s for an unknown profile', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-restart-404-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{ id: 'default', name: 'Gateway', authToken: 'sk-x', baseUrl: 'https://gw.example', modelList: ['m'] }],
      activeProfileId: 'default',
    }))
    await loadConfig(dir)
    const sm = { liveSessionIdsOnProfile: () => [], restart: async () => ({}) } as never
    const app = new Hono()
    app.onError(createErrorHandler('[profiles]'))
    app.route('/', buildProfilesRouter(dir, sm))

    const res = await app.request('/profiles/p_nope/restart-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['s1'] }),
    })
    expect(res.status).toBe(404)
    await fs.rm(dir, { recursive: true, force: true })
  })
})

describe('profiles router: protocol field', () => {
  it('creates, reads, validates and updates the wire protocol', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-protocol-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: 'sk-ant', baseUrl: 'https://api.anthropic.com',
        modelList: ['m1'], recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    const app = appWith(dir)

    // Absent protocol on disk resolves to anthropic on the wire.
    const initial = (await (await app.request('/profiles')).json()) as { profiles: Array<{ protocol: string }> }
    expect(initial.profiles[0].protocol).toBe('anthropic')

    const created = await app.request('/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'OpenAI', authToken: 'sk-openai', baseUrl: 'https://api.openai.com/v1',
        modelList: ['gpt-4o'], protocol: 'openai-chat',
      }),
    })
    expect(created.status).toBe(201)
    const createdJson = (await created.json()) as { profile: { id: string; protocol: string } }
    expect(createdJson.profile.protocol).toBe('openai-chat')

    const badCreate = await app.request('/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', modelList: ['x'], protocol: 'grpc' }),
    })
    expect(badCreate.status).toBe(400)

    const id = createdJson.profile.id
    const badUpdate = await app.request(`/profiles/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'grpc' }),
    })
    expect(badUpdate.status).toBe(400)

    // Switching back to anthropic is a dialect change → sessions must respawn.
    const updated = await app.request(`/profiles/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'anthropic' }),
    })
    expect(updated.status).toBe(200)
    const updatedJson = (await updated.json()) as { profile: { protocol: string }; apply: { changed: boolean } }
    expect(updatedJson.profile.protocol).toBe('anthropic')
    expect(updatedJson.apply.changed).toBe(true)

    // Re-saving the same protocol is not a change.
    const noop = await app.request(`/profiles/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'anthropic' }),
    })
    expect(((await noop.json()) as { apply: { changed: boolean } }).apply.changed).toBe(false)

    await fs.rm(dir, { recursive: true, force: true })
  })

  it('forwards the protocol (and a dirty override) to the test probe', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-protocol-test-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: 'sk-ant', baseUrl: 'https://api.openai.com/v1',
        modelList: ['gpt-4o'], recapModel: '', protocol: 'openai-chat',
      }],
      activeProfileId: 'default',
    }))
    await loadConfig(dir)
    const app = appWith(dir)
    const { testConnection } = await import('../config-test-connection.js')
    vi.mocked(testConnection).mockClear()

    const res = await app.request('/profiles/default/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'openai-chat', model: 'gpt-4o' }),
    })
    expect(res.status).toBe(200)
    expect(vi.mocked(testConnection)).toHaveBeenCalledWith('sk-ant', 'https://api.openai.com/v1', {
      model: 'gpt-4o', protocol: 'openai-chat',
    })

    const bad = await app.request('/profiles/default/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'grpc' }),
    })
    expect(bad.status).toBe(400)

    await fs.rm(dir, { recursive: true, force: true })
  })

  it('creates an openai-chat profile with the OpenAI endpoint/model defaults', async () => {
    const { promises: fs } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await fs.mkdtemp(join(tmpdir(), 'crw-profiles-protocol-defaults-'))
    await fs.writeFile(join(dir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: 'sk-ant', baseUrl: 'https://api.anthropic.com',
        modelList: ['m1'], recapModel: '',
      }],
      activeProfileId: 'default',
    }))
    await loadConfig(dir)
    const app = appWith(dir)

    const created = await app.request('/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'OpenAI', authToken: 'sk-openai', protocol: 'openai-chat' }),
    })
    expect(created.status).toBe(201)
    const createdJson = (await created.json()) as {
      profile: { protocol: string; baseUrl: string; modelList: string[] }
    }
    expect(createdJson.profile.protocol).toBe('openai-chat')
    expect(createdJson.profile.baseUrl).toBe('https://api.openai.com/v1')
    expect(createdJson.profile.modelList).toEqual(['gpt-4o', 'gpt-4o-mini'])

    await fs.rm(dir, { recursive: true, force: true })
  })
})
