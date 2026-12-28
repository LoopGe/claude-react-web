// Session routes: CRUD, messaging, control, MCP/plugin per-session, queries.

import { Hono } from 'hono'
import { existsSync } from 'node:fs'
import { serverDefaultCwd, withDefaultCwd } from '../default-cwd.js'
import type { Options, PermissionMode } from '../../shared/sdk-shapes/index.js'
import { SessionManager } from '../session-manager.js'
import { cwdMissing, workingDirMissingMsg } from '../working-dir.js'
import { safeJson, safeJsonOptional } from './index.js'
import type { TranscriptDetailMode } from '../../shared/transcript-detail.js'
import { TRANSCRIPT_DETAIL_MODES, isTranscriptDetailMode } from '../../shared/transcript-detail.js'
import { agentUnusableReason, normalizeAgentName } from '../agent-definition-store.js'
import type { AgentStoreReadSurface } from '../../shared/agent-definitions.js'
import { isAcceptedPermissionMode, permissionModeList } from '../permission-modes.js'
import type { SdkAgentPermissionMode } from '../../shared/permission-modes.js'
import { formatHooksValidationErrors, toSdkHooksSettings, validateSessionHooksConfig } from '../../shared/hooks.js'
import { coerceThinkingSetting } from '../../shared/session-info.js'
import { coerceTaskBudget } from '../persistence.js'
import { isValidEffortId } from '../../shared/model-capability.js'
import { coerceToolProfile } from '../../shared/tool-profile.js'
import { createLogger } from '../log.js'
import { config } from '../config.js'
import { validateSendBody } from '../send-body.js'
import { HttpError } from '../errors.js'
import {
  type PresetCreateBody,
  narrowCreateBody,
  validateEnabledMcpServers,
  validateEnabledPlugins,
  validateEnv,
  validateStringArray,
} from './sessions-create-body.js'
import { registerSessionTeamRoutes } from './sessions-team.js'
import { registerSessionWorkspaceRoutes } from './sessions-workspace.js'
import type { TranscriptPageResponse } from '../../shared/transcript-page.js'
import { createSessionSearchIndex } from '../session-search-index.js'
import { worktreeIsDirty } from '../git.js'
import { worktreePathOf } from '../session-worktree.js'
import { imagePayloadOfMessage } from '../../shared/user-frames.js'
import { metrics } from '../metrics.js'
import { TASK_RESULT_PAGE_MAX_CHARS } from '../../shared/tasks.js'
import { splitMentionContext } from '../../shared/session-mention.js'
import { isContextRefKind } from '../../shared/context-usage.js'
import { isImageRefBlock } from '../../shared/image-attachment.js'
import { AUTO_TITLE_MAX_IMAGES } from '../../shared/auto-title.js'
import { createOutgoingMentions } from '../outgoing-message.js'
import { fetchMentionCandidates, type PluginMentionHost } from '../plugin-mentions.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore } from '../preset-store.js'

const log = createLogger('http')





/** Cumulative base64 image payload of one history page. */
function recordHistoryPageImages(messages: readonly unknown[]): void {
  let images = 0
  let bytes = 0
  for (const message of messages) {
    const payload = imagePayloadOfMessage(message)
    images += payload.images
    bytes += payload.bytes
  }
  if (images > 0) {
    metrics.count('history_page_images', undefined, images)
    metrics.count('history_page_image_base64_bytes', undefined, bytes)
  }
}



