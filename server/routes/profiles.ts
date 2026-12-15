// Provider-profile CRUD + activation. All writes serialize through the config
// write queue (queueConfigWrite) because profiles is a nested array needing
// read-modify-write semantics — never a blind PUT /config.

import { Hono } from 'hono'
import { HttpError } from '../errors.js'
import { safeJson } from './index.js'
import { isJsonContentType } from '../request-guard.js'
import { PROFILE_TEMPLATE_ACTIVE, PROFILE_TEMPLATE_BLANK } from '../../shared/profile-templates.js'
import {
  config as serverConfig, DEFAULT_PROFILE, loadConfig, queueConfigWrite,
} from '../config.js'
import {
  coerceModelMaxOutputTokens, coerceProfileEntries, coerceProfileMaxOutputTokens,
  contextWindowsForModelList, declarationsForModelList,
  describeModelCapabilities, maskToken, modelMaxOutputTokensForModelList,
  normalizeModelList, normalizeProfileId, sameContextWindowMaps, sameDeclarationMaps,
  sameModelMaxOutputTokenMaps,
} from '../profiles.js'
import type { ModelCapabilityDeclaration } from '../../shared/model-capability.js'
import { defaultBaseUrlForProtocol, defaultModelsForProtocol, isProviderProtocol, profileProtocol, type ProviderProtocol } from '../../shared/profile.js'
import { isPositiveTokenCount } from '../../shared/model-facts.js'
import { createLogger } from '../log.js'
import type { SessionManager } from '../session-manager.js'

const log = createLogger('profiles')

/** A raw profile entry's normalized id — '' for a malformed entry. */
function profileEntryId(entry: unknown): string {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return ''
  return normalizeProfileId((entry as { id?: unknown }).id)
}

/** Strict write-side shape for the wire protocol field. */
function strictProfileProtocol(raw: unknown): ProviderProtocol {
  if (!isProviderProtocol(raw)) throw new HttpError(400, 'protocol must be "anthropic" or "openai-chat"')
  return raw
}

/** Strict write-side shape for the output-cap fields (the settings card sends
 *  whole values; a refused body means something other than the card built it).
 *  `null` clears. */
function strictProfileMaxOutputTokens(raw: unknown): number | undefined {
  // `0` is the config-file spelling of "unset" (coerceProfileMaxOutputTokens
  // reads it that way); the settings card sends null. Both clear the field.
  if (raw === null || raw === 0) return undefined
  if (!isPositiveTokenCount(raw)) {
    throw new HttpError(400, 'maxOutputTokens must be a positive whole token count or null')
  }
  return raw
}

