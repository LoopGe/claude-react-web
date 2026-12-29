// REST routes for App Plugins, mounted at /api/app-plugins.
//
// The router is built only when an AppPluginManager was provided (see
// server/app.ts). Real-time state sync (snapshot/state/contributions) goes
// over the WebSocket app-plugin frames, not here; these endpoints cover the
// management + command-invocation surface.

import { Hono } from 'hono'
import { promises as fs } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { HttpError, createErrorHandler } from '../errors.js'
import { safeJson, safeJsonOptional } from '../routes/index.js'
import { validateRelativePath, isPathInside } from '../../shared/app-plugins/path-security.js'
import { assetPathFromRequestPath, pluginAssetHeaders, readPluginAsset } from './plugin-assets.js'
import {
  SESSION_RPC_REQUEST_MAX_BYTES,
  SESSION_RPC_RESPONSE_MAX_BYTES,
  type SessionRpcFailure,
} from '../../shared/app-plugins/session-rpc.js'
import type { PluginCommandContext, SessionCommandContext } from '../../shared/app-plugins/command-context.js'
import { PLUGIN_RPC_REQUEST_MAX_BYTES, type PluginRpcFailure } from '../../shared/app-plugins/rpc.js'
import type { PluginManifest } from '../../shared/app-plugins/manifest.js'
import type { AppPluginManager } from './app-plugin-manager.js'
import type { InstallSource } from './app-plugin-manager.js'
import type { PermissionSpec } from '../../shared/app-plugins/permissions.js'

const CLIENT_BUNDLE_MAX_BYTES = 4 * 1024 * 1024 // 4 MB

/** A session RPC failure carries the shared `{ ok: false, error }` body (the
 *  client host API branches on `code`). */
function rpcFailure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { ok: false, error: { code, message } } satisfies SessionRpcFailure)
}

/** A typed plugin RPC failure carries `{ ok: false, error: { type, message,
 *  data? } }` (plugin API 2.13). */
function pluginRpcFailure(status: number, type: string, message: string, data?: unknown): HttpError {
  const failure: PluginRpcFailure = {
    ok: false,
    error: { type, message, ...(data === undefined ? {} : { data }) },
  }
  return new HttpError(status, message, failure)
}

/** Runtime states in which a plugin cannot serve a client RPC. `inactive` is
 *  allowed: the command invocation lazily activates the in-process runtime. */
const UNUSABLE_RPC_STATES = new Set(['disabled', 'quarantined', 'permission-required', 'incompatible', 'corrupted'])

