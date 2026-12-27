// Compose the Hono app: request guard (Host/Origin, when TCP-bound), CORS for
// dev, REST + WebSocket on /api, static client on /.

import { Hono } from 'hono'
import type { Context, Next } from 'hono'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import { serverDefaultCwd } from './default-cwd.js'
import { existsSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionManager } from './session-manager.js'
import { apiResponseMiddleware } from './api-response-edge.js'
import { createSpaFallback, createStaticAssetsHandler } from './static-assets.js'
import { buildAuthMiddleware, getWebAuth } from './auth.js'
import { isLoopbackHost, lanIPv4Addresses } from './net.js'
import { createErrorHandler } from './errors.js'
import { buildApiRouter } from './routes/index.js'
import { buildFsRouter } from './fs-routes.js'
import { buildEditLocateRouter } from './edit-locate-routes.js'
import { buildBackgroundRouter } from './background-routes.js'
import { buildMcpConfigRouter } from './mcp-routes.js'
import { buildSnippetRouter } from './snippet-routes.js'
import { buildAgentDefinitionsRouter } from './agent-definition-routes.js'
import { buildPresetsRouter } from './routes/presets.js'
import { metrics } from './metrics.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import type { PresetStore } from './preset-store.js'
import { createPresetResolver, type PresetResolver } from './preset-resolver.js'
import { buildUiStateRouter } from './routes/ui-state-routes.js'
import { buildResetRouter } from './routes/reset.js'
import type { ContributionRegistry } from './session-contributions/registry.js'
import { config as serverConfig, effectiveDefaultProvider, MAX_PASTED_IMAGE_BYTES } from './config.js'
import { createLogger } from './log.js'
import type { SessionStore } from './persistence.js'
import type { McpConfigStore } from './mcp-config.js'
import type { ManagedMcpRegistry } from './mcp/managed-registry.js'
import type { ConnectorAccountRegistry } from './connector-accounts/registry.js'
import { buildConnectorOAuthRouter } from './connector-oauth-routes.js'
import { buildConnectorAccountRouter } from './connector-accounts/routes.js'
import type { SnippetStore } from './snippet-store.js'
import type { UploadStore } from './upload-store.js'
import type { UiStateStore } from './ui-state-store.js'
import type { AppPluginManager } from './app-plugins/app-plugin-manager.js'
import { buildAppPluginRouter } from './app-plugins/routes.js'
import type { AppPluginMarketplaceStore } from './app-plugins/marketplace-store.js'
import { buildAppPluginMarketplaceRouter } from './app-plugins/marketplace-routes.js'
import { isStreamingUploadPath } from './stream-upload.js'
import { buildRequestGuardMiddleware, createRequestGuard, devOrigins, devVitePort } from './request-guard.js'
import type { AutomationService } from './automation-service.js'

const appLog = createLogger('app')

/** CORS fallback for an app with no TCP bind (desktop / tests): only the
 *  Vite dev origins are reflected. With a bind, the request guard's exact
 *  origin allowlist (bound origins + dev origins) is the authority. */
const DEV_ORIGINS = new Set(devOrigins())

