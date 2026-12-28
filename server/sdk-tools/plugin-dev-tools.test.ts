import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pluginToolCtx } from '../__test-utils__/index.js'
import { ToolServerRegistry } from '../tool-servers/registry.js'
import { AppPluginStore } from '../app-plugins/app-plugin-store.js'
import { AppPluginManager } from '../app-plugins/app-plugin-manager.js'
import type { PluginApprovalRequest, PluginApprovalResult } from '../../shared/app-plugins/plugin-approval.js'
import type { SessionManager } from '../session-manager.js'
import {
  PLUGIN_DEV_READ_ONLY_TOOLS,
  PLUGIN_DEV_TOOLS_SERVER_NAME,
  buildPluginDevTools,
  createPluginDevTools,
  createPluginDevToolsHost,
  registerPluginDevToolServer,
  type PluginDevInstallOutcome,
  type PluginDevStatusEntry,
  type PluginDevToolsHost,
  type PluginDevValidationReport,
} from './plugin-dev-tools.js'

function rmRf(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

const validReport: PluginDevValidationReport = {
  ok: true,
  dir: '/repo/.crw-plugins/demo',
  id: 'com.example.demo',
  name: 'Demo',
  version: '1.0.0',
  permissions: [{ permission: 'storage', params: {} }],
  contributions: { toolServers: ['demo-tools'], commands: [], panels: [], settingsPages: [] },
  runtime: { service: { path: 'dist/service.mjs', exists: true } },
  errors: [],
  warnings: [],
}

const installOutcome: PluginDevInstallOutcome = {
  id: 'com.example.demo',
  version: '1.0.0',
  permissionRequired: false,
  enabled: true,
  runtimeState: 'active',
  sourceMode: 'dev-linked',
}

function makeHost(overrides: Partial<PluginDevToolsHost> = {}): PluginDevToolsHost {
  return {
    listDocs: vi.fn(async () => ({ docs: [{ id: 'readme', title: 'Plugin authoring guide', bytes: 10 }] })),
    readDoc: vi.fn(async (id: string) => ({ id, content: `# ${id}`, truncated: false })),
    validate: vi.fn(async () => validReport),
    install: vi.fn(async () => installOutcome),
    status: vi.fn(async (): Promise<PluginDevStatusEntry[]> => []),
    ...overrides,
  }
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.find((c) => c.type === 'text')?.text ?? ''

function handler(host: PluginDevToolsHost, name: string) {
  const def = buildPluginDevTools(host).find((t) => t.name === name)
  if (!def) throw new Error(`no tool ${name}`)
  return def
}

describe('plugin-dev-tools definitions', () => {
  it('exposes the four tools, marks only docs/validate/status read-only and is a default-enabled built-in', () => {
    const host = makeHost()
    const tools = buildPluginDevTools(host)
    expect(tools.map((t) => t.name)).toEqual([
      'plugin_dev_docs',
      'plugin_dev_validate',
      'plugin_dev_install',
      'plugin_dev_status',
    ])
    const annotatedReadOnly = new Set(
      tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
    )
    expect(annotatedReadOnly).toEqual(PLUGIN_DEV_READ_ONLY_TOOLS)
    expect(annotatedReadOnly.has('plugin_dev_install')).toBe(false)

    const server = createPluginDevTools(host)
    expect(server.name).toBe(PLUGIN_DEV_TOOLS_SERVER_NAME)
    expect(server.defaultEnabled).toBe(true)
    expect(server.requiresCwd).toBe(false)
  })

  it('plugin_dev_docs lists topics without a topic and returns raw markdown for one', async () => {
    const host = makeHost()
    const docs = handler(host, 'plugin_dev_docs')
    const list = await docs.handler({}, pluginToolCtx())
    expect(list.isError ?? false).toBe(false)
    expect(JSON.parse(text(list))).toEqual({
      docs: [{ id: 'readme', title: 'Plugin authoring guide', bytes: 10 }],
    })
    const topic = await docs.handler({ topic: 'manifest' }, pluginToolCtx())
    expect(text(topic)).toBe('# manifest')
    expect(host.readDoc).toHaveBeenCalledWith('manifest')
  })

  it('plugin_dev_docs flags truncated docs', async () => {
    const host = makeHost({
      readDoc: vi.fn(async (id: string) => ({ id, content: '# big', truncated: true })),
    })
    const res = await handler(host, 'plugin_dev_docs').handler({ topic: 'big' }, pluginToolCtx())
    expect(text(res)).toBe('# big\n\n[truncated]')
  })

  it('plugin_dev_validate requires a session cwd and forwards the report', async () => {
    const host = makeHost()
    const def = handler(host, 'plugin_dev_validate')

    const noCwd = await def.handler({ path: '.crw-plugins/demo' }, pluginToolCtx({ cwd: null }))
    expect(noCwd.isError).toBe(true)
    expect(text(noCwd)).toMatch(/workspace directory/)
    expect(host.validate).not.toHaveBeenCalled()

    const res = await def.handler({ path: '.crw-plugins/demo' }, pluginToolCtx({ cwd: '/repo' }))
    expect(JSON.parse(text(res))).toEqual(validReport)
    expect(host.validate).toHaveBeenCalledWith('.crw-plugins/demo', '/repo')
  })

  it('plugin_dev_install returns invalid reports without asking for approval', async () => {
    const report: PluginDevValidationReport = {
      ok: false,
      permissions: [],
      runtime: {},
      errors: ['manifest invalid'],
      warnings: [],
    }
    const host = makeHost({ validate: vi.fn(async () => report) })
    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    const res = await handler(host, 'plugin_dev_install').handler(
      { path: '.crw-plugins/demo' },
      pluginToolCtx({ cwd: '/repo', dialogs: { approve } }),
    )
    expect(res.isError ?? false).toBe(false)
    expect(JSON.parse(text(res))).toEqual(report)
    expect(approve).not.toHaveBeenCalled()
    expect(host.install).not.toHaveBeenCalled()
  })

  it.each<PluginApprovalResult>([
    { outcome: 'denied', remember: false },
    { outcome: 'cancelled' },
    { outcome: 'unavailable', reason: 'no interactive dialog' },
  ])('plugin_dev_install stops without installing on %o', async (result) => {
    const host = makeHost()
    const approve = vi.fn(async () => result)
    const res = await handler(host, 'plugin_dev_install').handler(
      { path: '.crw-plugins/demo' },
      pluginToolCtx({ cwd: '/repo', dialogs: { approve } }),
    )
    expect(JSON.parse(text(res))).toMatchObject({
      ok: false,
      approved: false,
      outcome: result.outcome,
    })
    expect(host.install).not.toHaveBeenCalled()
  })

  it('plugin_dev_install approval request lists permissions and trust warning', async () => {
    const host = makeHost()
    const approve = vi.fn(async (_req: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const res = await handler(host, 'plugin_dev_install').handler(
      { path: '.crw-plugins/demo' },
      pluginToolCtx({ cwd: '/repo', dialogs: { approve } }),
    )
    expect(JSON.parse(text(res))).toMatchObject({
      ok: true,
      approved: true,
      ...installOutcome,
    })
    expect(host.install).toHaveBeenCalledWith('/repo/.crw-plugins/demo', { enable: true })
    const request = approve.mock.calls[0]![0]
    expect(JSON.stringify(request.title)).toContain('Demo (com.example.demo)')
    expect(JSON.stringify(request.detail)).toContain('storage')
    expect(JSON.stringify(request.detail)).toContain('/repo/.crw-plugins/demo')
    expect(JSON.stringify(request.warning)).toContain('runs inside this app process')
    expect(request.remember).toBe(false)
  })

  it('plugin_dev_install forwards enable:false', async () => {
    const host = makeHost()
    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    await handler(host, 'plugin_dev_install').handler(
      { path: '.crw-plugins/demo', enable: false },
      pluginToolCtx({ cwd: '/repo', dialogs: { approve } }),
    )
    expect(host.install).toHaveBeenCalledWith('/repo/.crw-plugins/demo', { enable: false })
  })

  it('plugin_dev_status wraps status entries and filters by id', async () => {
    const entry: PluginDevStatusEntry = {
      id: 'com.example.demo',
      name: 'Demo',
      version: '1.0.0',
      enabled: true,
      runtimeState: 'active',
      sourceMode: 'dev-linked',
      permissionRequired: false,
      declaredPermissions: [],
      toolServers: ['demo-tools'],
      commands: [],
    }
    const host = makeHost({ status: vi.fn(async () => [entry]) })
    const res = await handler(host, 'plugin_dev_status').handler({ id: 'com.example.demo' }, pluginToolCtx())
    expect(JSON.parse(text(res))).toEqual({ plugins: [entry] })
    expect(host.status).toHaveBeenCalledWith('com.example.demo')
  })
})

function writePlugin(dir: string, id: string, manifestOverrides: Record<string, unknown> = {}, serviceBody = 'export default { activate() {} }\n') {
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), serviceBody)
  writeFileSync(
    join(dir, 'crw-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      id,
      name: 'Demo plugin',
      version: '1.0.0',
      engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.12.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: ['storage'],
      contributes: {
        toolServers: [{ id: 'demo-tools', title: 'Demo tools', defaultEnabled: true, requiresCwd: true }],
      },
      ...manifestOverrides,
    }),
  )
}

describe('plugin-dev-tools production host', () => {
  let stateDir: string
  let cwd: string
  let manager: AppPluginManager
  const smStub = { subscribeSessionCleared: () => null } as unknown as SessionManager

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'plugin-dev-state-'))
    cwd = mkdtempSync(join(tmpdir(), 'plugin-dev-cwd-'))
    manager = new AppPluginManager({
      store: new AppPluginStore({ stateDir }),
      stateDir,
      hostVersion: '0.8.0',
      hostNodeMajor: 20,
      sm: smStub,
    })
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    rmRf(stateDir)
    rmRf(cwd)
  })

  function makeProdHost() {
    return createPluginDevToolsHost({
      manager,
      hostVersion: '0.8.0',
      hostNodeMajor: 20,
      docsLocation: null,
    })
  }

  it('validates a plugin dir inside the workspace and reports its manifest facts', async () => {
    const dir = join(cwd, '.crw-plugins', 'demo')
    writePlugin(dir, 'com.example.demo')
    const report = await makeProdHost().validate('.crw-plugins/demo', cwd)
    expect(report.ok).toBe(true)
    expect(report).toMatchObject({
      dir,
      id: 'com.example.demo',
      name: 'Demo plugin',
      version: '1.0.0',
      contributions: { toolServers: ['demo-tools'], commands: [], panels: [], settingsPages: [] },
      runtime: { service: { path: 'dist/service.mjs', exists: true } },
    })
    expect(report.permissions.map((p) => p.permission)).toEqual(['storage'])
  })

  it('rejects directories outside the workspace and missing runtime entries', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'plugin-dev-outside-'))
    try {
      writePlugin(outside, 'com.example.outside')
      const escaped = await makeProdHost().validate(outside, cwd)
      expect(escaped.ok).toBe(false)
      expect(escaped.errors.join(' ')).toMatch(/inside the session workspace/)

      const missingDir = join(cwd, '.crw-plugins', 'missing')
      writePlugin(missingDir, 'com.example.missing')
      rmSync(join(missingDir, 'dist', 'service.mjs'))
      const missing = await makeProdHost().validate('.crw-plugins/missing', cwd)
      expect(missing.ok).toBe(false)
      expect(missing.errors.join(' ')).toMatch(/runtime\.service file not found/)
      expect(missing.runtime.service).toEqual({ path: 'dist/service.mjs', exists: false })
    } finally {
      rmRf(outside)
    }
  })

  it('rejects a symlinked runtime entry escaping the plugin directory', async () => {
    const dir = join(cwd, '.crw-plugins', 'linky')
    writePlugin(dir, 'com.example.linky')
    const outside = join(cwd, 'outside.mjs')
    writeFileSync(outside, 'export default { activate() {} }\n')
    try {
      rmSync(join(dir, 'dist', 'service.mjs'))
      symlinkSync(outside, join(dir, 'dist', 'service.mjs'))
    } catch {
      // Symlink creation needs privileges on Windows; skip only where the OS forbids it.
      return
    }
    const report = await makeProdHost().validate('.crw-plugins/linky', cwd)
    expect(report.ok).toBe(false)
    expect(report.errors.join(' ')).toMatch(/escapes the plugin directory/)
  })

  it('reports manifest validation errors', async () => {
    const dir = join(cwd, '.crw-plugins', 'bad')
    writePlugin(dir, 'com.example.bad', { engines: { claudeReactWeb: '^0.8.0', pluginApi: '^9.0.0', node: '>=20' } })
    const report = await makeProdHost().validate('.crw-plugins/bad', cwd)
    expect(report.ok).toBe(false)
    expect(report.errors.join(' ')).toMatch(/pluginApi/)
  })

  it('installs dev-linked, enables and reports status against the real manager', async () => {
    const dir = join(cwd, '.crw-plugins', 'demo')
    writePlugin(dir, 'com.example.demo')
    const host = makeProdHost()

    const outcome = await host.install(dir, { enable: true })
    expect(outcome).toMatchObject({
      id: 'com.example.demo',
      version: '1.0.0',
      permissionRequired: false,
      enabled: true,
      sourceMode: 'dev-linked',
    })

    const entries = await host.status()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'com.example.demo',
      name: 'Demo plugin',
      enabled: true,
      sourceMode: 'dev-linked',
      toolServers: ['demo-tools'],
    })
    expect(typeof entries[0]!.runtimeState).toBe('string')
    expect((await host.status('com.example.demo'))).toHaveLength(1)
    expect((await host.status('no.such.plugin'))).toEqual([])
  })

  it('lists only dev-linked plugins by default in status', async () => {
    const dir = join(cwd, '.crw-plugins', 'stored')
    writePlugin(dir, 'com.example.stored')
    await manager.install({ type: 'local', path: dir }, { store: true })
    const host = makeProdHost()
    expect(await host.status()).toEqual([])
    expect(await host.status('com.example.stored')).toHaveLength(1)
  })

  it('surfaces activation errors through status after an onStartup plugin fails to load', async () => {
    const dir = join(cwd, '.crw-plugins', 'broken')
    writePlugin(
      dir,
      'com.example.broken',
      { activationEvents: ['onStartup'] },
      'export default { activate() { throw new Error("boom") } }\n',
    )
    const host = makeProdHost()
    const outcome = await host.install(dir, { enable: true })
    expect(outcome).toMatchObject({ id: 'com.example.broken', enabled: true })
    await vi.waitFor(async () => {
      const status = await host.status('com.example.broken')
      expect(status[0]?.runtimeState).toBe('quarantined')
      expect(status[0]?.lastError).toContain('boom')
    })
  })

  it('registerPluginDevToolServer registers the server into the tool registry', () => {
    const registry = new ToolServerRegistry()
    const docsDir = mkdtempSync(join(tmpdir(), 'plugin-dev-docs-'))
    try {
      writeFileSync(join(docsDir, 'manifest.md'), '# Manifest\n')
      writeFileSync(join(docsDir, 'app-plugin-v2.json'), '{}')
      expect(
        registerPluginDevToolServer({
          registry,
          sm: smStub,
          stateDir,
          manager,
          hostVersion: '0.8.0',
          hostNodeMajor: 20,
          docsLocation: { dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') },
        }),
      ).toBe(true)
      const registered = registry.get(PLUGIN_DEV_TOOLS_SERVER_NAME)
      expect(registered?.title).toBe(PLUGIN_DEV_TOOLS_SERVER_NAME)
      expect(registered?.tools.map((t) => t.name)).toEqual([
        'plugin_dev_docs',
        'plugin_dev_validate',
        'plugin_dev_install',
        'plugin_dev_status',
      ])
      // Re-entry is idempotent.
      expect(
        registerPluginDevToolServer({
          registry,
          sm: smStub,
          stateDir,
          manager,
          hostVersion: '0.8.0',
          hostNodeMajor: 20,
          docsLocation: { dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') },
        }),
      ).toBe(false)
    } finally {
      rmRf(docsDir)
    }
  })

  it('production docs host lists and reads from the provided docs location', async () => {
    const docsDir = mkdtempSync(join(tmpdir(), 'plugin-dev-docs-'))
    try {
      writeFileSync(join(docsDir, 'README.md'), '# Plugin authoring guide\n')
      writeFileSync(join(docsDir, 'manifest.md'), '# Manifest\n')
      writeFileSync(join(docsDir, 'app-plugin-v2.json'), '{}')
      const host = createPluginDevToolsHost({
        manager,
        hostVersion: '0.8.0',
        hostNodeMajor: 20,
        docsLocation: { dir: docsDir, schemaFile: join(docsDir, 'app-plugin-v2.json') },
      })
      const listed = await host.listDocs()
      expect(listed.docs.map((d: { id: string }) => d.id)).toEqual(['readme', 'manifest', 'schema'])
      expect((await host.readDoc('manifest')).content).toContain('# Manifest')
    } finally {
      rmRf(docsDir)
    }
  })
})