export function buildAppPluginRouter(manager: AppPluginManager): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[app-plugins]'))

  app.get('/', (c) => c.json({ plugins: manager.list() }))

  app.get('/:id', (c) => {
    const info = manager.get(c.req.param('id'))
    if (!info) throw new HttpError(404, 'app plugin not found')
    return c.json({ plugin: info })
  })

  // Inspect-first install: read the source's manifest and permissions without
  // landing anything. The UI shows this preview and only then asks for the
  // explicit trust acknowledgement that /install requires.
  app.post('/inspect', async (c) => {
    const body = await safeJson<{ source?: InstallSource }>(c.req)
    if (!body.source) throw new HttpError(400, 'source is required')
    if (body.source.type !== 'local') throw new HttpError(400, 'only local-directory inspect is supported')
    const inspection = await manager.inspect(body.source)
    return c.json({ inspection })
  })

  app.post('/install', async (c) => {
    const body = await safeJson<{
      source?: InstallSource
      consent?: { acceptTrust?: boolean; granted?: PermissionSpec[] }
    }>(c.req)
    if (!body.source) throw new HttpError(400, 'source is required')
    if (body.source.type !== 'local') throw new HttpError(400, 'only local-directory install is supported in v1')
    // Trust is explicit: the client must echo the acknowledgement the UI
    // showed. A missing/false flag is a programming error, not silently
    // interpreted as consent.
    if (body.consent?.acceptTrust !== true) {
      throw new HttpError(400, 'install requires consent: { acceptTrust: true }')
    }
    const result = await manager.install(body.source)
    // An explicit grant is a subset chosen by the user; omitted means the
    // install-wide consent covers every declared permission (existing
    // semantics). The runtime checker enforces the stored subset.
    if (Array.isArray(body.consent.granted)) {
      await manager.setPermissions(result.id, body.consent.granted)
    }
    return c.json({ result })
  })

  app.post('/:id/enable', async (c) => {
    await manager.enable(c.req.param('id'))
    return c.json({ ok: true })
  })

  app.post('/:id/disable', async (c) => {
    await manager.disable(c.req.param('id'))
    return c.json({ ok: true })
  })

  app.delete('/:id', async (c) => {
    const body = await safeJsonOptional<{ confirm?: boolean; deleteData?: boolean }>(c.req, {})
    if (!body.confirm) throw new HttpError(400, 'uninstall requires { confirm: true }')
    await manager.uninstall(c.req.param('id'), { deleteData: !!body.deleteData })
    return c.json({ ok: true })
  })

  app.get('/:id/permissions', (c) => {
    const perms = manager.getPermissions(c.req.param('id'))
    return c.json(perms)
  })

  app.put('/:id/permissions', async (c) => {
    const body = await safeJson<{ granted?: unknown }>(c.req)
    if (!Array.isArray(body.granted)) throw new HttpError(400, 'granted must be an array')
    await manager.setPermissions(c.req.param('id'), body.granted as never)
    return c.json({ ok: true })
  })

  app.get('/:id/configuration', async (c) => {
    const config = await manager.getConfiguration(c.req.param('id'))
    return c.json({ configuration: config })
  })

  app.put('/:id/configuration', async (c) => {
    const body = await safeJson<{ values?: Record<string, unknown> }>(c.req)
    if (!body.values || typeof body.values !== 'object') throw new HttpError(400, 'values object is required')
    await manager.putConfiguration(c.req.param('id'), body.values)
    return c.json({ ok: true })
  })

  app.get('/:id/logs', (c) => {
    // B2: stream captured stderr logs. B1 returns an empty log list so the
    // management UI's logs panel renders without error.
    return c.json({ logs: [] })
  })

  app.post('/:id/commands/:commandId', async (c) => {
    const pluginId = c.req.param('id')
    const commandId = c.req.param('commandId')
    const body = await safeJson<{ context?: unknown }>(c.req)
    if (!body.context) throw new HttpError(400, 'context is required')
    const result = await manager.executeCommand({
      pluginId,
      commandId,
      context: body.context as never,
    })
    return c.json({ result })
  })

  // Typed plugin RPC contracts (plugin API 2.13). One generic plugin-scoped
  // route; the plugin's service half registers the contract at activation and
  // the host validates input/output against it. `sessionId` is required by
  // session-scoped methods and ignored by global methods.
  app.post('/:pluginId/rpc/:rpcId/:method', async (c) => {
    const pluginId = c.req.param('pluginId')
    const rpcId = c.req.param('rpcId')
    const method = c.req.param('method')
    const contentType = (c.req.header('content-type') ?? '').trim()
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      throw pluginRpcFailure(415, 'invalid-request', 'Content-Type must be application/json')
    }
    const raw = await c.req.text()
    if (Buffer.byteLength(raw, 'utf8') > PLUGIN_RPC_REQUEST_MAX_BYTES) {
      throw pluginRpcFailure(413, 'request-too-large', `request exceeds ${PLUGIN_RPC_REQUEST_MAX_BYTES} bytes`)
    }
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      throw pluginRpcFailure(400, 'invalid-request', 'Malformed JSON body')
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw pluginRpcFailure(400, 'invalid-request', 'Body must be a JSON object')
    }
    const record = body as { sessionId?: unknown; params?: unknown }
    if (record.sessionId !== undefined && (typeof record.sessionId !== 'string' || record.sessionId.length === 0)) {
      throw pluginRpcFailure(400, 'invalid-request', 'body.sessionId must be a non-empty string')
    }
    const result = await manager.executeRpc({
      pluginId,
      rpcId,
      method,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId as string } : {}),
      params: record.params,
      signal: c.req.raw.signal,
    })
    return c.json(result)
  })

  // Client-safe session RPC: a plugin panel reads its own session-scoped data
  // here. Only commands declared `clientData: true` are invocable; the result
  // is JSON DATA unwrapped from a notification's text content, never a
  // host-rendered command result. See shared/app-plugins/session-rpc.ts.
  app.post('/:pluginId/sessions/:sessionId/rpc', async (c) => {
    const pluginId = c.req.param('pluginId')
    const sessionId = c.req.param('sessionId')

    const record = manager.getRecord(pluginId)
    if (!record) throw rpcFailure(404, 'unknown-plugin', `app plugin not found: ${pluginId}`)
    if (!record.enabled || UNUSABLE_RPC_STATES.has(record.runtimeState)) {
      throw rpcFailure(409, 'plugin-not-active', `plugin is not active (${record.runtimeState})`)
    }
    const commands = (record.manifest as PluginManifest | undefined)?.contributes?.commands ?? []
    const rpcCommand = commands.find((cmd) => cmd.id === `${pluginId}.rpc` && cmd.clientData === true)
    if (!rpcCommand) {
      throw rpcFailure(403, 'client-data-not-declared', `plugin declares no clientData command '${pluginId}.rpc'`)
    }
    const session = manager.getSessionContext(sessionId)
    if (!session) throw rpcFailure(404, 'unknown-session', `session ${sessionId} not found or has no cwd`)

    // The CSRF choke point (same as safeJson) plus the size cap the shared
    // contract names. Read as text so the byte cap is measured before parse.
    const contentType = (c.req.header('content-type') ?? '').trim()
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      throw rpcFailure(415, 'invalid-request', 'Content-Type must be application/json')
    }
    const raw = await c.req.text()
    if (Buffer.byteLength(raw, 'utf8') > SESSION_RPC_REQUEST_MAX_BYTES) {
      throw rpcFailure(413, 'request-too-large', `request exceeds ${SESSION_RPC_REQUEST_MAX_BYTES} bytes`)
    }
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      throw rpcFailure(400, 'invalid-request', 'Malformed JSON body')
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw rpcFailure(400, 'invalid-request', 'Body must be a JSON object')
    }
    const { op, params } = body as { op?: unknown; params?: unknown }
    if (typeof op !== 'string' || op.trim() === '') {
      throw rpcFailure(400, 'invalid-request', "body.op must be a non-empty string")
    }

    const context: SessionCommandContext & { op: string; params?: unknown } = {
      invocationId: 'session-rpc',
      commandId: `${pluginId}.rpc`,
      invokedAt: Date.now(),
      source: 'session',
      sessionId,
      session,
      op,
      params,
    }
    let result
    try {
      result = await manager.executeCommand({
        pluginId,
        commandId: `${pluginId}.rpc`,
        context: context as PluginCommandContext,
      })
    } catch (err) {
      if (err instanceof HttpError) {
        const typed = err.body as { error?: { code?: string; message?: string } } | undefined
        throw rpcFailure(err.status, typed?.error?.code ?? 'rpc-error', typed?.error?.message ?? err.message)
      }
      throw rpcFailure(422, 'rpc-error', err instanceof Error ? err.message : String(err))
    }
    if (result.type !== 'notification' || result.content?.kind !== 'text') {
      throw rpcFailure(502, 'invalid-result', 'clientData command must return notification text content')
    }
    let data: unknown
    try {
      data = JSON.parse(result.content.text)
    } catch {
      throw rpcFailure(502, 'invalid-result', 'clientData command returned non-JSON text')
    }
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > SESSION_RPC_RESPONSE_MAX_BYTES) {
      throw rpcFailure(502, 'response-too-large', `response exceeds ${SESSION_RPC_RESPONSE_MAX_BYTES} bytes`)
    }
    return c.json({ ok: true, data })
  })

  // Client runtime bundle (runtime v2 `runtime.client`). This is full-trust
  // code that executes in the app's own origin — the plugin has already been
  // consented to, and this route is NOT a sandbox. It only shields the host
  // from path escapes and oversized files.
  app.get('/:id/client.js', async (c) => {
    const id = c.req.param('id')
    const record = manager.getRecord(id)
    if (!record) throw new HttpError(404, 'app plugin not found')
    const manifest = record.manifest as { runtime?: { client?: string } } | undefined
    const entry = manifest?.runtime?.client
    if (!entry) throw new HttpError(404, 'plugin declares no runtime.client')
    const pErr = validateRelativePath(entry, { isWindows: process.platform === 'win32' })
    if (pErr) throw new HttpError(400, `invalid client entry: ${pErr}`)
    const target = resolvePath(record.source.path, entry)
    const realTarget = await fs.realpath(target).catch(() => {
      throw new HttpError(404, 'client bundle not found')
    })
    const realPluginDir = await fs.realpath(record.source.path).catch(() => record.source.path)
    if (!isPathInside(realTarget, realPluginDir, { isWindows: process.platform === 'win32' })) {
      throw new HttpError(400, 'client entry escapes the plugin directory')
    }
    const stat = await fs.stat(realTarget).catch(() => {
      throw new HttpError(404, 'client bundle not found')
    })
    if (!stat.isFile()) throw new HttpError(400, 'client entry is not a file')
    if (stat.size > CLIENT_BUNDLE_MAX_BYTES) {
      throw new HttpError(413, `client bundle exceeds ${CLIENT_BUNDLE_MAX_BYTES} bytes`)
    }
    const body = await fs.readFile(realTarget)
    return c.body(body, 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      // A committed update flips the version/hash; never let a stale bundle
      // survive a reload.
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
  })

  // Static asset serving for plugin-supplied images (status indicators, etc.).
  // Path-containment-checked: the asset must be inside the plugin's install dir.
  app.get('/:id/assets/*', async (c) => {
    const id = c.req.param('id')
    const info = manager.get(id)
    if (!info) throw new HttpError(404, 'app plugin not found')
    const record = manager.getRecord(id)
    if (!record) throw new HttpError(404, 'app plugin record not found')
    const pluginDir = record.source.path
    // c.req.path is the FULL path (e.g. /api/app-plugins/fixture.nyan/assets/nyan.svg);
    // the helper extracts everything after the /assets/ segment.
    const assetPath = assetPathFromRequestPath(c.req.path, id)
    const { body, mime } = await readPluginAsset(pluginDir, assetPath)
    return c.body(body, 200, pluginAssetHeaders(mime))
  })

  return app
}