export interface AppOptions {
  /** Directory containing the built frontend (dist/client). */
  clientDir?: string
  /** Multi-session pool manager (created lazily if omitted). */
  sessionManager?: SessionManager
  /** Metadata store. If provided without `sessionManager`, a new manager
   *  is constructed wired up to this store. Ignored when `sessionManager`
   *  is supplied (assume the caller already wired it). */
  sessionStore?: SessionStore
  /** Global MCP server config store. Mounted as /api/mcp-config and
   *  passed to SessionManager for merging into new sessions. */
  mcpConfigStore?: McpConfigStore
  /** Plugin-managed connector MCP servers. Mounted as /api/connectors (OAuth
   *  callback). */
  managedMcpRegistry?: ManagedMcpRegistry
  /** Connector account registry. Mounted as /api/connector-accounts. */
  connectorAccounts?: ConnectorAccountRegistry
  /** Composer snippet store. Mounted as /api/snippets. Persists the
   *  user's reusable text macros to disk (previously localStorage-only). */
  snippetStore?: SnippetStore
  /** Read-only agent definition surface (the YAML preset store, or the legacy
   *  JSON store in tests). Feeds Options.agents at spawn and backs the
   *  compatibility GET /api/agent-definitions listing. Writes live under
   *  /api/presets instead. */
  agentDefinitionStore?: AgentStoreReadSurface
  /** YAML preset store. The same instance as `agentDefinitionStore` in
   *  bootstrap; accepted separately for the write surface (preset CRUD). */
  presetStore?: PresetStore
  /** Catalog resolver previewing the session options a preset would compose.
   *  Built by bootstrap against the live plugin/tool-server/MCP catalogs;
   *  standalone callers may omit it (the mount then resolves against empty
   *  catalogs, so only presets without composition references succeed). */
  presetResolver?: PresetResolver
  /** Notify the host that the preset catalog changed (the settings hub
   *  publishes its existing `'agents'` frame). */
  onPresetsChange?: () => void
  /** Uploaded-file registry store. Powered by buildUploadRouter: records
   *  POST /uploads traffic (unified upload route) and mounts GET /uploads,
   *  DELETE /uploads/by-path, DELETE /uploads/:id for the Uploads Manager
   *  dialog. Optional — standalone builds (tests, tooling) without it
   *  return 404 for all upload routes. */
  uploadStore?: UploadStore
  /** UI layout state store. Mounted as /api/ui-state. Persists session
   *  groups, sidebar order, and collapsed groups to disk (previously
   *  localStorage-only). */
  uiStateStore?: UiStateStore
  /** Session-contribution registry. When provided, the generic
   *  /api/contribution-sources and per-session selection routes are mounted.
   *  Optional so tests / standalone buildApp callers keep working. */
  contributionRegistry?: ContributionRegistry
  /** App Plugin manager. When provided, the /api/app-plugins/* routes are
   *  mounted and the WS layer broadcasts app-plugin state frames. Optional
   *  so tests / standalone buildApp callers keep working without it. */
  appPluginManager?: AppPluginManager
  /** App Plugin marketplace store. When provided alongside
   *  `appPluginManager`, the /api/app-plugins/marketplaces/* routes are
   *  mounted (add/refresh/remove GitHub marketplaces + install plugins). */
  appPluginMarketplaceStore?: AppPluginMarketplaceStore
  /** Default values exposed via GET /api/config (used by the "new session" form).
   *  The default workspace is NOT here: it lives in one place
   *  (`serverDefaultCwd()`), so no surface can advertise a different one. */
  defaults?: { model?: string }
  /** State directory containing config.json. Passed to the API router
   *  so the setup endpoint can write config changes to disk. */
  configDir?: string
  /** Host/port the server is bound to. Used by GET /api/access-info to
   *  build the LAN URLs + QR codes shown in the "open on phone" dialog.
   *  When omitted, access-info reports no LAN reachability. */
  bind?: { host: string; port: number }
  /** Which host is serving the app (see ServerContextOptions.host). */
  host?: 'web' | 'desktop'
  /** Trust the Vite dev-server origins (`devOrigins()`) for writes, WS and
   *  CORS. Set only in a dev runtime (bootstrap passes isDevRuntime). */
  trustDevOrigins?: boolean
  /** Durable automation service. When provided, /api/automations routes are
   *  mounted. Optional so standalone buildApp callers keep working. */
  automationService?: AutomationService
}

/**
 * Find the built client directory. We walk a few candidates so both the bundled
 * dist/cli.mjs (sibling dist/client/) and source `tsx server/cli.ts` (dist/
 * a few levels up) work without config.
 */
function resolveClientDir(override?: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    override,
    resolvePath(here, 'client'), // when bundled as dist/cli.mjs
    resolvePath(here, '..', 'dist', 'client'), // when running tsx from server/
    resolvePath(here, '..', '..', 'dist', 'client'),
  ].filter((x): x is string => !!x)

  for (const dir of candidates) {
    if (existsSync(resolvePath(dir, 'index.html'))) return dir
  }
  return null
}

/** Security headers for every response — light, non-breaking defaults. CSP
 *  is deliberately omitted because inline scripts and eval are used by the
 *  client bundle; adding it incorrectly would break the app. Exported for
 *  its own test: preview documents (/api/preview/*) exist to be framed by
 *  the app itself (grant-scoped origin, sandboxed iframe) — DENY would blank
 *  them, so only they get SAMEORIGIN. */