function strictModelMaxOutputTokens(raw: unknown): Record<string, number> | undefined {
  if (raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'modelMaxOutputTokens must be an object or null')
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  for (const [model, value] of entries) {
    if (!model || !isPositiveTokenCount(value)) {
      throw new HttpError(400, `invalid output cap for ${model || '(empty id)'} — use positive whole tokens`)
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) as Record<string, number> : undefined
}

function toWire(profiles: readonly unknown[], activeProfileId: string) {
  return {
    profiles: profiles.map((p) => {
      const raw = p as Record<string, unknown>
      return {
        id: raw.id,
        name: raw.name,
        authTokenMasked: maskToken(typeof raw.authToken === 'string' ? raw.authToken : undefined),
        baseUrl: raw.baseUrl,
        // Always resolved: absent on disk means anthropic, and the editor needs
        // the concrete value it will submit back.
        protocol: isProviderProtocol(raw.protocol) ? raw.protocol : 'anthropic',
        modelList: raw.modelList,
        // Context overrides travel with the listing for the same reason as
        // declarations: the settings card owns the per-model editor and the
        // server's config is the only place they are stored.
        ...(raw.modelContextWindows ? { modelContextWindows: { ...(raw.modelContextWindows as Record<string, number>) } } : {}),
        // Declared capabilities travel with every profile: the settings card
        // reads them from THIS listing (not /config/full), and the client needs
        // the raw declarations — it resolves the effective values itself from
        // the shipped catalog, so shipping resolved capabilities would let a
        // stale catalog reach the UI.
        ...(raw.modelCapabilities ? { modelCapabilities: { ...(raw.modelCapabilities as Record<string, unknown>) } } : {}),
        ...(typeof raw.maxOutputTokens === 'number' ? { maxOutputTokens: raw.maxOutputTokens } : {}),
        ...(raw.modelMaxOutputTokens ? { modelMaxOutputTokens: { ...(raw.modelMaxOutputTokens as Record<string, number>) } } : {}),
        recapModel: raw.recapModel,
        isActive: raw.id === activeProfileId,
      }
    }),
    activeProfileId,
    // The settings card resolves "follow global" hints locally; the global cap
    // is not a profile field, so it travels beside the listing.
    globalMaxOutputTokens: serverConfig.maxOutputTokens,
  }
}

export function buildProfilesRouter(configDir?: string, sm?: SessionManager): Hono {
  const app = new Hono()

  app.get('/profiles', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    const profiles = serverConfig.profiles
    return c.json(toWire(profiles as unknown[], serverConfig.activeProfileId))
  })

  app.post('/profiles', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    const body = await safeJson<{
      name?: string; authToken?: string; baseUrl?: string; modelList?: string[];
      recapModel?: string;
      protocol?: unknown;
      maxOutputTokens?: unknown; modelMaxOutputTokens?: unknown;
      template?: unknown
    }>(c.req)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) throw new HttpError(400, 'name is required')
    // Template selection. Absent / 'active' → the active profile (the historic
    // behavior, also the UI's default pick); 'blank' → the built-in DEFAULT
    // profile (official API + stock model list, not any user profile's
    // customization); any other string → a profile id to copy from. The token
    // is never part of the template — only the user can supply credentials.
    const active = serverConfig.profiles.find((p) => p.id === serverConfig.activeProfileId) ?? serverConfig.profiles[0]
    let templateSource: typeof active = active
    if (body.template !== undefined) {
      if (typeof body.template !== 'string') throw new HttpError(400, 'template must be a string')
      if (body.template === PROFILE_TEMPLATE_BLANK) {
        templateSource = DEFAULT_PROFILE
      } else if (body.template !== PROFILE_TEMPLATE_ACTIVE) {
        // Live config profiles are already id-trimmed by the reader, so an
        // exact match here is the same match GET /profiles resolves.
        const hit = serverConfig.profiles.find((p) => p.id === body.template)
        if (!hit) throw new HttpError(400, `template profile ${body.template} not found`)
        templateSource = hit
      }
    }
    const id = 'p_' + Math.random().toString(36).slice(2, 10)
    const protocol = body.protocol !== undefined
      ? strictProfileProtocol(body.protocol)
      : profileProtocol(templateSource ?? DEFAULT_PROFILE)
    // A same-protocol template's list templates over (custom ids included);
    // a blank template (Anthropic) on an openai-chat create gets the OpenAI
    // scaffold list — never the template's Anthropic default ids.
    const modelList = normalizeModelList(
      body.modelList,
      templateSource !== undefined && profileProtocol(templateSource) === protocol
        ? templateSource.modelList
        : defaultModelsForProtocol(protocol),
    )
    // An endpoint only templates over when the template speaks the same
    // protocol; otherwise the new profile gets its protocol's default root.
    const baseUrlDefault = templateSource !== undefined && profileProtocol(templateSource) === protocol
      ? templateSource.baseUrl
      : defaultBaseUrlForProtocol(protocol)
    // Declarations are copied from the template only for ids this profile will
    // actually serve: an unreachable declaration would make the new card open
    // in the orphan state a copy is supposed to start without.
    const capabilities = declarationsForModelList(templateSource?.modelCapabilities, modelList)
    // Same rule for context windows: the copy's served ids only.
    const contextWindows = contextWindowsForModelList(templateSource?.modelContextWindows, modelList)
    // Output caps: an explicit create value wins; an absent one templates the
    // profile ceiling and copies only the served ids' per-model entries.
    const maxOutputTokens = body.maxOutputTokens !== undefined
      ? strictProfileMaxOutputTokens(body.maxOutputTokens)
      : templateSource?.maxOutputTokens
    const modelMaxOutputTokens = body.modelMaxOutputTokens !== undefined
      ? strictModelMaxOutputTokens(body.modelMaxOutputTokens)
      : modelMaxOutputTokensForModelList(templateSource?.modelMaxOutputTokens, modelList)
    const created: Record<string, unknown> = {
      id,
      name,
      authToken: typeof body.authToken === 'string' ? body.authToken.trim() : '',
      baseUrl: typeof body.baseUrl === 'string' && body.baseUrl.trim()
        ? body.baseUrl.trim().replace(/\/+$/, '') : baseUrlDefault,
      protocol,
      modelList,
      ...(capabilities ? { modelCapabilities: capabilities } : {}),
      ...(contextWindows ? { modelContextWindows: contextWindows } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(modelMaxOutputTokens ? { modelMaxOutputTokens } : {}),
      // An explicitly-sent value wins on create too — including '' and null
      // ("unset", the same rule PUT /profiles/:id applies, since the settings
      // tab sends `value || null`). Only an ABSENT field templates from the
      // resolved template source.
      recapModel: typeof body.recapModel === 'string' || body.recapModel === null
        ? (typeof body.recapModel === 'string' ? body.recapModel.trim() : '')
        : templateSource?.recapModel ?? DEFAULT_PROFILE.recapModel,
    }
    await queueConfigWrite(configDir, (existing) => {
      const profiles = Array.isArray(existing.profiles) ? existing.profiles : []
      existing.profiles = [...profiles, created]
    })
    await loadConfig(configDir)
    log.info(`profile created id=${id} name=${name}`)
    return c.json({ profile: toWire([created], serverConfig.activeProfileId).profiles[0] }, 201)
  })

  app.put('/profiles/:id', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    const id = c.req.param('id')
    const body = await safeJson<Record<string, unknown>>(c.req)
    // Captured inside the write callback, read after the reload: the reply has
    // to say whether THIS save changed the model settings, and a card submits
    // both whole maps on every save (a name change included).
    let prevDeclarations: Readonly<Record<string, ModelCapabilityDeclaration>> | undefined
    let prevContextWindows: Readonly<Record<string, number>> | undefined
    let prevProfileCap: number | undefined
    let prevModelCaps: Readonly<Record<string, number>> | undefined
    let prevProtocol: ProviderProtocol = 'anthropic'
    await queueConfigWrite(configDir, (existing) => {
      const profiles = Array.isArray(existing.profiles) ? existing.profiles : []
      // Resolve through the coercion, exactly as the reader does. Ids are trimmed
      // and deduped (last one wins) there, so comparing the RAW id string by hand
      // misses a stored ' p_two ' — a 404 for a profile GET /profiles happily
      // lists — and picks the FIRST of two duplicates while the reader uses the
      // last, so the save lands on the profile nobody reads.
      const hit = coerceProfileEntries(existing.profiles, DEFAULT_PROFILE).find((e) => e.profile.id === id)
      // Propagates out through queueConfigWrite's returned promise (the queue itself
      // stays unpoisoned), so the handler never reaches a stale-success path.
      if (!hit) throw new HttpError(404, `profile ${id} not found`)
      const idx = hit.index
      const prev = profiles[idx] as Record<string, unknown>
      // Before the edit (see the capture above).
      prevDeclarations = prev.modelCapabilities as
        Readonly<Record<string, ModelCapabilityDeclaration>> | undefined
      prevContextWindows = prev.modelContextWindows as Readonly<Record<string, number>> | undefined
      prevProfileCap = coerceProfileMaxOutputTokens(prev.maxOutputTokens)
      prevModelCaps = coerceModelMaxOutputTokens(prev.modelMaxOutputTokens)
      prevProtocol = isProviderProtocol(prev.protocol) ? prev.protocol : 'anthropic'
      const next: Record<string, unknown> = { ...prev }
      // Every field the card can send is either applied or REJECTED — never
      // silently ignored. A blank name / Base URL / empty model list is an
      // invalid profile (a blank name is dropped by coerceProfiles, an empty
      // baseUrl would fall back to the public API and spend this profile's key
      // there, and modelList[0] is the session's default model), so the card
      // gets an error instead of staying "cleared" while the server keeps the
      // old value. This mirrors POST /profiles, which already 400s on a blank
      // name.
      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || !body.name.trim()) {
          throw new HttpError(400, 'name is required')
        }
        next.name = body.name.trim()
      }
      // authToken only written when non-empty (empty/absent = keep existing).
      if (typeof body.authToken === 'string' && body.authToken.trim()) next.authToken = body.authToken.trim()
      if (body.baseUrl !== undefined) {
        if (typeof body.baseUrl !== 'string' || !body.baseUrl.trim()) {
          throw new HttpError(400, 'Base URL is required')
        }
        next.baseUrl = body.baseUrl.trim().replace(/\/+$/, '')
      }
      if (body.modelList !== undefined) {
        const list = normalizeModelList(body.modelList, [])
        if (list.length === 0) throw new HttpError(400, 'a profile needs at least one model')
        next.modelList = list
      }
      if (body.protocol !== undefined) {
        if (body.protocol === null) delete next.protocol
        else next.protocol = strictProfileProtocol(body.protocol)
      }
      // An explicitly-supplied recap model replaces the stored one — including
      // the CLEAR case. `null` (which the UI sends for its "(default)" option)
      // and `''` both mean "unset = use the session's own model"; skipping null
      // instead would silently keep the previous model and make "(default)" a
      // no-op that still spends on the old one.
      if (body.recapModel === null || typeof body.recapModel === 'string') {
        next.recapModel = typeof body.recapModel === 'string' ? body.recapModel.trim() : ''
      }
      // Declared capabilities: `null` clears the whole map, an object replaces
      // it wholesale (the same shape modelList uses). An INVALID declaration is
      // refused instead of coerced — these values were typed in the settings
      // card, and silently dropping them would leave the user believing the
      // save applied. The load path keeps its warn+drop policy: a hand-edited
      // config.json must still boot.
      if (body.modelCapabilities !== undefined) {
        if (body.modelCapabilities === null) {
          delete next.modelCapabilities
        } else if (typeof body.modelCapabilities !== 'object' || Array.isArray(body.modelCapabilities)) {
          throw new HttpError(400, 'modelCapabilities must be an object or null')
        } else {
          const description = describeModelCapabilities(body.modelCapabilities)
          if (description.issues.length > 0) {
            throw new HttpError(400, 'modelCapabilities were rejected', {
              error: 'modelCapabilities were rejected',
              issues: description.issues,
            })
          }
          if (description.value) next.modelCapabilities = description.value
          else delete next.modelCapabilities
        }
      }
      // Context windows: the same whole-map contract as declarations. Values
      // are token counts, validated strictly — the settings input already
      // parses `128K`/`1M` to an integer, so a refused body means a hand-built
      // request, not a typo the card should have caught.
      if (body.modelContextWindows !== undefined) {
        if (body.modelContextWindows === null) {
          delete next.modelContextWindows
        } else if (typeof body.modelContextWindows !== 'object' || Array.isArray(body.modelContextWindows)) {
          throw new HttpError(400, 'modelContextWindows must be an object or null')
        } else {
          const entries = Object.entries(body.modelContextWindows as Record<string, unknown>)
          for (const [model, value] of entries) {
            if (!model || typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
              throw new HttpError(400, `invalid context size for ${model || '(empty id)'} — use positive whole tokens`)
            }
          }
          if (entries.length > 0) next.modelContextWindows = Object.fromEntries(entries)
          else delete next.modelContextWindows
        }
      }
      // Output caps: the profile ceiling and the exact-model map. `null`
      // clears; an invalid value is refused rather than coerced (these values
      // were typed in the settings card).
      if (body.maxOutputTokens !== undefined) {
        const value = strictProfileMaxOutputTokens(body.maxOutputTokens)
        if (value === undefined) delete next.maxOutputTokens
        else next.maxOutputTokens = value
      }
      if (body.modelMaxOutputTokens !== undefined) {
        const value = strictModelMaxOutputTokens(body.modelMaxOutputTokens)
        if (value === undefined) delete next.modelMaxOutputTokens
        else next.modelMaxOutputTokens = value
      }
      profiles[idx] = next
      existing.profiles = profiles
    })
    await loadConfig(configDir)
    log.info(`profile updated id=${id}`)
    // A live session keeps the profile OBJECT it spawned with: the provider
    // holds that same object for the life of its handle, and both the capability
    // chips and the context window resolve it, so re-projecting a running
    // session from the freshly loaded config would advertise capabilities or a
    // window its own requests cannot use.
    //
    // The reply therefore answers two questions separately:
    //   changed — did this save alter the declarations or context windows?
    //   pending — which sessions still resolve to the pre-save model settings?
    // `changed` matters because the card always sends the whole maps: without
    // it, renaming a profile would announce stale sessions that are not stale.
    const saved = serverConfig.profiles.find((p) => p.id === id)
    const declarationsChanged = body.modelCapabilities !== undefined
      && !sameDeclarationMaps(prevDeclarations, saved?.modelCapabilities)
    const contextWindowsChanged = body.modelContextWindows !== undefined
      && !sameContextWindowMaps(prevContextWindows, saved?.modelContextWindows)
    const profileCapChanged = body.maxOutputTokens !== undefined
      && prevProfileCap !== saved?.maxOutputTokens
    const modelCapsChanged = body.modelMaxOutputTokens !== undefined
      && !sameModelMaxOutputTokenMaps(prevModelCaps, saved?.modelMaxOutputTokens)
    // A protocol change alters the wire dialect of every request, so running
    // sessions on this profile must be respawned just like a capability change.
    const protocolChanged = body.protocol !== undefined
      && prevProtocol !== (saved && isProviderProtocol(saved.protocol) ? saved.protocol : 'anthropic')
    const changed = declarationsChanged || contextWindowsChanged || profileCapChanged || modelCapsChanged || protocolChanged
    const pending = changed && saved && sm ? sm.pendingSessionsOnProfile(id, saved) : []
    return c.json({
      ok: true,
      ...(saved ? { profile: toWire([saved], serverConfig.activeProfileId).profiles[0] } : {}),
      apply: { changed, pending },
    })
  })

  // Apply a saved declaration to the sessions still holding the old one. They
  // must respawn to pick it up (see the PUT note), so this is the user's
  // explicit action, never an automatic one. The three buckets are the
  // difference between "we tried" and "it is now in effect": a session mid-turn
  // is BUSY (nothing queued it for later), and only `restarted` is applied.
  app.post('/profiles/:id/restart-sessions', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    if (!sm) throw new HttpError(500, 'session manager not available')
    const id = c.req.param('id')
    const profile = serverConfig.profiles.find((p) => p.id === id)
    if (!profile) throw new HttpError(404, `profile ${id} not found`)
    const body = await safeJson<{ sessionIds?: unknown }>(c.req)
    const sessionIds = Array.isArray(body.sessionIds)
      ? body.sessionIds.filter((v): v is string => typeof v === 'string')
      : []
    const result = await sm.restartSessions(sessionIds)
    // Recomputed, not assumed: a session that stayed busy is still pending, and
    // the card keeps its retry affordance instead of pretending it is done.
    const pending = sm.pendingSessionsOnProfile(id, profile)
    log.info(
      `profile ${id} declarations applied to ${result.restarted.length} session(s),`
      + ` ${result.busy.length} busy, ${pending.length} still pending`,
    )
    return c.json({ ok: true, ...result, pending })
  })

  app.delete('/profiles/:id', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    const id = c.req.param('id')
    if (id === serverConfig.activeProfileId) {
      throw new HttpError(400, 'cannot delete the active profile — switch active first')
    }
    if (serverConfig.profiles.length <= 1) {
      throw new HttpError(400, 'cannot delete the last remaining profile')
    }
    await queueConfigWrite(configDir, (existing) => {
      // Drop EVERY raw entry that normalizes to this id. Matching raw strings
      // misses a stored ' p_two ' (answering ok while the profile survives every
      // refresh), and removing only the winning index would leave a SHADOWED
      // duplicate behind — the id would still resolve, so the delete would report
      // success and the profile would still be listed.
      const raw = Array.isArray(existing.profiles) ? existing.profiles : []
      existing.profiles = raw.filter((p) => profileEntryId(p) !== id)
    })
    await loadConfig(configDir)
    log.info(`profile deleted id=${id}`)
    return c.json({ ok: true })
  })

  app.post('/profiles/activate', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    const body = await safeJson<{ profileId?: string; restartSessions?: unknown }>(c.req)
    const profileId = body.profileId
    if (typeof profileId !== 'string' || !serverConfig.profiles.some((p) => p.id === profileId)) {
      throw new HttpError(400, `profile ${profileId} not found`)
    }
    // Optional list of live sessions to restart into the newly-active profile.
    // Sessions following global (empty profileId) re-resolve the active profile
    // at respawn, so `sm.restart` picks up the change immediately. A busy /
    // just-died session is skipped, never fatal to the activation as a whole.
    const restartSessions = Array.isArray(body.restartSessions)
      ? body.restartSessions.filter((s): s is string => typeof s === 'string')
      : []
    await queueConfigWrite(configDir, (existing) => {
      existing.activeProfileId = profileId
    })
    await loadConfig(configDir)
    const restarted: string[] = []
    const skipped: string[] = []
    if (sm) {
      for (const id of restartSessions) {
        try {
          await sm.restart(id)
          restarted.push(id)
        } catch (e) {
          skipped.push(id)
          log.warn(`[profiles] restart session ${id} skipped: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    log.info(`active profile switched to id=${profileId}`)
    return c.json({ ok: true, activeProfileId: serverConfig.activeProfileId, restarted, skipped })
  })

  app.post('/profiles/:id/test', async (c) => {
    if (!configDir) throw new HttpError(500, 'configDir not set')
    const id = c.req.param('id')
    const profile = serverConfig.profiles.find((p) => p.id === id)
    if (!profile) throw new HttpError(404, `profile ${id} not found`)
    // Accept optional overrides so the client can test a dirty/unsaved token.
    // An ABSENT or unparseable body has always meant "probe the saved
    // credentials" here, so the default stays {}. But a body that parses to
    // something that is not an object is a caller error, not "no overrides":
    // accepting it would probe the saved credentials and answer 200 ok for
    // input that was never tested — the same false-success
    // POST /config/test-connection rejects.
    let body: { authToken?: unknown; baseUrl?: unknown; model?: unknown; protocol?: unknown } = {}
    // A declared non-JSON body is refused (415) — otherwise a cross-site
    // text/plain POST could aim the probe at an attacker baseUrl. No
    // Content-Type keeps the "absent body = probe saved credentials" meaning.
    // (An untyped body is never parsed, so a CT-less Blob body cannot smuggle
    // overrides either.)
    const ct = c.req.header('content-type')
    if (ct && !isJsonContentType(ct)) throw new HttpError(415, 'Content-Type must be application/json')
    if (ct) {
      try {
        const parsed: unknown = await c.req.json()
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new HttpError(400, 'Body must be a JSON object')
        }
        body = parsed as typeof body
      } catch (err) {
        // Absent or unparseable body has always been fine here ("probe the saved
        // credentials"); `body` keeps its {} default. A non-object body was
        // already reported above.
        if (err instanceof HttpError) throw err
      }
    }
    if (body.authToken !== undefined && typeof body.authToken !== 'string') {
      throw new HttpError(400, 'authToken must be a string')
    }
    if (body.baseUrl !== undefined && typeof body.baseUrl !== 'string') {
      throw new HttpError(400, 'baseUrl must be a string')
    }
    if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
      throw new HttpError(400, 'model must be a string or null')
    }
    if (body.protocol !== undefined && !isProviderProtocol(body.protocol)) {
      throw new HttpError(400, 'protocol must be "anthropic" or "openai-chat"')
    }
    const authToken = (typeof body.authToken === 'string' && body.authToken.trim())
      ? body.authToken.trim()
      : profile.authToken
    const baseUrl = (typeof body.baseUrl === 'string' && body.baseUrl.trim())
      ? body.baseUrl.trim().replace(/\/+$/, '')
      : profile.baseUrl
    if (!authToken) throw new HttpError(400, 'No auth token to test — save one first')
    // Which model to probe:
    //   - a non-empty `model` → that one (the Profile card sends its edited
    //     list's first entry, so a dirty list is what gets tested);
    //   - an explicit '' / null → the free sentinel probe ("verify token +
    //     URL only"), following the same '' = unset convention the model
    //     fields use — hence the distinction from "absent";
    //   - absent → the profile's own first model, because a third-party
    //     gateway answers 401/404 for a model it cannot route and the sentinel
    //     probe cannot tell that apart from a bad token.
    const requestedModel = body.model === null
      ? ''
      : typeof body.model === 'string'
        ? body.model.trim()
        : undefined
    const model = requestedModel ?? profile.modelList[0]
    const protocol = body.protocol ?? profileProtocol(profile)
    const { testConnection } = await import('../config-test-connection.js')
    const result = await testConnection(authToken, baseUrl, { model, protocol })
    return c.json(result.body, result.status)
  })

  return app
}
