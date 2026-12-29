// Per-session control, settings, context-usage and stats routes.
// Extracted from routes/sessions.ts; composed by buildSessionRouter.

import type { Hono } from 'hono'
import type { SessionManager } from '../session-manager.js'
import { safeJson } from './index.js'
import type { PermissionMode } from '../../shared/sdk-shapes/index.js'
import { isAcceptedPermissionMode, permissionModeList } from '../permission-modes.js'
import { coerceThinkingSetting } from '../../shared/session-info.js'
import { coerceTaskBudget } from '../persistence.js'
import { isValidEffortId } from '../../shared/model-capability.js'
import { coerceToolProfile } from '../../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../../shared/transcript-detail.js'
import { TRANSCRIPT_DETAIL_MODES, isTranscriptDetailMode } from '../../shared/transcript-detail.js'
import { normalizeAgentName } from '../agent-definition-store.js'
import { isContextRefKind } from '../../shared/context-usage.js'

export function registerSessionSettingsRoutes(app: Hono, sm: SessionManager): void {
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
}
