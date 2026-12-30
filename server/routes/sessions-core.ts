// Core session CRUD, messaging and lifecycle routes.
// Extracted from routes/sessions.ts; composed by buildSessionRouter.

import type { Hono } from 'hono'
import { existsSync } from 'node:fs'
import { serverDefaultCwd, withDefaultCwd } from '../default-cwd.js'
import type { Options, PermissionMode } from '../../shared/sdk-shapes/index.js'
import type { SessionManager } from '../session-manager.js'
import { cwdMissing, workingDirMissingMsg } from '../working-dir.js'
import { safeJson, safeJsonOptional } from './index.js'
import { agentUnusableReason } from '../agent-definition-store.js'
import type { AgentStoreReadSurface } from '../../shared/agent-definitions.js'
import { isAcceptedPermissionMode, permissionModeList } from '../permission-modes.js'
import type { SdkAgentPermissionMode } from '../../shared/permission-modes.js'
import { formatHooksValidationErrors, toSdkHooksSettings, validateSessionHooksConfig } from '../../shared/hooks.js'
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
import { createLogger } from '../log.js'
import { worktreeIsDirty } from '../git.js'
import { worktreePathOf } from '../session-worktree.js'
import { splitMentionContext } from '../../shared/session-mention.js'
import { isImageRefBlock } from '../../shared/image-attachment.js'
import { AUTO_TITLE_MAX_IMAGES } from '../../shared/auto-title.js'
import { createOutgoingMentions } from '../outgoing-message.js'
import { fetchMentionCandidates, type PluginMentionHost } from '../plugin-mentions.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore } from '../preset-store.js'

const log = createLogger('http')

export interface SessionCoreRouteDeps {
  sm: SessionManager
  agentDefinitionStore?: AgentStoreReadSurface
  stateDir?: string
  mentionHost?: PluginMentionHost
  presetResolver?: PresetResolver
  presetStore?: PresetStore
}

export function registerSessionCoreRoutes(app: Hono, deps: SessionCoreRouteDeps): void {
  const { sm, agentDefinitionStore, stateDir, mentionHost, presetResolver, presetStore } = deps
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
    const body = await safeJson<{ text?: unknown; content?: unknown; clientOperationId?: unknown; metadata?: unknown }>(c.req)
    const v = validateSendBody(body)
    if (!v.ok) return c.json({ error: v.error }, v.status)
    // The mention pipeline (action rewrite + envelope) lives in
    // outgoing-message.ts, shared with the scheduled-send delegate. A no-op
    // when the kill switch is off, byte-identical to the raw body.
    const prepared = await outgoing.prepare(id, v.body, c.req.raw.signal)
    // The provider hint rides only when there IS one (§7.4/7.6), so an ordinary
    // send reaches the manager exactly as it always has.
    const skills = prepared.skillMentions
    // Structured prompt comments (validated + bounded by validateSendBody)
    // ride the prepared body through the mention pipeline untouched.
    const metadata = prepared.metadata
    if ('content' in prepared) {
      log.info(`POST /sessions/${id}/messages — content array with ${prepared.content.length} blocks`)
      const accepted = metadata === undefined
        ? skills === undefined
          ? await sm.sendContent(id, prepared.content, v.clientOperationId)
          : await sm.sendContent(id, prepared.content, v.clientOperationId, skills)
        : await sm.sendContent(id, prepared.content, v.clientOperationId, skills, metadata)
      return c.json({ ok: true, message: { uuid: accepted.uuid, receivedAt: accepted.receivedAt, clientOperationId: v.clientOperationId } })
    }
    log.info(`POST /sessions/${id}/messages — ${prepared.text.length} chars`)
    const accepted = metadata === undefined
      ? skills === undefined
        ? await sm.send(id, prepared.text, v.clientOperationId)
        : await sm.send(id, prepared.text, v.clientOperationId, skills)
      : await sm.send(id, prepared.text, v.clientOperationId, skills, undefined, metadata)
    return c.json({ ok: true, message: { uuid: accepted.uuid, receivedAt: accepted.receivedAt, clientOperationId: v.clientOperationId } })
  })

  // Replace ONE sent user message's structured prompt comments (post-send
  // edit/delete from the transcript comment cards). The display body is kept;
  // an empty comment list leaves a body-only entry (cards disappear, prose
  // stays) and only a bodyless + commentless entry is dropped. 404 when the
  // message never carried comment metadata.
  app.put('/sessions/:id/messages/:messageUuid/comments', async (c) => {
    const body = await safeJson<{ comments?: unknown }>(c.req)
    const metadata = await sm.setMessageComments(
      c.req.param('id'),
      c.req.param('messageUuid'),
      body.comments ?? [],
    )
    return c.json({ ok: true, metadata })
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
}
