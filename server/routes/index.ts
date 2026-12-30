// REST routes for the SessionManager.
//
// Real-time streaming (messages, permissions, context usage) is handled
// by the WebSocket layer in ws.ts, not here.

import { Hono } from 'hono'
import { SessionManager } from '../session-manager.js'
import { HttpError, createErrorHandler } from '../errors.js'
import { isJsonContentType } from '../request-guard.js'
import type { McpConfigStore } from '../mcp-config.js'
import type { UploadStore } from '../upload-store.js'
import type { AgentStoreReadSurface } from '../../shared/agent-definitions.js'
import { buildSessionRouter } from './sessions.js'
import { createOutgoingMentions, createScheduledSendPlan } from '../outgoing-message.js'
import type { PluginMentionHost } from '../plugin-mentions.js'
import { buildPermissionRouter } from './permissions.js'
import { buildPlanReviewRouter } from './plan-reviews.js'
import { buildElicitationRouter } from './elicitation.js'
import { buildDialogRouter } from './dialog.js'
import { buildClientDebugRouter } from './client-debug.js'
import { buildUploadRouter } from './uploads.js'
import { buildImageUploadRouter } from './image-uploads.js'
import { buildPreviewGrantRouter } from './preview-grants.js'
import { AttachmentObjectStore } from '../attachment-object-store.js'
import { buildRecapRouter } from './recap.js'
import { buildConfigRouter } from './config-routes.js'
import { buildDaemonRouter } from './daemon-routes.js'
import { buildProfilesRouter } from './profiles.js'
import { buildContributionSourceRouter } from './contribution-sources.js'
import { buildWebImportRouter } from './web-import.js'
import type { ContributionRegistry } from '../session-contributions/registry.js'
import { buildGitWriteRouter } from './git-write.js'
import { buildUpdateRouter } from './update-routes.js'
import { buildSearchRouter } from './search.js'
import { buildSkillsRouter } from './skills.js'
import { buildHooksRouter } from './hooks.js'
import { buildDiagnosticsRouter } from './diagnostics.js'
import { buildStorageStatsRouter } from './storage-stats.js'
import { buildStructuredRouter } from './structured.js'
import { buildFirstPartyRouter } from './first-party.js'
import { buildOpenPathRouter } from './open-path.js'
import { ScheduledSendManager } from '../scheduled-send-manager.js'
import { buildScheduledSendRouter } from './scheduled-sends.js'
import { buildMetricsRouter } from './metrics.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore } from '../preset-store.js'
import type { AutomationService } from '../automation-service.js'
import { buildAutomationRouter } from './automations.js'

/** Minimal request surface the JSON helpers need. Hono's `c.req` satisfies it. */
export interface JsonBodyReader {
  json<T>(): Promise<T>
  header(name: string): string | undefined
}

/** Parse a JSON body of ANY shape and return it as T. Malformed input is a 400
 *  rather than a silent fallback to `{}`; nothing else is validated — use
 *  safeJson when the handler needs an object.
 *
 *  The body MUST be declared `Content-Type: application/json` (charset
 *  optional), else 415. This is the CSRF choke point for JSON writes: a
 *  cross-site page can only send text/plain / form bodies without a CORS
 *  preflight, so refusing them here covers every JSON-body route at once.
 *  Multipart upload routes never call this helper. */
export async function safeJsonValue<T>(req: JsonBodyReader): Promise<T> {
  if (!isJsonContentType(req.header('content-type'))) {
    throw new HttpError(415, 'Content-Type must be application/json')
  }
  try {
    return await req.json<T>()
  } catch {
    throw new HttpError(400, 'Malformed JSON body')
  }
}

