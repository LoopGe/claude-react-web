import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildConfigRouter } from './config-routes.js'
import { setServerDefaultCwd } from '../default-cwd.js'
import { config, setConfigPath, loadConfig, __setConfigForTest } from '../config.js'
import { createErrorHandler } from '../errors.js'
import { buildApp } from '../app.js'
import { SessionStore } from '../persistence.js'
import type { SessionManager } from '../session-manager.js'

// The route dynamically imports the real probe; stub it so this file can
// assert the probe is asked for the SENTINEL model (i.e. no `model` option)
// without touching the network.
vi.mock('../config-test-connection.js', () => ({
  testConnection: vi.fn(async (_token: string, baseUrl: string) => ({
    status: 200,
    body: { ok: true, baseUrl },
  })),
}))

// Shared app for the direct config-route tests (test-connection etc.).
function makeApp() {
  const sm = {} as unknown as SessionManager
  return buildConfigRouter(sm)
}

/** `buildConfigRouter` is a SUB-router: the HttpError → JSON translation lives on
 *  the composition's onError (server/routes/index.ts), not on the router itself.
 *  Calling it bare turns a deliberate 400 into an opaque 500, so error-path
 *  assertions must compose it the way the app does. */
function makeErrorHandlerApp(configDir?: string) {
  const app = new Hono()
  app.onError(createErrorHandler('[test]'))
  app.route('/', buildConfigRouter({} as unknown as SessionManager, configDir))
  return app
}