export function buildSessionRouter(
  sm: SessionManager,
  agentDefinitionStore?: AgentStoreReadSurface,
  // The state dir (AppOptions.configDir — bootstrap passes stateDir here).
  // Isolated worktrees live under <stateDir>/worktrees/<sessionId>, the same
  // layout session-worktree.ts provisions against the manager's store dir.
  stateDir?: string,
  // Plugin-contributed mention sources (phase 5.3). Absent means no plugin
  // family: the built-in session/url families are unaffected.
  mentionHost?: PluginMentionHost,
  // Preset create-time composition. Both travel together: the resolver maps a
  // preset document to session fields, the store supplies the revision hash
  // persisted with the session. Absent on hosts/tests without presets — a
  // `preset` body field is then a 400 rather than a silent no-op.
  presetResolver?: PresetResolver,
  presetStore?: PresetStore,
): Hono {
  const app = new Hono()
  /** Shared outgoing-message preparation (phase 5.4). The scheduled-send
   *  delegate in routes/index.ts builds its own instance; both share the
   *  module-level skill catalog cache, so a send and a fire never pay two
   *  scans for the same workspace. */
  const outgoing = createOutgoingMentions({
    sm,
    agentDefinitionStore,
    // Structural fakes in tests may predate the accessor; the real manager
    // always has it.
    contributionRegistry: typeof sm.getContributionRegistry === 'function' ? sm.getContributionRegistry() : undefined,
    mentionHost,
  })

  const sessionSearch = createSessionSearchIndex({
    getWindow: (id, before, limit) => sm.getTranscriptWindow(id, before, limit),
    getAfter: (id, afterSeq, limit) => sm.getTranscriptWindowAfter(id, afterSeq, limit),
    isDegraded: (id) => sm.isTranscriptDegraded(id),
    getTombstoneEpoch: (id) => sm.transcriptTombstoneEpoch(id),
  })


  // List sessions (snapshot only — for push-based updates the frontend
  // subscribes to the WebSocket channel in ws.ts).
  app.get('/sessions', (c) => c.json({ sessions: sm.list() }))

  // Create session
  app.post('/sessions', async (c) => {
    const body = await safeJson<PresetCreateBody>(c.req)
    // Both preset fields are app-level snapshot metadata, never caller intent:
    // strip them up front so only a resolved preset can set them. This also
    // keeps a stray `presetRevision` from reaching the narrowed create body.
    const presetName = body.preset
    const bodyRecord = body as Record<string, unknown>
    delete bodyRecord.preset
    delete bodyRecord.presetRevision
    if (presetName !== undefined && presetName !== null) {
      if (typeof presetName !== 'string') {
        return c.json({ error: 'preset must be a string' }, 400)
      }
      if (!presetResolver || !presetStore) {
        return c.json({ error: `preset "${presetName}" not found`, diagnostics: [] }, 400)
      }
      const resolution = presetResolver.resolve(presetName)
      if (!resolution.ok) {
        return c.json({
          // Create is always a 400: the 404 semantics belong to the preview
          // route, where the client is asking about one named preset.
          error: resolution.reason === 'not-found'
            ? `preset "${presetName}" not found`
            : `preset "${presetName}" is invalid`,
          diagnostics: resolution.diagnostics,
        }, 400)
      }
      // Explicit body fields win; preset composition fills only what the
      // caller left undefined. `agent` is one of them: a matching name is the
      // common create-dialog case, while restart / new-like-this carry the
      // session's LIVE persona, which may differ after a mid-session switch.
      // The preset still stamps `preset`/`presetRevision` as provenance.
      if (body.agent === undefined || body.agent === null) body.agent = presetName
      bodyRecord.preset = presetName
      bodyRecord.presetRevision = presetStore.getPreset(presetName)?.hash
      const presetSession = resolution.preset.session
      if (body.enabledMcpServers === undefined && presetSession.enabledMcpServers !== undefined) {
        body.enabledMcpServers = presetSession.enabledMcpServers
      }
      if (body.thinking === undefined && presetSession.thinking !== undefined) {
        // The YAML shorthand `adaptive` is preset vocabulary, not an SDK
        // ThinkingConfig; normalize to the shape narrowCreateBody accepts.
        body.thinking = presetSession.thinking === 'adaptive'
          ? { type: 'adaptive' }
          : presetSession.thinking as Options['thinking']
      }
      if (presetSession.firstPartyTools !== undefined) {
        const bodyTools = body.firstPartyTools
        if (bodyTools === undefined || bodyTools === null) {
          body.firstPartyTools = { ...presetSession.firstPartyTools }
        } else if (typeof bodyTools === 'object' && !Array.isArray(bodyTools)) {
          body.firstPartyTools = { ...presetSession.firstPartyTools, ...bodyTools }
        }
        // A malformed body value is left alone: narrowCreateBody turns it into
        // the same 400 it produces for preset-less requests.
      }
    }
    const { enabledMcpServers, enabledPlugins, mcpServers, env: customEnv, joinGroupOf, evictingSource, ...rest } = body as Record<string, unknown> & {
      enabledMcpServers?: string[]
      enabledPlugins?: string[]
      mcpServers?: Record<string, unknown>
      env?: Record<string, string>
    }
    const enabledErr = validateEnabledMcpServers(enabledMcpServers)
    if (enabledErr) return c.json({ error: enabledErr }, 400)
    const pluginsErr = validateEnabledPlugins(enabledPlugins)
    if (pluginsErr) return c.json({ error: pluginsErr }, 400)
    const envErr = validateEnv(customEnv)
    if (envErr) return c.json({ error: envErr }, 400)
    // `joinGroupOf` is set by the restart flow (Y joins X's group). Validate
    // it's a string so it can't leak into spawn as an unexpected type; absent
    // for every ordinary create.
    if (joinGroupOf != null && typeof joinGroupOf !== 'string') {
      return c.json({ error: 'joinGroupOf must be a string' }, 400)
    }
    // `evictingSource` is set by the restart flow (X is being evicted, so the
    // client bypasses its maxGroupSize cap when appending Y). Validate it's a
    // boolean so it can't leak into spawn as an unexpected type; absent for
    // every ordinary create / fork.
    if (evictingSource != null && typeof evictingSource !== 'boolean') {
      return c.json({ error: 'evictingSource must be a boolean' }, 400)
    }
    const evicting = evictingSource === true
    if (rest.permissionMode != null && !isAcceptedPermissionMode(rest.permissionMode)) {
      return c.json({ error: `permissionMode must be one of ${permissionModeList()}` }, 400)
    }
    // Start-as custom agent (`agent` = an AgentDefinitionStore name). It must be
    // a string AND refer to an enabled definition — an unknown or disabled name
    // (or any non-null agent when no store is mounted) is a 400 here: we won't
    // spin the session up under a persona we can't honour. The reason string is
    // shared with the mid-session switch route so the two can't drift.
    const rawAgent = rest.agent
    if (rawAgent != null) {
      if (typeof rawAgent !== 'string') {
        return c.json({ error: 'agent must be a string' }, 400)
      }
      const reason = agentUnusableReason(agentDefinitionStore, rawAgent)
      if (reason) return c.json({ error: reason }, 400)
    }
    // The create body's own optional flags map also reaches the SDK, so its
    // `env` needs the same guard as the top-level one — otherwise the same
    // override walks in through a third door.
    const settingsEnvErr = validateEnv((rest.settings as { env?: unknown } | undefined)?.env)
    if (settingsEnvErr) return c.json({ error: settingsEnvErr }, 400)
    if (rest.settings && typeof rest.settings === 'object' && !Array.isArray(rest.settings) && 'hooks' in rest.settings) {
      const settings = rest.settings as Record<string, unknown>
      const parsedHooks = validateSessionHooksConfig(settings.hooks ?? {})
      if (!parsedHooks.ok) return c.json({ error: formatHooksValidationErrors(parsedHooks.errors), errors: parsedHooks.errors }, 400)
      rest.settings = { ...settings, hooks: toSdkHooksSettings(parsedHooks.value) }
    }
    const mergedMcp = await sm.mergeMcpServersAsync(enabledMcpServers, mcpServers)
    if (mergedMcp) rest.mcpServers = mergedMcp
    // Thread the RAW selection through (may be [] = deliberate none): spawn
    // snapshots it as mcpServerNames so re-spawn paths carry the user's own
    // list instead of re-widening to the current global set. Stripped from
    // the SDK options inside spawn() — the SDK only sees the resolved map.
    if (enabledMcpServers !== undefined) (rest as { enabledMcpServers?: string[] }).enabledMcpServers = enabledMcpServers
    if (enabledPlugins !== undefined) (rest as { enabledPlugins?: string[] }).enabledPlugins = enabledPlugins
    const narrowed = narrowCreateBody(rest)
    if (!narrowed.ok) return c.json({ error: narrowed.error }, 400)
    if (narrowed.dropped.length > 0) {
      // Names only — values may be paths or secrets.
      log.warn(`POST /sessions dropped unsupported fields: ${narrowed.dropped.join(', ')}`)
    }
    // The default workspace is advertised by GET /api/config; applying it here
    // is what makes "advertised" and "actual" the same thing. Without it a
    // create that omitted cwd reached the SDK with no cwd at all, leaving the
    // CLI to inherit whatever directory the host process happened to be in.
    const createBody = withDefaultCwd(narrowed.value, serverDefaultCwd())
    const info = await sm.create(createBody as Options & { provider?: string }, customEnv as Record<string, string> | undefined, joinGroupOf as string | undefined, evicting)
    return c.json({ session: info }, 201)
  })

  // List sessions resumable from disk (the /resume picker). Scans
  // ~/.claude/projects/ via the SDK, including CLI-created sessions this
  // app never tracked. Registered BEFORE /sessions/:id so "resumable" is
  // not captured as an :id param. Optional ?dir scopes to a project dir.
  app.get('/sessions/resumable', async (c) => {
    const dir = c.req.query('dir') || undefined
    const sessions = await sm.listResumable({ dir })
    return c.json({ sessions })
  })

  // External transcripts the active importers can see (T0: Claude CLI
  // directly on disk). Registered before /sessions/:id, like /resumable.
  app.get('/sessions/importable', async (c) => {
    const dir = c.req.query('dir') || undefined
    return c.json(await sm.listImportableTranscripts({ dir }))
  })

  // Publish one scanned external transcript as a native session. The body
  // carries only an importer id + opaque ref; no path crosses this boundary.
  app.post('/sessions/import', async (c) => {
    const body = await safeJson<{ importerId?: unknown; ref?: unknown }>(c.req)
    if (typeof body.importerId !== 'string' || !body.importerId || typeof body.ref !== 'string' || !body.ref) {
      return c.json({ error: 'importerId and ref are required' }, 400)
    }
    const result = await sm.importTranscript({ importerId: body.importerId, ref: body.ref })
    return c.json(result, result.ok ? 200 : 409)
  })

  // Get session info
  app.get('/sessions/:id', (c) => {
    const id = c.req.param('id')
    return c.json({ session: sm.get(id) })
  })

  // Candidate catalog for the composer's action mentions (`@agent:` / `$skill`
  // / `@plugin:`). The client filters and inserts the token; the server still
  // validates at send time, so this list is an affordance, not a contract.
  // Shares `outgoing.catalogsFor`, so the skills FS scan and its 15 s cache are
  // the same ones the send path uses. Off under the mention kill switch: the
  // picker must not offer something the pipeline would leave literal.
  app.get('/sessions/:id/mention-catalog', async (c) => {
    const id = c.req.param('id')
    if (!config.mentionsPayloadEnabled) return c.json({ agents: [], skills: [], plugins: [] })
    const catalogs = await outgoing.catalogsFor(id, true, { descriptions: true })
    // A name that starts with `"` collides with the quoted form (the scanner
    // would read the rest as the name), and CR/LF break any token; both are
    // omitted rather than offered as a mention the send path cannot resolve.
    const capped = (names: readonly string[]): string[] =>
      names
        .filter((name) => !name.startsWith('"') && !/[\r\n]/u.test(name))
        .sort()
        .slice(0, 200)
    const plugins = capped(catalogs.plugins ?? [])
    const skills = capped(catalogs.skills ?? [])
    // Descriptions and MCP names ride the SAME lists the picker may insert from
    // (phase 7.8/7.9): a filtered-out name must not keep a row the menu never
    // shows, and a filtered-out skill must not keep its description.
    const descriptions = catalogs.pluginDescriptions ?? {}
    const pluginDescriptions: Record<string, string> = {}
    const mcpServers = catalogs.pluginMcpServers ?? {}
    const pluginMcpServers: Record<string, readonly string[]> = {}
    for (const name of plugins) {
      const text = descriptions[name]
      if (text !== undefined) pluginDescriptions[name] = text
      const servers = mcpServers[name]
      if (servers !== undefined && servers.length > 0) pluginMcpServers[name] = servers
    }
    const allSkillDescriptions = catalogs.skillDescriptions ?? {}
    const skillDescriptions: Record<string, string> = {}
    for (const name of skills) {
      const text = allSkillDescriptions[name]
      if (text !== undefined) skillDescriptions[name] = text
    }
    return c.json({
      agents: capped(catalogs.agents ?? []),
      skills,
      plugins,
      // Omitted when empty: an older client and every session without plugins
      // or descriptions keep the exact response shape they had before 7.8.
      ...(Object.keys(pluginDescriptions).length === 0 ? {} : { pluginDescriptions }),
      ...(Object.keys(pluginMcpServers).length === 0 ? {} : { pluginMcpServers }),
      ...(Object.keys(skillDescriptions).length === 0 ? {} : { skillDescriptions }),
    })
  })

  // Declared plugin mention sources and their candidate lists (phase 5.3).
  // Both are affordances, not contracts: the send path re-resolves from the
  // text, so a stale or missing candidate can only leave a token literal.
  app.get('/sessions/:id/mention-sources', (c) => {
    if (!config.mentionsPayloadEnabled || mentionHost === undefined) return c.json({ sources: [] })
    const sources = mentionHost.sources().map((s) => ({
      id: s.id,
      prefix: s.prefix,
      title: s.title,
      ...(s.icon === undefined ? {} : { icon: s.icon }),
    }))
    return c.json({ sources })
  })

  app.get('/sessions/:id/mention-sources/:sourceId', async (c) => {
    if (!config.mentionsPayloadEnabled || mentionHost === undefined) return c.json({ items: [] })
    const source = mentionHost.sources().find((s) => s.id === c.req.param('sourceId'))
    if (source === undefined) return c.json({ error: 'unknown mention source' }, 404)
    const q = c.req.query('q') ?? ''
    const limitRaw = Number(c.req.query('limit') ?? '')
    try {
      const items = await fetchMentionCandidates(mentionHost, source, q, {
        signal: c.req.raw.signal,
        sessionId: c.req.param('id'),
        ...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
      })
      return c.json({ items })
    } catch (err) {
      // A broken source is an empty menu, not an error the composer must show.
      log.warn(`mention source "${source.id}" candidates failed: ${String(err)}`)
      return c.json({ items: [] })
    }
  })

  // Delete session. Opt-in transcript deletion keeps the ordinary route's
  // recoverable-CLI-log behavior for existing callers.
  app.delete('/sessions/:id', async (c) => {
    await sm.delete(c.req.param('id'), { deleteTranscript: c.req.query('deleteTranscript') === 'true' })
    return c.json({ ok: true })
  })

  // Dirty-check for the delete confirmation: does this session run in an
  // isolated worktree, and does that worktree hold uncommitted changes?
  // Unavailable when there is no worktree meta or the worktree dir is gone.
  app.get('/sessions/:id/worktree-status', async (c) => {
    const id = c.req.param('id')
    const info = sm.get(id)
    const wt = info.worktree
    if (!wt || !stateDir) return c.json({ available: false })
    // info.cwd covers legacy /clear inheritance (pre-`path` metas): the
    // successor's cwd IS the inherited, predecessor-named worktree dir.
    const worktreePath = worktreePathOf(stateDir, id, wt, info.cwd)
    if (!existsSync(worktreePath)) return c.json({ available: false })
    // A broken worktree dir (deleted .git file, corrupt registration) makes
    // the dirty probe throw — that must not 500 the delete confirmation. The
    // client already tolerates an unavailable status (plain confirm dialog).
    try {
      const dirty = await worktreeIsDirty(worktreePath)
      return c.json({ available: true, dirty, branch: wt.branch, mainRepoPath: wt.mainRepoPath })
    } catch {
      return c.json({ available: false })
    }
  })

  // Patch session metadata (title, cwd and/or pinned). `cwd` is how a user
  // recovers a session whose project directory was moved — without it the only
  // fix is hand-editing sessions.json (which a live server overwrites).
  app.patch('/sessions/:id', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ title?: string; cwd?: string; additionalDirectories?: unknown; pinned?: boolean }>(c.req)
    const hasTitle = typeof body.title === 'string'
    const hasCwd = typeof body.cwd === 'string'
    const hasAddDirs = body.additionalDirectories !== undefined
    const hasPinned = body.pinned !== undefined
    if (hasPinned && typeof body.pinned !== 'boolean') {
      return c.json({ error: 'pinned must be a boolean' }, 400)
    }
    if (!hasTitle && !hasCwd && !hasAddDirs && !hasPinned) {
      return c.json({ error: 'title, cwd, additionalDirectories or pinned is required' }, 400)
    }
    if (hasAddDirs) {
      const err = validateStringArray('additionalDirectories', body.additionalDirectories)
      if (err) return c.json({ error: err }, 400)
    }
    if (hasCwd && cwdMissing(body.cwd)) {
      return c.json({ error: workingDirMissingMsg(body.cwd!) }, 400)
    }
    // Cwd first: it can 400/409 after the existsSync pre-check (TOCTOU, live
    // session). Applying rename first would persist a title the caller
    // treats as part of a failed patch.
    // Both wait on the session's op lock (e.g. behind an in-flight resume).
    let info = hasCwd ? await sm.setCwd(id, body.cwd as string) : undefined
    // After cwd: relative entries resolve against the (possibly new) cwd.
    if (hasAddDirs) info = await sm.setAdditionalDirectories(id, body.additionalDirectories)
    if (hasTitle) info = await sm.rename(id, body.title as string)
    if (hasPinned) info = await sm.setPinned(id, body.pinned as boolean)
    return c.json({ session: info })
  })

  // Auto-generate a session title (first user message as description, plus
  // its image refs so the naming model sees what the user attached). The
  // manager no-ops when the session already has a title unless `force` is set
  // (the header's explicit regenerate). `description` is optional and truncated;
  // malformed image refs are dropped — a bad attachment must not block the
  // title call.
  app.post('/sessions/:id/title', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ description?: string; images?: unknown; force?: boolean }>(c.req)
    // §7.1: the description is user text. If a caller ever forwards the
    // raw sent body (which carries the `[mention-context …]` prefix), the
    // snapshot must not become the title's subject.
    const raw = typeof body?.description === 'string' ? body.description : ''
    const description = splitMentionContext(raw).body.trim().slice(0, 600)
    const images = Array.isArray(body?.images)
      ? body.images.filter(isImageRefBlock).map((block) => block.attachment).slice(0, AUTO_TITLE_MAX_IMAGES)
      : []
    const force = body?.force === true
    const info = await sm.autoGenerateTitle(id, description, images, { force })
    return c.json({ session: info })
  })

  // Resume a dormant session. The optional `permissionMode` is used when the
  // session has no persisted mode (CLI sessions adopted from disk) — it lets
  // the caller pass "the mode I'm currently in" so resume doesn't drop the
  // user back to default.
  app.post('/sessions/:id/resume', async (c) => {
    const body = await safeJsonOptional<{ permissionMode?: string; allowAdopt?: boolean }>(c.req, { permissionMode: undefined })
    const mode = typeof body.permissionMode === 'string' && isAcceptedPermissionMode(body.permissionMode)
      ? body.permissionMode as PermissionMode
      : undefined
    // allowAdopt is opt-in per call: only explicit user actions (the resume
    // picker's choices) may adopt a disk-only session. Client-initiated
    // background resumes (group activation, reconnects) send no flag, so a
    // just-deleted session 404s instead of being adopted back to life.
    const info = await sm.resume(c.req.param('id'), { permissionMode: mode as SdkAgentPermissionMode, allowAdopt: body.allowAdopt === true })
    return c.json({ session: info })
  })

  // Sleep a live, idle session: release the SDK subprocess + subscribers
  // (dormant), keeping on-disk metadata + transcript for later resume.
  // Reversible counterpart to DELETE. 409 if the session is working; a
  // not-live / already-dormant id 404s. The client only renders the button
  // for idle sessions, so both are guarded client-side too.
  app.post('/sessions/:id/sleep', async (c) => {
    const session = await sm.sleep(c.req.param('id'))
    return c.json({ session })
  })

  // Fork a session. Optional body:
  //   - resumeSessionAt?: branch from a specific assistant uuid
  //   - forkFromLastSafe?: resolve the newest completed turn as the branch
  //     point (the crash-recovery "Fork from last completed turn" button)
  //   - replacesSource?: broadcast the created frame with replacesSource so
  //     the client REPLACES the dead source's sidebar slot instead of appending
  app.post('/sessions/:id/fork', async (c) => {
    const body = await safeJsonOptional<{ resumeSessionAt?: unknown; forkFromLastSafe?: unknown; replacesSource?: unknown }>(c.req,
      { resumeSessionAt: undefined, forkFromLastSafe: undefined, replacesSource: undefined })
    const info = await sm.fork(c.req.param('id'), {
      ...(typeof body.resumeSessionAt === 'string' && body.resumeSessionAt ? { resumeSessionAt: body.resumeSessionAt } : {}),
      ...(body.forkFromLastSafe === true ? { forkFromLastSafe: true } : {}),
      ...(body.replacesSource === true ? { replacesSource: true } : {}),
    })
    return c.json({ session: info }, 201)
  })

  // List the legal "discard from here" cut points — each
  // successfully-completed turn's last assistant message with a preview.
  // Drives the client's right-click menu legality check (prefetched when a
  // panel opens a session that has completed turns).
  app.get('/sessions/:id/discard-anchors', async (c) => {
    const result = await sm.listDiscardAnchors(c.req.param('id'))
    return c.json(result)
  })

  // Discard every message AFTER a given assistant message. Forks from the
  // anchor (inclusive — the anchor's turn is kept), then swaps the source X
  // out of the sidebar (clear-style X→Y). `deleteOriginal` also unlinks X's
  // on-disk transcript (irreversible). The anchor must be a turn anchor
  // (see GET /discard-anchors); any other uuid → 400.
  app.post('/sessions/:id/discard', async (c) => {
    const body = await safeJson<{ fromAssistantUuid?: string; deleteOriginal?: boolean }>(c.req)
    if (typeof body.fromAssistantUuid !== 'string' || !body.fromAssistantUuid) {
      return c.json({ error: 'fromAssistantUuid is required' }, 400)
    }
    const info = await sm.discard(c.req.param('id'), body.fromAssistantUuid, {
      deleteOriginal: body.deleteOriginal === true,
    })
    return c.json({ session: info }, 201)
  })

  // Send user message — text or content array (multimodal).
  //
  // Cross-session references (`@[Label](claude-session:…)`) are resolved HERE,
  // outside the session's opLock: the snapshot read must not hold the target's
  // lock while it pages another session's transcript. The composed context is
  // prepended to the FIRST text block and sent as one message — two user messages
  // would be two SDK turns (spec §1.1).
  app.post('/sessions/:id/messages', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson<{ text?: unknown; content?: unknown; clientOperationId?: unknown }>(c.req)
    const v = validateSendBody(body)
    if (!v.ok) return c.json({ error: v.error }, v.status)
    // The mention pipeline (action rewrite + envelope) lives in
    // outgoing-message.ts, shared with the scheduled-send delegate. A no-op
    // when the kill switch is off, byte-identical to the raw body.
    const prepared = await outgoing.prepare(id, v.body, c.req.raw.signal)
    // The provider hint rides only when there IS one (§7.4/7.6), so an ordinary
    // send reaches the manager exactly as it always has.
    const skills = prepared.skillMentions
    if ('content' in prepared) {
      log.info(`POST /sessions/${id}/messages — content array with ${prepared.content.length} blocks`)
      const accepted = skills === undefined
        ? await sm.sendContent(id, prepared.content, v.clientOperationId)
        : await sm.sendContent(id, prepared.content, v.clientOperationId, skills)
      return c.json({ ok: true, message: { uuid: accepted.uuid, receivedAt: accepted.receivedAt, clientOperationId: v.clientOperationId } })
    }
    log.info(`POST /sessions/${id}/messages — ${prepared.text.length} chars`)
    const accepted = skills === undefined
      ? await sm.send(id, prepared.text, v.clientOperationId)
      : await sm.send(id, prepared.text, v.clientOperationId, skills)
    return c.json({ ok: true, message: { uuid: accepted.uuid, receivedAt: accepted.receivedAt, clientOperationId: v.clientOperationId } })
  })

  // Withdraw ONE queued user message by uuid ("cancel this queued message")
  // without interrupting the running turn. Idempotent by design: a retry or a
  // double-click returns { withdrawn: 0 } once the uuid is in the server's
  // withdrawal window; 409 means the prompt was already consumed or started.
  app.post('/sessions/:id/messages/:messageUuid/withdraw', async (c) => {
    const withdrawn = await sm.withdrawQueuedMessage(c.req.param('id'), c.req.param('messageUuid'))
    return c.json({ withdrawn })
  })

  // Promote ONE queued user message into the running turn (the queued card's
  // steer action). `{ steered: false }` is NOT an error: the prompt stays on
  // its normal queue path (the turn terminal already materialized it, the
  // content cannot ride a supplement, or steering admission just closed).
  app.post('/sessions/:id/messages/:messageUuid/steer', async (c) => {
    const steered = await sm.steerQueuedMessage(c.req.param('id'), c.req.param('messageUuid'))
    return c.json({ steered })
  })

  // Legacy history shim — kept one version period for old clients (spec §3:
  // "现有 /history 保留一个版本期，内部转发新端点，随后删除"). The response
  // shape { messages, totalCount, startIndex, hasMore } is unchanged, but the
  // paging space is now the seq store (append-stable seqs, tombstones
  // filtered out) via sm.getTranscriptWindow — the same read path
  // GET /sessions/:id/messages serves. Legacy params translate as follows:
  //   before     — was a disk renderable index, now passed through as a seq
  //                bound (exclusive). Both spaces chain identically for the
  //                only legal old-client pattern: the previous response's
  //                `startIndex` becomes the next request's `before`.
  //   beforeUuid — translated to its seq via the store's uuid index
  //                (sm.transcriptSeqOfUuid); an unknown uuid can only mean a
  //                stale client, so it 400s (the legacy disk reader silently
  //                served the newest page for an unmatched uuid — the plan
  //                rules that the shim rejects instead).
  // A `before` beyond headSeq is NOT an error here (unlike /messages): it is
  // clamped to headSeq and serves the newest page — exactly the legacy
  // reader's clamp (`end = min(before, total)`).
  // `messages` entries are TOP-LEVEL flattened `{ ...msg, seq }`: old clients
  // read m.uuid / m.type / m.message directly, and the store's msg is the
  // same normalize() output the legacy reader produced (Task 6 dual-read
  // parity gate proved the two paths emit identical messages).
  app.get('/sessions/:id/history', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    const beforeRaw = c.req.query('before')
    const beforeUuid = c.req.query('beforeUuid') || undefined
    const limitRaw = c.req.query('limit')
    const before = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined
    if (beforeRaw != null && before === undefined) {
      throw new HttpError(400, 'before must be a non-negative integer')
    }
    const limitNum = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
    const limit = Math.min(1000, Math.max(1, limitNum ?? 200))
    let beforeSeq: number | undefined
    if (beforeUuid !== undefined) {
      const seq = await sm.transcriptSeqOfUuid(id, beforeUuid)
      if (seq === undefined) {
        throw new HttpError(400, `beforeUuid ${beforeUuid} is not a known message uuid`)
      }
      beforeSeq = seq
    } else if (before !== undefined) {
      // Legacy clamp: sliceWindow computed end = min(before, total), so a
      // stale or oversized `before` served the newest page. The seq window
      // would land on the same page too, but only after scanning every
      // missing seq down from the bound — clamp to headSeq first (the cheap
      // probe read also forces the cold-session reconcile).
      const head = await sm.getTranscriptWindow(id, undefined, 1)
      beforeSeq = Math.min(before, head.headSeq)
    }
    const page = await sm.getTranscriptWindow(id, beforeSeq, limit)
    const messages = page.messages.map((m) => ({ ...(m.msg as object), seq: m.seq }))
    recordHistoryPageImages(messages)
    return c.json({
      messages,
      totalCount: page.totalCount,
      startIndex: page.startIndex,
      hasMore: page.hasMore,
    })
  })

  // Seq-paginated transcript read — the single transcript read entry of the
  // seq-window protocol. Unlike /history (disk-paged, uuid-anchored), this
  // pages the SessionManager's seq store: append-stable seqs, tombstones
  // filtered out, exclusive `before` bound, cold sessions reconciled on
  // first read. Query params:
  //   before — exclusive upper seq bound; omit for the newest page. Pass the
  //            previous response's `startIndex` to walk further back.
  //   limit  — page size (default 200, clamped to [1, 1000] like /history).
  // Errors: unknown session 404 (sm.get); structurally invalid `before`
  // (non-numeric / negative) 400 — `limit` is clamped, not rejected;
  // `before > headSeq` 400, because a cursor past the head can only mean a
  // stale client (e.g. across a generation reset) that must re-attach, not
  // page an empty tail forever.
  app.get('/sessions/:id/messages', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    const beforeRaw = c.req.query('before')
    const aroundRaw = c.req.query('around')
    const aroundUuid = c.req.query('aroundUuid')
    const limitRaw = c.req.query('limit')
    if (aroundRaw != null && aroundUuid != null) {
      throw new HttpError(400, 'around and aroundUuid are mutually exclusive')
    }
    if (beforeRaw != null && (aroundRaw != null || aroundUuid != null)) {
      throw new HttpError(400, 'before cannot be combined with around/aroundUuid')
    }
    const before = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined
    if (beforeRaw != null && before === undefined) {
      throw new HttpError(400, 'before must be a non-negative integer')
    }
    const around = aroundRaw != null && /^\d+$/.test(aroundRaw) ? Number(aroundRaw) : undefined
    if (aroundRaw != null && around === undefined) {
      throw new HttpError(400, 'around must be a non-negative integer')
    }
    const limitNum = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
    const limit = Math.min(1000, Math.max(1, limitNum ?? 200))

    if (aroundRaw != null || aroundUuid != null) {
      // Stale-generation guard (spec §11): a search hit pinned to an old
      // generation must not resolve into a rebuilt seq space.
      const genRaw = c.req.query('generation')
      if (genRaw != null && /^\d+$/.test(genRaw)) {
        const head = sm.transcriptHead(id)
        if (head && Number(genRaw) !== head.generation) {
          throw new HttpError(409, 'stale-generation')
        }
      }
      let seq: number
      if (aroundUuid != null) {
        const resolved = await sm.transcriptSeqOfUuid(id, aroundUuid)
        if (resolved === undefined) throw new HttpError(404, `unknown message uuid: ${aroundUuid}`)
        seq = resolved
      } else {
        if (around === undefined) throw new HttpError(400, 'around must be a non-negative integer')
        seq = around
      }
      const beforeCount = Math.floor((limit - 1) / 2)
      const afterCount = limit - 1 - beforeCount
      const page = await sm.getTranscriptWindowAround(id, seq, beforeCount, afterCount)
      if (!page) throw new HttpError(404, `message at seq ${seq} not found`)
      // Authoritative post-reconcile check: the page's generation is final even
      // when a cold session reconciled mid-request or a concurrent rebuild moved
      // the generation after the pre-check above (spec §11).
      if (genRaw != null && /^\d+$/.test(genRaw) && page.generation !== Number(genRaw)) {
        throw new HttpError(409, 'stale-generation')
      }
      recordHistoryPageImages(page.messages.map((m) => m.msg))
      return c.json({ ...page, aroundSeq: seq })
    }

    const page: TranscriptPageResponse = await sm.getTranscriptWindow(id, before, limit)
    if (before !== undefined && before > page.headSeq) {
      throw new HttpError(400, `before (${before}) is beyond headSeq (${page.headSeq})`)
    }
    recordHistoryPageImages(page.messages.map((m) => m.msg))
    return c.json(page)
  })

  // Whole-session prompt/answer index — the pinned question dropdown's data
  // source. No parameters and no pagination: the server folds the entire seq
  // store and returns one whole-value snapshot (bounded entries + previews),
  // with `asOfSeq` for the client's live-row tail fold. 404 for an unknown
  // session (sm.get); degraded transcripts answer with the empty shape.
  app.get('/sessions/:id/outline', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    return c.json(await sm.getSessionOutline(id))
  })

  // Session-scoped full-history search (the search dialog). Hits are grouped
  // by turn and carry seq jump targets; the index is incremental per session.
  app.get('/sessions/:id/search', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → HttpError 404
    const q = c.req.query('q') ?? ''
    const limitRaw = c.req.query('limit')
    const limitNum = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
    const limit = Math.min(100, Math.max(1, limitNum ?? 100))
    return c.json(await sessionSearch.search(id, q, limit))
  })

  // Interrupt. Optional body { cancelQueued: true } — "stop means stop
  // everything": abort the in-flight turn AND withdraw every queued user
  // message (host input queue drain + SDK interrupt_cancel_queued_v1),
  // removing them from the transcript. Absent body = plain interrupt;
  // queued messages survive and start the next turn. The body is parsed
  // tolerantly (any parse failure → absent) because a BODYLESS POST is a
  // first-class wire shape here: App's Esc fallback, curl one-liners, and
  // stale client bundles all post without a body and must keep interrupting.
  app.post('/sessions/:id/interrupt', async (c) => {
    const body = await c.req.json<{ cancelQueued?: unknown }>().catch(() => ({} as { cancelQueued?: unknown }))
    const cancelQueued = body?.cancelQueued === true
    const cancelled = await sm.interrupt(c.req.param('id'), { cancelQueued })
    return c.json({ ok: true, cancelled })
  })

  // Background in-flight foreground tasks (the CLI's Ctrl+B semantics).
  // Optional `toolUseId` restricts the call to that single task; without it
  // every foreground task (Bash commands and subagents) is backgrounded.
  //
  // A per-task call can report `backgrounded: false` for two very different
  // reasons, and the fallback below must only cover one of them. Proxy
  // backends hand the CLI `call_...` tool_use ids it can't match against its
  // own task registry, so per-task returns false even while the task is
  // genuinely running — the per-card "background" button would otherwise be a
  // no-op on those sessions. We fall back to the whole-turn (Ctrl+B) form,
  // which detaches whatever is foreground: equivalent in the common
  // single-task case, and backgrounds all foreground tasks on a multi-task
  // turn. But a native `toolu_...` id that returns false means the targeted
  // task genuinely isn't running (a stale or just-completed card) — falling
  // back there would detach *unrelated* foreground work the user never asked
  // to background, so only proxy-shaped ids escalate. An error from the
  // per-task call still propagates (never swallowed by the fallback).
  app.post('/sessions/:id/tasks/background', async (c) => {
    const body = await safeJson<{ toolUseId?: string }>(c.req)
    const toolUseId = typeof body.toolUseId === 'string' && body.toolUseId ? body.toolUseId : undefined
    let backgrounded = await sm.backgroundTasks(c.req.param('id'), toolUseId)
    if (toolUseId && !toolUseId.startsWith('toolu_') && !backgrounded) {
      backgrounded = await sm.backgroundTasks(c.req.param('id'))
    }
    return c.json({ ok: true, backgrounded })
  })

  // Stop a running task by id. The SDK emits a task_notification with status
  // 'stopped' afterwards, which folds the task to its terminal state.
  // Bounded task-result pages. The live task map is authoritative;
  // dormant reads use the task-result sidecar without resuming the provider.
  app.get('/sessions/:id/tasks/:taskId/result', async (c) => {
    const offset = Number(c.req.query('offset') ?? '0')
    const limit = Number(c.req.query('limit') ?? String(TASK_RESULT_PAGE_MAX_CHARS))
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return c.json({ error: 'offset must be a non-negative safe integer' }, 400)
    }
    if (!Number.isSafeInteger(limit) || limit < 2) {
      return c.json({ error: 'limit must be a safe integer of at least 2' }, 400)
    }
    const resultVersion = c.req.query('resultVersion')
    if (resultVersion !== undefined && (!Number.isSafeInteger(Number(resultVersion)) || Number(resultVersion) < 0)) {
      return c.json({ error: 'resultVersion must be a non-negative safe integer' }, 400)
    }
    return c.json(await sm.readTaskResult(c.req.param('id'), c.req.param('taskId'), {
      runId: c.req.query('runId'),
      ...(resultVersion !== undefined ? { resultVersion: Number(resultVersion) } : {}),
      offset, limit,
    }))
  })

  // Durable output spool of one background shell/monitor run (Phase 2).
  // Backwards-only paging from the newest retained byte: `before` is an
  // exclusive absolute byte offset on the run's single axis, `bytes` the page
  // budget. A run that never spooled anything answers `available: false`
  // (a foreground command, or an evicted run), never an error.
  app.get('/sessions/:id/tasks/:taskId/output', async (c) => {
    const before = c.req.query('before')
    const bytes = c.req.query('bytes')
    if (before !== undefined && (!Number.isSafeInteger(Number(before)) || Number(before) < 0)) {
      return c.json({ error: 'before must be a non-negative safe integer' }, 400)
    }
    if (bytes !== undefined && (!Number.isSafeInteger(Number(bytes)) || Number(bytes) < 1)) {
      return c.json({ error: 'bytes must be a positive safe integer' }, 400)
    }
    return c.json(await sm.readTaskOutput(c.req.param('id'), c.req.param('taskId'), {
      runId: c.req.query('runId'),
      ...(before !== undefined ? { before: Number(before) } : {}),
      ...(bytes !== undefined ? { bytes: Number(bytes) } : {}),
    }))
  })

  app.post('/sessions/:id/tasks/:taskId/stop', async (c) => {
    await sm.stopTask(c.req.param('id'), c.req.param('taskId'))
    return c.json({ ok: true })
  })

  // Clear conversation context without rendering `/clear` as a user bubble.
  // The opt-in permanent variant also removes the old provider transcript.
  app.post('/sessions/:id/clear', async (c) => {
    const body: { deleteTranscript?: unknown } = await safeJsonOptional<{ deleteTranscript?: unknown }>(c.req, {}).catch((err: unknown) => {
      // This route ignored bodies before the permanent option existed; keep
      // legacy non-JSON callers on the ordinary-clear path.
      if (err instanceof HttpError && err.status === 415) return {}
      throw err
    })
    const session = body.deleteTranscript === true
      ? await sm.clear(c.req.param('id'), { deleteTranscript: true })
      : await sm.clear(c.req.param('id'))
    return c.json({ ok: true, session })
  })

  // Explicit transcript reconcile retry (spec §10): recovers a degraded /
  // rebuild-failed session from the sidecar's committed prefix without a server
  // restart. 503 when the retry still fails (retryable).
  app.post('/sessions/:id/transcript/reconcile', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → 404 (don't create an empty holder)
    const result = await sm.retryTranscriptReconcile(id)
    if (result.degraded) return c.json({ error: 'transcript reconcile failed', ...result }, 503)
    return c.json({ ok: true, ...result })
  })

  // Defer a pending transcript rebuild (spec §8.1, Task 6): the user chooses to
  // keep working on the old projection instead of waiting for a long-term
  // blocker (background task / plugin invocation) to clear. Restores admission,
  // pauses auto-scheduling, and retains the durable pending payload + a warning.
  // A new anomaly or an explicit Retry (POST /transcript/reconcile) resumes it.
  app.post('/sessions/:id/transcript/defer-rebuild', async (c) => {
    const result = await sm.deferRebuild(c.req.param('id'))
    return c.json({ ok: true, ...result })
  })

  // Handoff `/handoff` — the app-side summarize + clear-with-seed flow: the
  // session's history is summarized by the aux LLM and a FRESH continuation
  // session Y is seeded with the hand-off summary (the client swaps the panel
  // X → Y exactly like /clear). Distinct from `/compact`, which passes
  // through as a plain user message and runs the CLI's native in-place
  // compact (see src/local-commands.ts). Both entry points share the same
  // SessionManager.compact() implementation (this route and the idle-compact
  // plugin's host API). Phase guards (working→409 / unknown→404 /
  // terminated→410 / dormant→412) are thrown by sm.compact and translated by
  // the app's onError handler.
  app.post('/sessions/:id/handoff', async (c) => {
    const session = await sm.compact(c.req.param('id'), { handoff: true })
    return c.json({ ok: true, session })
  })

  // Cancel an in-flight /handoff summarisation. `cancelled: false` is the
  // idempotent no-op once the summarize window has closed (nothing in flight,
  // or already in the non-cancellable clear/spawn tail) — the client keeps
  // waiting for the handoff POST's own outcome in that case.
  app.post('/sessions/:id/handoff/cancel', async (c) => {
    const id = c.req.param('id')
    sm.get(id) // live-or-persisted existence check; unknown → 404
    return c.json({ ok: true, cancelled: sm.cancelHandoff(id) })
  })

  // `!` bash mode — run a shell command directly in the session's cwd.
  // Requires confirm:true (destructive-verb convention from git write
  // routes). The command runs unsandboxed in the user's shell; the confirm
  // gate is the guardrail. `share:true` (`!!cmd`) injects the result into
  // the SDK transcript so the model sees it (triggers a model turn); the
  // default `share:false` (`!cmd`) is local-only — zero model round-trips.
  app.post('/sessions/:id/exec', async (c) => {
    const body = await safeJson<{ command: string; confirm?: boolean; share?: boolean }>(c.req)
    if (typeof body.command !== 'string' || !body.command.trim()) {
      return c.json({ error: 'command is required' }, 400)
    }
    if (!body.confirm) return c.json({ error: 'confirm:true is required to run a shell command' }, 400)
    // Coerce share to a strict boolean — a truthy non-boolean (e.g. the
    // string "false") must not silently flip to share:true.
    const share = body.share === true
    const result = await sm.execInSession(c.req.param('id'), body.command, { share })
    return c.json(result)
  })

  // Force-stop the current in-flight `!`/`!!` command (SIGKILL the child), like
  // Ctrl+C in a terminal. No `confirm` gate — stopping is a safe operation, not
  // a destructive command execution. No-op when nothing is running.
  app.post('/sessions/:id/exec/abort', (c) => {
    sm.abortExec(c.req.param('id'))
    return c.json({ ok: true })
  })

  // Change model. Optional `effort` lands WITH the switch (opaque level id, or
  // null to clear the explicit level): the model seat commits model+effort in
  // one request so the pair never lands half-applied.
  app.post('/sessions/:id/model', async (c) => {
    const body = await safeJson<{ model?: string; effort?: unknown }>(c.req)
    const effort = body.effort
    if (effort !== undefined && effort !== null && (typeof effort !== 'string' || !isValidEffortId(effort))) {
      return c.json({ error: 'effort must be a valid reasoning level id or null' }, 400)
    }
    const info = await sm.setModel(c.req.param('id'), body.model, effort as string | null | undefined)
    return c.json({ session: info })
  })

  // Pin a session to a provider profile. `apply: 'now'` restarts the Query so
  // new credentials apply immediately; `deferred` applies on the next respawn.
  app.post('/sessions/:id/profile', async (c) => {
    const body = await safeJson<{ profileId?: unknown; apply?: unknown }>(c.req)
    if (typeof body.profileId !== 'string' || !body.profileId) {
      return c.json({ error: 'profileId is required' }, 400)
    }
    if (body.apply !== undefined && body.apply !== 'now' && body.apply !== 'deferred') {
      return c.json({ error: "apply must be 'now' or 'deferred'" }, 400)
    }
    const info = await sm.setProfile(c.req.param('id'), body.profileId, body.apply ?? 'now')
    return c.json({ session: info })
  })

  // Change permission mode
  app.post('/sessions/:id/permission-mode', async (c) => {
    const body = await safeJson<{ mode?: PermissionMode }>(c.req)
    if (!body.mode) return c.json({ error: 'mode is required' }, 400)
    if (!isAcceptedPermissionMode(body.mode)) {
      return c.json({ error: `mode must be one of ${permissionModeList()}` }, 400)
    }
    const info = await sm.setPermissionMode(c.req.param('id'), body.mode)
    return c.json({ session: info })
  })

  // Read the session's RAM tool-surface profile (tools / allowedTools /
  // disallowedTools / toolAliases / toolConfig). Undefined = inherit defaults.
  app.get('/sessions/:id/tool-profile', async (c) => {
    const toolProfile = sm.getToolProfile(c.req.param('id'))
    return c.json({ toolProfile })
  })

  // Set (or clear, with an empty body) the session's tool-surface profile.
  // Tool surface is spawn-time-only, so it takes effect on the next /clear or
  // fork respawn (both carry the profile) — NOT mid-turn.
  app.put('/sessions/:id/tool-profile', async (c) => {
    const body = await safeJson<{ toolProfile?: unknown }>(c.req)
    const profile = coerceToolProfile(body.toolProfile)
    // Only a malformed known field is a 400. An empty/absent payload (coerce
    // returns undefined) CLEARS the profile back to defaults — distinct from
    // null, which means an invalid value was supplied, not "nothing".
    if (profile === null) {
      return c.json(
        { error: 'toolProfile must be a subset of { tools, allowedTools, disallowedTools, toolAliases, toolConfig } with well-formed values' },
        400,
      )
    }
    if (profile === undefined) {
      const cleared = await sm.setToolProfile(c.req.param('id'), undefined)
      return c.json({ session: cleared, toolProfile: undefined })
    }
    const info = await sm.setToolProfile(c.req.param('id'), profile)
    return c.json({ session: info, toolProfile: profile })
  })

  // Toggle fast mode (research-preview Opus speedup). Forwards the intent to
  // the SDK via applyFlagSettings; the SDK reports the real runtime state back
  // through messages (parsed by the pump into session.fastModeState).
  app.post('/sessions/:id/fast-mode', async (c) => {
    const body = await safeJson<{ enabled?: boolean }>(c.req)
    const info = await sm.setFastMode(c.req.param('id'), body.enabled === true)
    return c.json({ session: info })
  })

  // Switch the MAIN-THREAD agent (persona) mid-session. Body
  // `{ agent?: string | null }`: a name pins that persona, `null` clears it
  // back to a plain session. Forwarded to the SDK via
  // applyFlagSettings({ agent }) and persisted so re-spawns keep it.
  //
  // Only the SHAPE is normalized here; existence / enabled-ness is validated in
  // SessionManager.setAgent, so a persona the store doesn't back is refused.
  //
  // Scope: names must be AgentDefinitionStore entries. SDK built-ins and
  // filesystem agents (which GET /sessions/:id/agents also lists) are NOT
  // accepted as personas — same restriction as create.
  app.post('/sessions/:id/agent', async (c) => {
    const body = await safeJson<{ agent?: unknown }>(c.req)
    const parsed = normalizeAgentName(body.agent)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    const info = await sm.setAgent(c.req.param('id'), parsed.name)
    return c.json({ session: info })
  })

  // Set reasoning effort level (an opaque model-declared id) or null to clear
  // the explicit choice. The manager validates the id against the model.
  app.post('/sessions/:id/effort-level', async (c) => {
    const body = await safeJson<{ level?: unknown }>(c.req)
    const level = body.level
    if (level !== null && (typeof level !== 'string' || !isValidEffortId(level))) {
      return c.json({ error: 'level must be a valid reasoning level id or null' }, 400)
    }
    const info = await sm.setEffortLevel(c.req.param('id'), level)
    return c.json({ session: info })
  })

  // Set extended-thinking config ({type:'adaptive'} | {type:'disabled'} |
  // {type:'enabled', budgetTokens}). Forwarded to the SDK via the
  // setMaxThinkingTokens control request (thinking has no Settings key);
  // persisted so it survives resume / fork / clear / restart via
  // Options.thinking. `clearDisplay: true` is the explicit "reset the
  // reasoning display mode to the API default" switch — an absent display
  // means "keep the current mode" instead.
  app.post('/sessions/:id/thinking', async (c) => {
    const body = await safeJson<{ thinking?: unknown; clearDisplay?: unknown }>(c.req)
    const setting = coerceThinkingSetting(body.thinking)
    if (!setting) {
      return c.json({ error: "thinking must be {type:'adaptive'} | {type:'disabled'} | {type:'enabled', budgetTokens?: number, display?: 'summarized'|'omitted'|'highlights'}" }, 400)
    }
    const info = await sm.setThinking(c.req.param('id'), setting, { clearDisplay: body.clearDisplay === true })
    return c.json({ session: info })
  })

  // Set or clear the per-session API-side task budget (Options.taskBudget).
  // Pure spawn-time intent: stored on SessionMeta and re-applied on the next
  // spawn (resume / fork / respawn) — the SDK has no Settings key or control
  // method for it, so a running session is never contacted. An absent/null
  // body value clears the budget.
  app.post('/sessions/:id/task-budget', async (c) => {
    const body = await safeJson<{ taskBudget?: unknown }>(c.req)
    let value: { total: number } | undefined
    if (body.taskBudget !== undefined && body.taskBudget !== null) {
      value = coerceTaskBudget(body.taskBudget)
      if (!value) {
        return c.json({ error: 'taskBudget.total must be a finite positive number' }, 400)
      }
    }
    const info = await sm.setTaskBudget(c.req.param('id'), value)
    return c.json({ session: info })
  })

  // Per-session UI prefs (pinned-header + auto-recap overrides). Pure UI
  // prefs — no SDK round-trip. Body keys are optional;
  // a `null` value for a key clears the override so the session re-inherits
  // the global default, while an explicit boolean pins it. Mirrors the
  // /sessions/:id/model shape.
  app.post('/sessions/:id/prefs', async (c) => {
    const body = await safeJson<{
      showPinnedUserMessage?: boolean | null
      autoRecap?: boolean | null
      transcriptDetail?: string | null
    }>(c.req)
    const partial: {
      showPinnedUserMessage?: boolean | undefined
      autoRecap?: boolean | undefined
      transcriptDetail?: TranscriptDetailMode | undefined
    } = {}
    if (body && Object.prototype.hasOwnProperty.call(body, 'showPinnedUserMessage')) {
      const v = body.showPinnedUserMessage
      if (v !== null && typeof v !== 'boolean') {
        return c.json({ error: 'showPinnedUserMessage must be a boolean or null' }, 400)
      }
      partial.showPinnedUserMessage = v ?? undefined
    }
    if (body && Object.prototype.hasOwnProperty.call(body, 'autoRecap')) {
      const v = body.autoRecap
      if (v !== null && typeof v !== 'boolean') {
        return c.json({ error: 'autoRecap must be a boolean or null' }, 400)
      }
      partial.autoRecap = v ?? undefined
    }
    if (body && Object.prototype.hasOwnProperty.call(body, 'transcriptDetail')) {
      const v = body.transcriptDetail
      if (v !== null && !isTranscriptDetailMode(v)) {
        return c.json({ error: `transcriptDetail must be one of ${TRANSCRIPT_DETAIL_MODES.join(', ')} or null` }, 400)
      }
      partial.transcriptDetail = v ?? undefined
    }
    const info = await sm.setPrefs(c.req.param('id'), partial)
    return c.json({ session: info })
  })

  // Per-session override for the first-party `git-tools` git MCP server.
  // `enabled: null` clears the override so the session re-inherits the
  // global default. Immediate on live sessions (re-injects); legacy route
  // forwarding to the generalized first-party toggle below.
  app.post('/sessions/:id/app-tools', async (c) => {
    const body = await safeJson<{ enabled?: unknown }>(c.req)
    const v = body && Object.prototype.hasOwnProperty.call(body, 'enabled') ? body.enabled : null
    if (v !== null && typeof v !== 'boolean') {
      return c.json({ error: 'enabled must be a boolean or null' }, 400)
    }
    const info = await sm.setAppTools(c.req.param('id'), v as boolean | null)
    return c.json({ session: info })
  })

  // Generalized first-party tool server toggle — per-session override for any
  // registered first-party server. Immediate on live sessions (re-injects via
  // setMcpServers); `enabled: null` clears the override to inherit global.
  app.post('/sessions/:id/tools/:name/toggle', async (c) => {
    const body = await safeJson<{ enabled?: unknown }>(c.req)
    const v = body && Object.prototype.hasOwnProperty.call(body, 'enabled') ? body.enabled : null
    if (v !== null && typeof v !== 'boolean') {
      return c.json({ error: 'enabled must be a boolean or null' }, 400)
    }
    const name = c.req.param('name')
    if (!name) return c.json({ error: 'name is required' }, 400)
    const info = await sm.setFirstPartyTool(c.req.param('id'), name, v as boolean | null)
    return c.json({ session: info })
  })

  // First-party tool server status (independent of SDK mcpServerStatus, which
  // is unreliable for in-process servers). Reports enabled/injected/error per
  // registered server so the client can render the first-party section.
  app.get('/sessions/:id/tools', async (c) => {
    const tools = c.req.query('summary') === '1'
      ? sm.toolServerStatus(c.req.param('id'), { includeTools: false })
      : sm.toolServerStatus(c.req.param('id'))
    return c.json({ tools })
  })

  // Context usage
  app.get('/sessions/:id/context-usage', async (c) => {
    const usage = await sm.contextUsage(c.req.param('id'))
    return c.json({ usage })
  })

  // Wire-order raw context index (Raw inspector). `includePrompt=1|true` adds
  // the system/tool prompt bodies; message bodies are fetched per part.
  app.get('/sessions/:id/context-usage/raw', async (c) => {
    const includePrompt = c.req.query('includePrompt') === '1' || c.req.query('includePrompt') === 'true'
    const raw = await sm.contextUsageRaw(c.req.param('id'), { includePrompt })
    return c.json({ raw })
  })

  // One raw context reference's bounded text / tool sections / media previews.
  app.get('/sessions/:id/context-usage/raw/part', async (c) => {
    const encoded = c.req.query('ref')
    if (!encoded) return c.json({ error: 'ref is required' }, 400)
    let ref: unknown
    try {
      ref = JSON.parse(encoded) as unknown
    } catch {
      return c.json({ error: 'ref must be JSON' }, 400)
    }
    if (typeof ref !== 'object' || ref === null || !isContextRefKind((ref as { kind?: unknown }).kind)) {
      return c.json({ error: 'invalid ref' }, 400)
    }
    const part = await sm.contextUsagePart(c.req.param('id'), ref)
    return c.json({ part })
  })

  // Generic per-session plugin settings (`contributes.sessionSettings`). Body
  // is a partial patch `{ key: value | null }`; `null` clears a key back to the
  // schema default. Validated against the plugin's declared schema and (when
  // wired) the active memory provider's resolve before persisting.
  app.post('/sessions/:id/plugin-settings/:pluginId', async (c) => {
    const body = await safeJson<Record<string, unknown>>(c.req)
    const info = await sm.setPluginSessionSettings(c.req.param('id'), c.req.param('pluginId'), body)
    return c.json({ session: info })
  })

  // Session usage — main-conversation per-model totals + auxiliary aggregate
  // (live-session control read).
  app.get('/sessions/:id/usage', async (c) => {
    const usage = await sm.usage(c.req.param('id'))
    return c.json({ usage })
  })

  // Whole-log session statistics (counts, wall times, token buckets). Live
  // sessions fold the provider's neutral log; dormant/terminated sessions
  // fold the durable native log from disk. `stats: null` when no native log
  // exists (legacy / unknown session).
  app.get('/sessions/:id/stats', async (c) => {
    const stats = await sm.sessionStats(c.req.param('id'))
    return c.json({ stats })
  })

  // Restore files to their state at a user message via the shadow-repo
  // snapshot sidecar. `messageId` is the app-level user-message uuid.
  // `dryRun: true` previews the diff without modifying files — used by
  // the client's confirm dialog.
  app.post('/sessions/:id/rewind-files', async (c) => {
    const body = await safeJson<{ messageId?: unknown; dryRun?: unknown }>(c.req)
    if (typeof body.messageId !== 'string' || !body.messageId) {
      return c.json({ error: 'messageId is required' }, 400)
    }
    const rewind = await sm.rewindFiles(c.req.param('id'), body.messageId, {
      dryRun: body.dryRun === true,
    })
    return c.json({ rewind })
  })

  // File-snapshot capability: whether the shadow-repo snapshot sidecar
  // is available for this session, and the list of rewindable anchors.
  // Does NOT require a live Query — reads the sidecar directly.
  app.get('/sessions/:id/file-snapshots', async (c) => {
    const result = await sm.fileSnapshotCapability(c.req.param('id'))
    return c.json(result)
  })

  // Derived TaskCreate/TaskUpdate checklist state from the full transcript.
  // Does NOT require a live Query — reads the (cached) transcript like
  // file-snapshots does. Payload = TasklistSnapshotPayload (shared).
  app.get('/sessions/:id/tasklist', async (c) => {
    return c.json(await sm.tasklistSnapshot(c.req.param('id')))
  })

  registerSessionTeamRoutes(app, sm)

  registerSessionWorkspaceRoutes(app, sm)

  // List subagent ids persisted under this session's transcript dir (reads
  // disk via the SDK — no live subprocess round-trip).
  app.get('/sessions/:id/subagents', async (c) => {
    const subagents = await sm.listSubagents(c.req.param('id'))
    return c.json({ subagents })
  })

  // Read one subagent's full transcript from its own on-disk JSONL, converted
  // to live-wire frames by history-reader.normalize(). Authoritative for
  // background/async subagents whose frames never reached the main stream.
  // Pure disk read — no live Query required, dormant sessions work.
  app.get('/sessions/:id/subagents/:agentId', async (c) => {
    const messages = await sm.readSubagentTranscript(c.req.param('id'), c.req.param('agentId'))
    return c.json({ messages })
  })

  // Supported models — the manager translates the SDK's camelCase ModelInfo
  // to the snake_case wire `ModelInfo` (shared/model-info.ts) and filters
  // entries with no identifier, so the route is a passthrough.
  app.get('/sessions/:id/models', async (c) => {
    const models = await sm.supportedModels(c.req.param('id'))
    return c.json({ models })
  })

  // Supported commands
  app.get('/sessions/:id/commands', async (c) => {
    const commands = await sm.supportedCommands(c.req.param('id'))
    return c.json({ commands })
  })

  // Supported agents: the provider's built-in list UNIONed with the enabled
  // custom AgentDefinitionStore defs. De-duped by name with a built-in winning —
  // a colliding custom def (same name as a built-in) is not added twice. The
  // native provider's built-in list also carries its qualified plugin agents
  // (user store ∪ plugin defs), so plugin rows surface here without a route change.
  app.get('/sessions/:id/agents', async (c) => {
    const id = c.req.param('id')
    const builtins = (await sm.supportedAgents(id)) as Array<{ name: string; description?: string }> | undefined
    const agents = Array.isArray(builtins) ? [...builtins] : []
    const custom = agentDefinitionStore?.getEnabledDefinitions() ?? {}
    const seen = new Set(agents.map((a) => a.name))
    for (const name of Object.keys(custom)) {
      if (seen.has(name)) continue
      seen.add(name)
      agents.push({ name, ...custom[name] })
    }
    return c.json({ agents })
  })

  // MCP server status
  app.get('/sessions/:id/mcp-status', async (c) => {
    const mcp = await sm.mcpServerStatus(c.req.param('id'))
    return c.json({ mcp })
  })

  // Read one MCP Apps (SEP-1865) UI resource — a `ui://` URI a tool's
  // `_meta.ui.resourceUri` declares — through the CLI's MCP connection, for
  // the client's sandboxed-iframe renderer. The response is UNTRUSTED
  // third-party HTML: this route only validates and forwards; the client
  // renders it in an iframe sandboxed WITHOUT allow-same-origin (opaque
  // origin — the content can run scripts but can never reach this app's DOM,
  // cookies or storage). Live-session only (a control request). MIME guard:
  // only text/html passes — the renderer has no use for anything else, and
  // the SDK already size-bounds the payload (2 MB re-checked here).
  app.get('/sessions/:id/mcp-app-resource', async (c) => {
    const serverName = c.req.query('server') ?? ''
    const uri = c.req.query('uri') ?? ''
    if (!serverName || !/^[A-Za-z0-9._-]+$/.test(serverName)) {
      return c.json({ error: 'server must be a non-empty MCP server name' }, 400)
    }
    if (!uri.startsWith('ui://')) {
      return c.json({ error: 'uri must be a ui:// resource URI' }, 400)
    }
    const result = await sm.readMcpAppResource(c.req.param('id'), serverName, uri) as {
      contents?: Array<{ uri?: unknown; mimeType?: unknown; text?: unknown }>
    } | undefined
    const content = result?.contents?.[0]
    const mimeType = typeof content?.mimeType === 'string' ? content.mimeType : ''
    const html = typeof content?.text === 'string' ? content.text : ''
    if (!content || !html || !mimeType.includes('text/html')) {
      return c.json({ error: 'resource is not an MCP Apps HTML document' }, 415)
    }
    if (Buffer.byteLength(html, 'utf8') > 2 * 1024 * 1024) {
      return c.json({ error: 'resource exceeds the 2 MB limit' }, 413)
    }
    return c.json({ mimeType, html })
  })

  // Reconnect a failed/disconnected MCP server
  app.post('/sessions/:id/mcp/:name/reconnect', async (c) => {
    await sm.reconnectMcpServer(c.req.param('id'), c.req.param('name'))
    return c.json({ ok: true })
  })

  // Enable or disable an MCP server
  app.post('/sessions/:id/mcp/:name/toggle', async (c) => {
    const body = await safeJson<{ enabled?: boolean }>(c.req)
    if (typeof body.enabled !== 'boolean') return c.json({ error: 'enabled (boolean) is required' }, 400)
    await sm.toggleMcpServer(c.req.param('id'), c.req.param('name'), body.enabled)
    return c.json({ ok: true })
  })

  // Pin (or clear, mode:null) a per-MCP-server permission-mode override
  // (tighten-only: 'default' | 'auto' | null). Server-only for now — no client
  // UI surfaces the pinned value, and the SDK doesn't report it back.
  app.post('/sessions/:id/mcp/:name/permission-mode', async (c) => {
    const body = await safeJson<{ mode?: unknown }>(c.req)
    const mode = body.mode
    if (mode !== 'default' && mode !== 'auto' && mode !== null) {
      return c.json({ error: "mode must be 'default' | 'auto' | null" }, 400)
    }
    const result = await sm.setMcpPermissionModeOverride(c.req.param('id'), c.req.param('name'), mode)
    return c.json({ ok: true, ...(result?.warning ? { warning: result.warning } : {}) })
  })

  // Add/remove MCP servers on a live session. Accepts the same two inputs
  // as session creation: `enabledMcpServers` (names of global servers to
  // resolve from the McpConfigStore) and/or `servers` (full inline configs,
  // which win on name collision). They are merged via mergeMcpServers before
  // being handed to the SDK's setMcpServers — so the dynamic path can
  // reference global servers by name just like the create path.
  //
  // Note: setMcpServers has REPLACE semantics over the dynamically-added set,
  // so the merged object must list every dynamic server that should remain
  // connected. An explicit empty result (e.g. servers:{} with no enabled
  // names) clears all dynamic servers.
  app.post('/sessions/:id/mcp/servers', async (c) => {
    const body = await safeJson<{
      servers?: Record<string, unknown>
      enabledMcpServers?: string[]
    }>(c.req)
    const hasServers = body.servers != null
    const hasEnabled = body.enabledMcpServers != null
    if (!hasServers && !hasEnabled) {
      return c.json({ error: 'servers (object) or enabledMcpServers (string[]) is required' }, 400)
    }
    if (hasServers && (typeof body.servers !== 'object' || Array.isArray(body.servers))) {
      return c.json({ error: 'servers must be an object' }, 400)
    }
    const enabledErr = validateEnabledMcpServers(body.enabledMcpServers)
    if (enabledErr) return c.json({ error: enabledErr }, 400)
    const merged = await sm.mergeMcpServersAsync(body.enabledMcpServers, body.servers) ?? {}
    const result = await sm.setMcpServers(c.req.param('id'), merged)
    return c.json({ result })
  })

  return app
}