/** Parse a JSON body that MUST be an object.
 *
 *  The type parameter is an assertion, not a check: a JSON `null` parses fine
 *  and comes back as null, so a handler reading `body.field` off it threw a
 *  TypeError and answered an opaque 500 — and a JSON array/array-of-anything
 *  sailed past per-field guards into a bogus 200. Validating here covers every
 *  endpoint at once instead of a hand-rolled copy in each one (they had already
 *  grown to 14 in 4 different spellings, one omitting the array check).
 *
 *  Use safeJsonValue for a body that may legitimately be a non-object.
 *  Same Content-Type rule as safeJsonValue (415 when not application/json). */
export async function safeJson<T>(req: JsonBodyReader): Promise<T> {
  const value = await safeJsonValue<unknown>(req)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Body must be a JSON object')
  }
  return value as T
}

/** Optional JSON-object body for routes whose body is all-optional flags
 *  (resume, fork, uninstall, marketplace remove). Callers used to wrap
 *  safeJson in `.catch(() => fallback)`, which also swallowed the 415 — a
 *  declared text/plain body was silently read as "no body".
 *
 *  - No Content-Type → `fallback` (a body-less POST/DELETE; any body bytes are
 *    ignored, so an untyped cross-site body can't set a flag either).
 *  - Declared non-JSON Content-Type → 415, same as safeJson.
 *  - Malformed JSON / non-object → `fallback` (the historical lenience). */
export async function safeJsonOptional<T>(req: JsonBodyReader, fallback: T): Promise<T> {
  if (!req.header('content-type')) return fallback
  return safeJson<T>(req).catch((err: unknown) => {
    if (err instanceof HttpError && err.status === 415) throw err
    return fallback
  })
}