export async function securityHeadersMiddleware(c: Context, next: Next): Promise<void> {
  await next()
  c.res.headers.set('X-Content-Type-Options', 'nosniff')
  c.res.headers.set(
    'X-Frame-Options',
    c.req.path.startsWith('/api/preview/') ? 'SAMEORIGIN' : 'DENY',
  )
  c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.res.headers.set('X-XSS-Protection', '1; mode=block')
}

export function buildApp(opts: AppOptions = {}): { app: Hono; sessionManager: SessionManager } {
  const agentStore = opts.agentDefinitionStore ?? opts.presetStore
  const sessionManager =
    opts.sessionManager ??
    new SessionManager({
      store: opts.sessionStore,
      mcpConfigStore: opts.mcpConfigStore,
      agentStore,
      autoResume: true,
    })
  const app = new Hono()

  // Global error handler — catches unhandled errors from sub-routers
  // (e.g. buildFsRouter) that don't have their own onError.
  app.onError(createErrorHandler('[app]'))

  // JSON 404 for unmatched /api/* routes (consistent with API error contract).
  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: `not found: ${c.req.method} ${c.req.path}` }, 404)
    }
    return c.text('Not found', 404)
  })

  // Request guard (server/request-guard.ts): Host allowlist on every request
  // (DNS rebinding) + Origin rule on writes (CSRF). Installed only when the
  // app has a real TCP bind — the desktop host serves crw://app through
  // in-process app.fetch with no listener. First app.use so OPTIONS
  // preflights and static assets are Host-checked too.
  const guard = opts.bind
    ? createRequestGuard({
        bind: opts.bind,
        // devOriginPort covers the loopback devOrigins() AND the LAN-interface
        // Vite origins (dev:host cross-machine), matched lazily. devOrigins()
        // stays for the no-bind CORS fallback above.
        devOriginPort: opts.trustDevOrigins ? devVitePort() : undefined,
      })
    : undefined
  if (guard) app.use('*', buildRequestGuardMiddleware(guard))

  app.use('*', cors({
    origin: (origin) => {
      // No Origin header (same-origin, curl, non-browser clients) — allow.
      if (!origin) return '*'
      // Reflect only the exact trusted origins (scheme + host + port).
      // Remote pages and other local ports cannot read this API.
      if (guard) return guard.isTrustedOrigin(origin) ? origin : ''
      try {
        return DEV_ORIGINS.has(new URL(origin).origin) ? origin : ''
      } catch {
        return ''
      }
    },
    credentials: false,
  }))

  // Security headers — light, non-breaking defaults. CSP is deliberately
  // omitted because inline scripts and eval are used by the client bundle;
  // adding it incorrectly would break the app.
  app.use('*', securityHeadersMiddleware)

  // Reject oversized request bodies early. This covers the *buffered* paths —
  // JSON message payloads (base64 images inflate ~1.33x) and the config/store
  // routes. The two file-upload routes are exempt: they stream, and Hono's
  // bodyLimit reads a chunked body into memory before calling next(), which
  // would defeat that. Their size limit is enforced by streamUploads while it
  // writes. Keep this default (the small one) — only listed paths are exempt,
  // so a path-detection mistake fails closed.
  const MAX_BODY_BYTES = 32 * 1024 * 1024
  const smallBodyLimit = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: 'request body too large' }, 413),
  })
  app.use('*', (c, next) => (isStreamingUploadPath(c.req.path) ? next() : smallBodyLimit(c, next)))

  // Web access gate. No-op unless auth is enabled (set by cli.ts when
  // bound to a non-loopback host or when an access token is configured).
  // Runs after the request guard + CORS + body-limit, before logging +
  // routes + static, so an
  // unauthenticated request never reaches the API, the WS, or the client
  // bundle.
  app.use('*', buildAuthMiddleware())

  const httpLog = createLogger('http')
  app.use('*', async (c, next) => {
    // Basic request log — helps when diagnosing CLI issues.
    // Only log API routes to avoid noise from static asset serving.
    if (!c.req.path.startsWith('/api/')) return next()
    const start = Date.now()
    await next()
    const ms = Date.now() - start
    if (c.req.path !== '/api/health') {
      // Route through the scope logger (not bare console.log) so this — the
      // highest-volume log line — actually reaches the file sink when file
      // logging is enabled. Bare console.log bypasses writeToFile().
      httpLog.info(`[${c.req.method}] ${c.req.path} → ${c.res.status} (${ms}ms)`)
    }
    // Metrics: record under the ROUTE TEMPLATE (not the concrete path) to
    // keep label cardinality bounded. Verified against hono 4.12: for an
    // UNMATCHED /api request `c.req.routePath` resolves to the deepest
    // executed middleware pattern ('/api/*'), NOT the request path — so the
    // label space stays finite. Do NOT switch this to `c.req.path`: that
    // would give every probed/typo'd URL its own permanent histogram series.
    // /api/metrics excludes itself to avoid self-excitation when the panel
    // polls.
    if (c.req.path !== '/api/health' && c.req.path !== '/api/metrics') {
      metrics.observe('http_request_ms', ms, { route: `${c.req.method} ${c.req.routePath}` })
    }
  })

  // Edge policy for API GET JSON: ETag/304 + gzip/brotli for larger bodies.
  // Registered after logging/auth so it wraps only the API routes themselves.
  app.use('/api/*', apiResponseMiddleware())

  // Preset resolver shared by the /api/presets preview route and the session
  // create route. Bootstrap passes the one it built against the live catalogs;
  // the fallback keeps standalone buildApp callers mountable (empty catalogs
  // only matter if such a caller resolves a preset with composition refs).
  const presetResolver = opts.presetStore
    ? opts.presetResolver ?? createPresetResolver(opts.presetStore, {
        toolServerNames: () => [],
        mcpServerNames: () => [],
      })
    : undefined

  const apiRouter = buildApiRouter(
    sessionManager,
    opts.configDir,
    opts.uploadStore,
    agentStore,
    opts.host,
    opts.mcpConfigStore,
    // App plugins own additional mention families (phase 5.3). The adapter is
    // narrowed to the three calls the mention pipeline needs, so the router
    // never reaches into the plugin manager directly.
    opts.appPluginManager?.mentionHost(),
    opts.contributionRegistry,
    // Create-time preset composition; absent presetStore leaves `preset`
    // unsupported (a 400), never a partial resolution.
    presetResolver,
    opts.presetStore,
    opts.automationService,
  )
  // Expose server defaults to the UI (used to prefill the "new session" form).
  // The fallback model string is sent through to the SDK unchanged when the
  // user doesn't override it; CLI `--model` and UI field both win over this.
  apiRouter.get('/config', (c) => {
    const activeProfile = serverConfig.profiles.find((p) => p.id === serverConfig.activeProfileId) ?? serverConfig.profiles[0]
    return c.json({
      configured: !!serverConfig.authToken,
      // `configured` is active-profile-scoped for the setup write contract;
      // the client's first-run gate also needs to know whether ANY profile
      // still holds a token, so switching to a tokenless profile does not
      // bounce an already-configured app back into the setup wizard.
      hasAnyConfiguredProfile: serverConfig.profiles.some((p) => !!p.authToken),
      // The effective default (native — the only provider), read live. The
      // create dialog preselects it; provider-less creates resolve it
      // server-side through SessionManager's own effective default.
      defaultProvider: effectiveDefaultProvider(),
      defaults: {
        // One authority: resolved once by createServerContext. This route,
        // /config/full, /fs/home and session creation all read the same value.
        cwd: serverDefaultCwd(),
        model: opts.defaults?.model ?? serverConfig.defaultModel,
      },
      models: serverConfig.modelList,
      // The create dialog resolves per-model reasoning levels client-side with
      // the shared resolver; the wire only carries the active profile's
      // declarations (key omitted when nothing is declared).
      ...(activeProfile?.modelCapabilities ? { modelCapabilities: { ...activeProfile.modelCapabilities } } : {}),
      ...(activeProfile?.modelContextWindows ? { modelContextWindows: { ...activeProfile.modelContextWindows } } : {}),
      maxGroupPanels: serverConfig.maxGroupPanels,
      maxUploadBytes: serverConfig.maxUploadBytes,
      maxPastedImageBytes: MAX_PASTED_IMAGE_BYTES,
      showPinnedUserMessage: serverConfig.showPinnedUserMessage,
      autoRecap: serverConfig.autoRecap,
      transcriptDetail: serverConfig.transcriptDetail,
      appToolsGit: serverConfig.appToolsGit,
      firstPartyTools: serverConfig.firstPartyTools,
      rowGap: serverConfig.rowGap,
      textSpacing: serverConfig.textSpacing,
      fontSize: serverConfig.fontSize,
      animationSpeed: serverConfig.animationSpeed,
      activeProfileId: serverConfig.activeProfileId,
      activeProfileName: activeProfile?.name ?? 'Default',
    })
  })

  // Access info for the "open on phone" (QR) dialog. Mounted on the
  // authed apiRouter so only an already-signed-in client can read the
  // token (it's an httpOnly cookie, invisible to client JS otherwise).
  // Returns the LAN token-URLs the frontend renders as QR codes; empty
  // when the server is bound to loopback (no phone can reach it).
  apiRouter.get('/access-info', (c) => {
    const { accessToken, authEnabled } = getWebAuth()
    const port = opts.bind?.port
    const boundHost = opts.bind?.host ?? '127.0.0.1'
    const lanReachable = !!port && !isLoopbackHost(boundHost)
    const tokenQuery = authEnabled && accessToken ? `/?token=${accessToken}` : '/'
    const urls = lanReachable
      ? lanIPv4Addresses().map((ip) => ({ ip, url: `http://${ip}:${port}${tokenQuery}` }))
      : []
    return c.json({ authEnabled, boundHost, lanReachable, port: port ?? null, urls })
  })

  app.route('/api', apiRouter)
  app.route('/api/fs', buildFsRouter())
  app.route('/api/edit-locate', buildEditLocateRouter())
  if (opts.configDir) {
    app.route('/api/background', buildBackgroundRouter({ dir: join(opts.configDir, 'backgrounds') }))
  }
  if (opts.mcpConfigStore) {
    app.route('/api/mcp-config', buildMcpConfigRouter(opts.mcpConfigStore))
  }
  if (opts.managedMcpRegistry) {
    app.route('/api/connectors', buildConnectorOAuthRouter(opts.managedMcpRegistry, opts.connectorAccounts))
  }
  if (opts.connectorAccounts) {
    app.route('/api/connector-accounts', buildConnectorAccountRouter(opts.connectorAccounts))
  }
  if (opts.snippetStore) {
    app.route('/api/snippets', buildSnippetRouter(opts.snippetStore))
  }
  if (agentStore) {
    app.route('/api/agent-definitions', buildAgentDefinitionsRouter(agentStore))
  }
  if (opts.presetStore && presetResolver) {
    app.route(
      '/api/presets',
      buildPresetsRouter(opts.presetStore, presetResolver, opts.onPresetsChange ?? (() => {})),
    )
  }
  if (opts.uiStateStore) {
    app.route('/api/ui-state', buildUiStateRouter(opts.uiStateStore))
  }
  if (opts.mcpConfigStore && opts.snippetStore && opts.uiStateStore) {
    app.route('/api', buildResetRouter({ sm: sessionManager, configDir: opts.configDir ?? '', mcpStore: opts.mcpConfigStore, snippetStore: opts.snippetStore, uiStateStore: opts.uiStateStore }))
  }
  if (opts.appPluginManager && opts.appPluginMarketplaceStore) {
    // Mount the marketplace router BEFORE the generic /:id router — Hono
    // matches the first registered route, so `GET /api/app-plugins/marketplaces`
    // would otherwise be swallowed by `GET /:id` (id="marketplaces") in
    // buildAppPluginRouter and 404 as an unknown plugin.
    app.route('/api/app-plugins/marketplaces', buildAppPluginMarketplaceRouter(opts.appPluginMarketplaceStore, opts.appPluginManager))
  }
  if (opts.appPluginManager) {
    app.route('/api/app-plugins', buildAppPluginRouter(opts.appPluginManager))
  }

  const clientDir = resolveClientDir(opts.clientDir)
  if (clientDir) {
    appLog.info(`serving client from ${clientDir}`)
    // Static assets: precompressed .br/.gz siblings, ETag/304, immutable
    // caching for hashed /assets/*, no-cache revalidation otherwise. Missing
    // paths fall through to the SPA fallback (index.html read once at startup).
    app.use('/*', createStaticAssetsHandler(clientDir))
    const spaFallback = createSpaFallback(clientDir)
    app.get('*', (c) => {
      if (spaFallback) return spaFallback.respond(c)
      return c.text('index.html not found', 404)
    })
  } else {
    app.get('/', (c) =>
      c.text(
        'claude-react-web API is running, but no built client was found.\n' +
        'Run `npm run build` to produce dist/client, or use `npm run dev` for the Vite dev server.',
      ),
    )
  }

  return { app, sessionManager }
}