// The setup page's save path must follow `--config`, or a dev run pointed at a
// shared config would scaffold/save into its own state dir instead.
describe('config routes — setup honors --config override', () => {
  it('writes setup fields to the override path, not <stateDir>/config.json', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-setup-state-'))
    const altDir = mkdtempSync(join(tmpdir(), 'crw-setup-alt-'))
    const altFile = join(altDir, 'shared-config.json')
    writeFileSync(
      altFile,
      JSON.stringify({
        profiles: [{
          id: 'default', name: 'Default', authToken: '', baseUrl: 'https://api.anthropic.com',
          modelList: ['m'], recapModel: 'r',
        }],
        activeProfileId: 'default',
      }),
    )

    const sm = {} as unknown as SessionManager
    setConfigPath(altFile)
    try {
      const res = await buildConfigRouter(sm, stateDir).request('/config/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authToken: 'new-token' }),
      })
      expect(res.status).toBe(200)
      const written = JSON.parse(readFileSync(altFile, 'utf8')) as { profiles: { authToken: string }[] }
      expect(written.profiles[0].authToken).toBe('new-token')
      expect(() => readFileSync(join(stateDir, 'config.json'))).toThrow()
    } finally {
      setConfigPath(undefined)
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(altDir, { recursive: true, force: true })
    }
  })

  it('clears the recap model when setup is sent an empty string', async () => {
    // The wizard posts '' for its "(default)" option. An omitted key means
    // "keep the existing value", so it must send the empty string for the
    // clear to land.
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-setup-clear-'))
    const file = join(stateDir, 'config.json')
    writeFileSync(
      file,
      JSON.stringify({
        profiles: [{
          id: 'default', name: 'Default', authToken: 'sk-x', baseUrl: 'https://gw.example',
          modelList: ['m'], recapModel: 'vendor/stale',
        }],
        activeProfileId: 'default',
      }),
    )

    const sm = {} as unknown as SessionManager
    setConfigPath(file)
    try {
      const res = await buildConfigRouter(sm, stateDir).request('/config/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recapModel: '' }),
      })
      expect(res.status).toBe(200)
      const written = JSON.parse(readFileSync(file, 'utf8')) as {
        profiles: { recapModel: string }[]
      }
      expect(written.profiles[0].recapModel).toBe('')
    } finally {
      setConfigPath(undefined)
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('config routes — test-connection', () => {
  it('asks for the sentinel probe (no model) and returns the probe body', async () => {
    // This route is the API-level "token + URL only" probe: it has no in-app
    // caller (the Profile card uses POST /profiles/:id/test with a real
    // model), so it must stay model-free rather than guessing one.
    const { testConnection } = await import('../config-test-connection.js')
    const mockProbe = vi.mocked(testConnection)
    mockProbe.mockClear()

    const res = await makeApp().request('/config/test-connection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(200)
    expect(mockProbe).toHaveBeenCalledTimes(1)
    // No third argument = no `opts.model` = the free sentinel probe.
    expect(mockProbe.mock.calls[0][2]).toBeUndefined()
    expect(await res.json()).toMatchObject({ ok: true })
  })
})

describe('config routes — full defaults', () => {
  it('reports the host resolved default workspace, not a fresh process.cwd()', async () => {
    // This surface hardcoded its own process.cwd() and so disagreed with
    // GET /api/config about what the default workspace was.
    setServerDefaultCwd('/resolved/by/boot')
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-cfgfull-'))
    try {
      const res = await buildConfigRouter({} as unknown as SessionManager, stateDir).request('/config/full')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { defaults?: { cwd?: string } }
      expect(body.defaults?.cwd).toBe('/resolved/by/boot')
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('returns each profile model context window map', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-cfgfull-context-'))
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: 'sk-x', baseUrl: 'https://gw.example',
        modelList: ['vendor/a'], recapModel: '',
        modelContextWindows: { 'vendor/a': 1_000_000, 'vendor/b': 128_000 },
      }],
      activeProfileId: 'default',
    }))
    try {
      await loadConfig(stateDir)
      const res = await buildConfigRouter({} as unknown as SessionManager, stateDir).request('/config/full')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { profiles: Array<{ modelContextWindows?: Record<string, number> }> }
      expect(body.profiles[0].modelContextWindows).toEqual({ 'vendor/a': 1_000_000, 'vendor/b': 128_000 })
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('config routes — non-object inputs must not 500', () => {
  it('PUT /log rejects a null body with 400', async () => {
    // The old guard was `body && typeof body !== 'object'`, which is false for
    // null, so `body.level` threw a TypeError and answered an opaque 500.
    const res = await makeErrorHandlerApp().request('/log', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/must be a JSON object/) })
  })

  it('POST /config/test-connection rejects a null body and never 500s on odd types', async () => {
    const app = makeErrorHandlerApp()
    const nullBody = await app.request('/config/test-connection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    })
    expect(nullBody.status).toBe(400)

    // A PRESENT but non-string field must be a 400: treating it as absent would
    // probe the saved credentials and answer 200 ok for values never tested.
    const oddTypes = await app.request('/config/test-connection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ authToken: 123, baseUrl: {} }),
    })
    expect(oddTypes.status).toBe(400)
    expect(await oddTypes.json()).toMatchObject({ error: expect.stringMatching(/must be a string/) })
  })

  it('refuses to write when config.json exists but cannot be read', async () => {
    // A directory in place of the file makes readFile AND copyFile both fail with
    // EISDIR — i.e. "exists but unusable, and the backup cannot be taken either".
    // readConfigForWrite must refuse rather than hand the writer a clean {} (its
    // first draft treated every read failure as "no file yet", which would have
    // let the write succeed and destroy the original).
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-setup-unreadable-'))
    try {
      mkdirSync(join(stateDir, 'config.json'))

      const res = await makeErrorHandlerApp(stateDir).request('/config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ historyCap: 999 }),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: expect.stringMatching(/could not be backed up/) })
      // The unreadable entry is still there — nothing was written over it.
      expect(existsSync(join(stateDir, 'config.json'))).toBe(true)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('GET /config/full tolerates a non-string raw authToken', async () => {
    // A hand-edited `"authToken": 12345` used to reach `.slice(-4)` and 500 the
    // Settings surface. `profiles` is present so the legacy migration no-ops and
    // the raw key survives to this read.
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-full-nonstr-'))
    const file = join(stateDir, 'config.json')
    writeFileSync(file, JSON.stringify({
      profiles: [{
        id: 'default', name: 'Default', authToken: '', baseUrl: 'https://api.anthropic.com',
        modelList: ['m'], recapModel: '',
      }],
      activeProfileId: 'default',
      authToken: 12345,
    }))
    try {
      // The module singleton still holds the token from the setup tests above;
      // load THIS config so the live token is empty and the raw non-string key is
      // the only thing left to mask (or not).
      await loadConfig(stateDir)
      const res = await buildConfigRouter({} as unknown as SessionManager, stateDir).request('/config/full')
      expect(res.status).toBe(200)
      const body = (await res.json()) as { authTokenMasked?: string }
      // Nothing maskable: the live token is empty and the raw one is not a string.
      expect(body.authTokenMasked).toBeUndefined()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('GET /config — effective defaultProvider', () => {
  // GET /config is composed in app.ts (not buildConfigRouter), so this surface
  // is exercised through buildApp — the same precedent as web-import's
  // mount-gate tests. The sessionStore points at a temp dir so the lazily-built
  // SessionManager never touches the real state dir.
  it('reports native as the effective default regardless of credential state', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-cfg-default-provider-'))
    const prevToken = config.authToken
    try {
      const { app } = buildApp({ sessionStore: new SessionStore({ stateDir }) })

      __setConfigForTest({ authToken: 'sk-test' })
      const configuredRes = await app.request('/api/config')
      expect(configuredRes.status).toBe(200)
      const configured = (await configuredRes.json()) as { configured?: boolean; defaultProvider?: string }
      expect(configured.configured).toBe(true)
      expect(configured.defaultProvider).toBe('native')

      // Native is the only provider (Phase 4): a tokenless server still
      // defaults to native — the credential gate lives at the turn boundary
      // (setup-required), not in the provider default.
      __setConfigForTest({ authToken: '' })
      const unconfiguredRes = await app.request('/api/config')
      expect(unconfiguredRes.status).toBe(200)
      const unconfigured = (await unconfiguredRes.json()) as { configured?: boolean; defaultProvider?: string }
      expect(unconfigured.configured).toBe(false)
      expect(unconfigured.defaultProvider).toBe('native')
    } finally {
      __setConfigForTest({ authToken: prevToken })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('exposes the active profile model capabilities and omits the key when none are declared', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-cfg-model-caps-'))
    const prevProfiles = config.profiles
    const prevActive = config.activeProfileId
    const profile = (id: string, modelCapabilities?: Record<string, unknown>) => ({
      id,
      name: id.toUpperCase(),
      authToken: 'sk-test',
      baseUrl: 'https://gw.example',
      modelList: [`${id}/model`],
      recapModel: '',
      ...(modelCapabilities ? { modelCapabilities } : {}),
    })
    try {
      __setConfigForTest({
        profiles: [
          profile('a', { 'a/model': { reasoningEfforts: { minimal: 'minimal', max: 'ultra' }, defaultEffort: 'max' } }),
          profile('b'),
        ] as never,
        activeProfileId: 'a',
      })
      const { app } = buildApp({ sessionStore: new SessionStore({ stateDir }) })
      const first = (await (await app.request('/api/config')).json()) as { modelCapabilities?: unknown }
      expect(first.modelCapabilities).toEqual({
        'a/model': { reasoningEfforts: { minimal: 'minimal', max: 'ultra' }, defaultEffort: 'max' },
      })

      __setConfigForTest({ activeProfileId: 'b' })
      const second = (await (await app.request('/api/config')).json()) as Record<string, unknown>
      expect(second).not.toHaveProperty('modelCapabilities')
    } finally {
      __setConfigForTest({ profiles: prevProfiles, activeProfileId: prevActive })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('reports hasAnyConfiguredProfile when the active profile is tokenless but another has a token', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'crw-cfg-any-profile-'))
    const prevProfiles = config.profiles
    const prevActive = config.activeProfileId
    const prevToken = config.authToken
    const profile = (id: string, authToken: string) => ({
      id,
      name: id,
      authToken,
      baseUrl: 'https://api.anthropic.com',
      modelList: ['m'],
      recapModel: '',
    })
    try {
      __setConfigForTest({
        profiles: [profile('empty', ''), profile('keyed', 'sk-key')] as never,
        activeProfileId: 'empty',
        authToken: '',
      })
      const { app } = buildApp({ sessionStore: new SessionStore({ stateDir }) })
      const tokenlessActive = (await (await app.request('/api/config')).json()) as {
        configured?: boolean
        hasAnyConfiguredProfile?: boolean
      }
      // Active profile is still `configured:false` (the setup-write contract),
      // but the union flag keeps the setup gate open.
      expect(tokenlessActive.configured).toBe(false)
      expect(tokenlessActive.hasAnyConfiguredProfile).toBe(true)

      __setConfigForTest({ profiles: [profile('empty', ''), profile('empty2', '')] as never })
      const allTokenless = (await (await app.request('/api/config')).json()) as {
        configured?: boolean
        hasAnyConfiguredProfile?: boolean
      }
      expect(allTokenless.configured).toBe(false)
      expect(allTokenless.hasAnyConfiguredProfile).toBe(false)
    } finally {
      __setConfigForTest({ profiles: prevProfiles, activeProfileId: prevActive, authToken: prevToken })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