export function buildApiRouter(
  sm: SessionManager,
  configDir?: string,
  uploadStore?: UploadStore,
  agentDefinitionStore?: AgentStoreReadSurface,
  host: 'web' | 'desktop' = 'web',
  mcpConfigStore?: McpConfigStore,
  /** Plugin-contributed mention sources (phase 5.3). Absent on hosts that
   *  never built an AppPluginManager (tests, standalone tooling). */
  mentionHost?: PluginMentionHost,
  /** Session-contribution catalog. Absent on tests/standalone tooling that
   *  never build a registry; the generic routes are then unmounted. */
  contributionRegistry?: ContributionRegistry,
  /** Preset create-time composition (`POST /sessions` `preset`). The resolver
   *  maps a preset document to session fields; the store supplies the revision
   *  hash persisted with the session. Both absent = preset creates are a 400. */
  presetResolver?: PresetResolver,
  presetStore?: PresetStore,
  automationService?: AutomationService,
): Hono {
  const app = new Hono()

  app.onError(createErrorHandler('[api]'))

  // Scheduled sends: in-memory manager whose `send` delegate routes through
  // the same sm.send/sendContent as POST /messages. Session deletion is
  // observed via the global removed feed and drops that session's schedules.
  //
  // Phase 5.4: the delegate runs the SAME outgoing preparation as the POST
  // route before it hands the body to sm — at fire time, not at create time, so
  // a cross-session reference reflects the state at delivery. A preparation
  // failure falls back to the raw body (see createScheduledSendPlan): a missing
  // context block must never turn a message into a terminal `failed` schedule.
  const outgoing = createOutgoingMentions({
    sm,
    agentDefinitionStore,
    contributionRegistry: typeof sm.getContributionRegistry === 'function' ? sm.getContributionRegistry() : undefined,
    mentionHost,
  })
  const scheduledSends = new ScheduledSendManager({
    send: createScheduledSendPlan({ sm, prepare: outgoing.prepare }),
    subscribeGlobal: () => sm.subscribeGlobal(),
    isRebuildPending: (sessionId) => sm.isRebuildPending(sessionId),
  })
  app.route('/', buildScheduledSendRouter(sm, scheduledSends))

  // Health / version
  app.get('/health', (c) => c.json({ ok: true, sessions: sm.sessionCount() }))

  // Mount sub-routers in the same order as the original routes.ts
  // to preserve Hono's route-matching priority.
  app.route('/', buildMetricsRouter({
    // Derived at read time — see buildMetricsRouter's doc comment.
    permissions_pending: () => sm.totalPendingPermissions(),
  }))
  app.route('/', buildConfigRouter(sm, configDir))
  // Daemon auto-start — needs the state dir for the <stateDir>/daemon/* control
  // files; configDir IS the state dir (the same value buildConfigRouter writes).
  // Only mounted when a configDir was provided — other buildApp callers (tests,
  // standalone tooling) skip it cleanly, same as the mpStore router below.
  if (configDir) {
    app.route('/', buildDaemonRouter(configDir))
  }
  app.route('/', buildProfilesRouter(configDir, sm))
  app.route('/', buildSessionRouter(sm, agentDefinitionStore, configDir, mentionHost, presetResolver, presetStore))
  app.route('/', buildHooksRouter(sm))
  app.route('/', buildSkillsRouter(sm))
  app.route('/', buildDiagnosticsRouter(sm))
  // Read-only conversation storage statistics. Needs the state dir (what to
  // scan) and session metadata (row labels); skipped by standalone callers
  // without a configDir, same as the other state-dir routes.
  if (configDir) {
    app.route('/', buildStorageStatsRouter({
      stateDir: configDir,
      sessions: () => sm.list().map((s) => ({ id: s.id, title: s.title, cwd: s.cwd })),
    }))
  }
  app.route('/', buildUploadRouter(sm, uploadStore))
  // HTML file previews: a grant-scoped, directory-confined origin (CSP'd to
  // its own path) so a previewed prototype's sibling css/js load naturally.
  // No dependencies — grants are process-memory and the auth gate sits above.
  app.route('/', buildPreviewGrantRouter())
  // Durable image references: upload + content routes, mounted beside the
  // file upload routes so the same request guard + web-access auth gate
  // covers them. Needs only the state dir (configDir) — image refs are
  // global, so no UploadStore registry is involved. Other buildApp callers
  // (tests, standalone tooling) without a state dir skip it cleanly.
  if (configDir) {
    app.route('/', buildImageUploadRouter(sm, new AttachmentObjectStore(configDir)))
  }
  app.route('/', buildPermissionRouter(sm))
  app.route('/', buildPlanReviewRouter(sm))
  app.route('/', buildElicitationRouter(sm))
  app.route('/', buildDialogRouter(sm))
  app.route('/', buildClientDebugRouter(sm))
  app.route('/', buildRecapRouter(sm))
  app.route('/', buildSearchRouter(sm))
  app.route('/', buildStructuredRouter(sm))
  app.route('/', buildOpenPathRouter())
  if (contributionRegistry) {
    app.route('/', buildContributionSourceRouter(sm, contributionRegistry))
  }
  // Desktop-only: importing the web build's config into the desktop state dir.
  // Mounted ONLY on the desktop host — the web host has nothing to import from
  // (source and target would be the same dir), so the import surface simply does
  // not exist there. Don't read a status code into that: an unmounted GET is
  // caught by whatever handles unmatched paths, and in a built tree that is
  // app.ts's SPA fallback (index.html, 200), not app.notFound's JSON 404.
  //
  // mcpConfigStore is the SAME instance SessionManager holds (bootstrap hands
  // one BuildApp, which hands it to both) — the import must not construct a
  // second store, or the two would write over each other's mcp-config.json.
  if (host === 'desktop' && configDir && mcpConfigStore) {
    app.route('/', buildWebImportRouter({ configDir, mcpStore: mcpConfigStore }))
  }
  app.route('/', buildGitWriteRouter(sm))
  if (automationService) {
    app.route('/', buildAutomationRouter(automationService))
  }
  // Update checker — exposes GET /update-info for the in-app upgrade
  // prompt. Stateless, so no SessionManager or store dependency.
  app.route('/', buildUpdateRouter(host))
  // Live in-process tool-server diagnostics (GET /tool-servers) — the
  // in-process analog of the normal MCP "List tools" probe. Stateless, like
  // the update router: serves the code-registered registry directly.
  app.route('/', buildFirstPartyRouter())

  return app
}
