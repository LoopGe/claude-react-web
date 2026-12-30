// Pure structural validation for an App Plugin manifest.
//
// No filesystem access here — this validates the parsed JSON object and the
// declared relative paths (via path-security's pure checks). The server's
// manifest-loader does the realpath + file-existence work and passes
// `isWindows` to the path checks; the browser can call this directly for
// install-preview diagnostics.
//
// Returns a list of diagnostics. `errors` block registration; `warnings`
// are surfaced but don't block. A valid manifest yields empty `errors`.

import type { PluginManifest } from './manifest.js'
import { HOST_PLUGIN_API_VERSION } from './manifest.js'
import type {
  PluginActionContribution,
  PluginCommandContribution,
  PluginConfigurationProperty,
  PluginConnectorContribution,
  PluginContextMenuContribution,
  PluginContributions,
  PluginHeaderChipContribution,
  PluginMentionSourceContribution,
  PluginSessionBadgeContribution,
  PluginPanelContribution,
  PluginSettingsPageContribution,
  PluginStatusIndicatorContribution,
  PluginTranscriptImporterContribution,
  PluginMemorySourceContribution,
  PluginMemoryStoreContribution,
  PluginMemoryProviderContribution,
  PluginSessionSettingsContribution,
  PluginSessionSettingsProperty,
  PluginToolServerContribution,
  PluginWidgetContribution,
  PluginContributionSourceContribution,
  ResolvedPluginContributions,
} from './contributions.js'
import { validatePluginId, satisfiesRange, utf8ByteLength, LIMITS } from './validation.js'
import { validateRelativePath } from './path-security.js'
import { normalisePermissions, hasPermission, type NormalisedPermission } from './permissions.js'
import { compileWhen } from './when.js'
import { validateConfigValue } from './configuration.js'
import { isLocalizedText, localizedTextStrings, type LocalizedText } from './localized-text.js'
import { TRANSCRIPT_ROOT_IDS } from '../transcript-importers.js'
import { ALL_CONTRIBUTION_KINDS, type ContributionKind } from '../session-contributions/types.js'
import {
  isValidMentionPrefix,
  MENTION_PREFIX_PATTERN,
  MENTION_SOURCE_LIMITS,
  RESERVED_MENTION_PREFIXES,
} from './mention-sources.js'

export interface ManifestDiagnostic {
  level: 'error' | 'warning'
  message: string
}

export interface ManifestValidationResult {
  ok: boolean
  errors: string[]
  warnings: string[]
  /** Normalised permissions (unknown ones dropped, reported in warnings). */
  permissions: NormalisedPermission[]
  /** Resolved contributions with `when` compiled + diagnostics attached.
   *  Undefined when a structural error prevented resolution. */
  contributions?: ResolvedPluginContributions
}

export interface ValidateManifestOptions {
  isWindows?: boolean
  /** Host package version, for engines.claudeReactWeb range check. */
  hostVersion: string
  /** Node major version, for engines.node range check. */
  hostNodeMajor: number
  /** Accepted manifest majors (default: 2 only — v1 retired in Phase 1g). */
  supportedManifestMajors?: number[]
  /** Back-compat single-major override (tests / a future hard cut). */
  supportedManifestMajor?: number
}

const CONTEXT_MENU_LOCATIONS = new Set([
  'message.contextMenu',
  'message.selectionContextMenu',
  'message.codeBlockContextMenu',
  'session.contextMenu',
  'git.fileContextMenu',
])
const ACTION_LOCATIONS = new Set(['chat.header', 'chat.composer', 'sidebar.footer'])
const WIDGET_LOCATIONS = new Set(['global.bottomLeft'])
const WIDGET_KINDS = new Set(['stat-grid'])
const PANEL_LOCATIONS = new Set(['chat.overlay', 'session.side'])
const V2_CONTRIBUTION_KEYS = ['panels', 'headerChips', 'sessionBadges', 'transcriptImporters', 'memorySources', 'memoryStores', 'memoryProvider', 'sessionSettings', 'settingsPages', 'contributionSources'] as const
/** V2 points that run server-side only; they do not need a client module. */
const SERVER_ONLY_V2_CONTRIBUTION_KEYS = new Set<string>(['sessionBadges', 'transcriptImporters', 'memorySources', 'memoryStores', 'memoryProvider', 'sessionSettings', 'contributionSources'])
const TRANSCRIPT_ROOT_SET = new Set<string>(TRANSCRIPT_ROOT_IDS)

/** Validate a parsed manifest object. Never throws — bad shapes produce
 *  diagnostics. `hostVersion` / `hostNodeMajor` are required because the
 *  engines check is the primary compatibility gate. */
export function validateManifest(raw: unknown, opts: ValidateManifestOptions): ManifestValidationResult {
  const errors: string[] = []
  const warnings: string[] = []
  const isWin = opts.isWindows ?? false
  const supportedMajors =
    opts.supportedManifestMajors ??
    (typeof opts.supportedManifestMajor === 'number' ? [opts.supportedManifestMajor] : [2])

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['manifest is not an object'], warnings, permissions: [] }
  }
  const m = raw as Partial<PluginManifest>

  if (typeof m.manifestVersion !== 'number' || !supportedMajors.includes(m.manifestVersion)) {
    errors.push(
      m.manifestVersion === 1 && !supportedMajors.includes(1)
        ? 'manifestVersion 1 is no longer supported: this host requires manifest v2 (in-process runtime). See docs/app-plugins/migration-v2.md and set "manifestVersion": 2.'
        : `manifestVersion must be one of ${supportedMajors.join('|')} (got ${JSON.stringify(m.manifestVersion)})`,
    )
  }
  const isV2 = m.manifestVersion === 2

  const idErr = validatePluginId(typeof m.id === 'string' ? m.id : '')
  if (idErr) errors.push(`id: ${idErr}`)

  if (!isLocalizedText(m.name)) errors.push('name is required')
  if (typeof m.version !== 'string' || !/^\d+\.\d+\.\d+/.test(m.version)) {
    errors.push('version must be a semver string (e.g. 1.0.0)')
  }

  if (m.icon !== undefined) {
    const iconErr = validateIconPath(m.icon, isWin)
    if (iconErr) errors.push(`icon: ${iconErr}`)
  }

  // engines
  const eng = m.engines
  if (!eng || typeof eng !== 'object') {
    errors.push('engines is required')
  } else {
    if (typeof eng.claudeReactWeb !== 'string') {
      errors.push('engines.claudeReactWeb range is required')
    } else if (!satisfiesRange(opts.hostVersion, eng.claudeReactWeb)) {
      errors.push(`engines.claudeReactWeb ${eng.claudeReactWeb} not satisfied by host ${opts.hostVersion}`)
    }
    if (typeof eng.node !== 'string') {
      errors.push('engines.node range is required')
    } else if (!satisfiesRange(`${opts.hostNodeMajor}.0.0`, eng.node)) {
      errors.push(`engines.node ${eng.node} not satisfied by host node ${opts.hostNodeMajor}`)
    }
    // pluginApi: required for v2 and range-checked against the host API.
    // v1 keeps the optional shape-only check.
    if (isV2) {
      if (eng.pluginApi == null) {
        errors.push('engines.pluginApi is required for manifest v2')
      } else if (typeof eng.pluginApi !== 'string') {
        errors.push('engines.pluginApi must be a string range')
      } else if (!satisfiesRange(HOST_PLUGIN_API_VERSION, eng.pluginApi)) {
        errors.push(
          `engines.pluginApi ${eng.pluginApi} not satisfied by host API ${HOST_PLUGIN_API_VERSION}`,
        )
      }
    } else if (eng.pluginApi != null && typeof eng.pluginApi !== 'string') {
      errors.push('engines.pluginApi must be a string range')
    }
  }

  // runtime entry. v1 requires a service module; v2 may be server-only,
  // client-only, or both — but never neither.
  const rt = m.runtime
  const service = rt?.service
  const client = rt?.client
  if (!rt || typeof rt !== 'object') {
    errors.push('runtime is required')
  } else {
    if (!isV2 && typeof service !== 'string') {
      errors.push('runtime.service entry is required')
    }
    if (isV2 && typeof service !== 'string' && typeof client !== 'string') {
      errors.push('runtime needs at least one of service / client')
    }
    for (const [field, entry] of [['service', service], ['client', client]] as const) {
      if (typeof entry !== 'string') continue
      const pErr = validateRelativePath(entry, { isWindows: isWin })
      if (pErr) errors.push(`runtime.${field}: ${pErr}`)
      else if (!entry.endsWith('.mjs')) errors.push(`runtime.${field} must be a pre-built .mjs module`)
    }
    if (typeof client === 'string' && !isV2) {
      errors.push('runtime.client requires manifestVersion 2')
    }
  }

  // activationEvents: only `onStartup` is consumed by the v2 runtime. Keep
  // legacy entries (e.g. `onCommand:<id>`) loading so older third-party
  // manifests do not become incompatible; surface them as warnings.
  if (m.activationEvents !== undefined) {
    if (!Array.isArray(m.activationEvents)) {
      errors.push('activationEvents must be an array')
    } else {
      for (const event of m.activationEvents) {
        if (typeof event !== 'string') {
          errors.push('activationEvents entries must be strings')
        } else if (event !== 'onStartup') {
          warnings.push(`unsupported activation event ignored: ${event}`)
        }
      }
    }
  }

  // permissions
  if (!Array.isArray(m.permissions)) {
    errors.push('permissions must be an array')
  }
  const { permissions, unknown } = normalisePermissions(Array.isArray(m.permissions) ? m.permissions : [])
  for (const u of unknown) warnings.push(`unknown permission ignored: ${u}`)

  // contributions
  const contributes = m.contributes
  if (!contributes || typeof contributes !== 'object') {
    errors.push('contributes is required')
  } else if (!isV2) {
    // v2-only points on a v1 manifest are dead weight at best — reject them
    // instead of silently resolving UI nothing will ever render.
    for (const key of V2_CONTRIBUTION_KEYS) {
      const list = (contributes as PluginContributions)[key]
      const declared = Array.isArray(list) ? list.length > 0 : list !== undefined
      if (declared) {
        errors.push(`contributes.${key} requires manifestVersion 2`)
      }
    }
  }
  if (contributes && typeof contributes === 'object' && isV2 && typeof client !== 'string') {
    for (const key of V2_CONTRIBUTION_KEYS) {
      if (SERVER_ONLY_V2_CONTRIBUTION_KEYS.has(key)) continue
      const list = (contributes as PluginContributions)[key]
      if (Array.isArray(list) && list.length > 0) {
        errors.push(`contributes.${key} requires runtime.client`)
      }
    }
  }

  // transcript importers: format + root catalog + adoption permissions.
  const declaredImporters = (contributes as PluginContributions | undefined)?.transcriptImporters
  if (Array.isArray(declaredImporters)) {
    for (const imp of declaredImporters) {
      if (!imp || typeof imp !== 'object') continue
      const id = typeof imp.id === 'string' ? imp.id : '(unknown)'
      const format = typeof imp.format === 'string' ? imp.format : ''
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(format)) {
        errors.push(`transcriptImporter '${id}' format must be a lowercase slug`)
      }
      if (!Array.isArray(imp.roots) || imp.roots.length === 0) {
        errors.push(`transcriptImporter '${id}' roots must be a non-empty array`)
      } else {
        const roots = new Set<string>()
        for (const root of imp.roots) {
          if (typeof root !== 'string' || !TRANSCRIPT_ROOT_SET.has(root)) {
            errors.push(`transcriptImporter '${id}' has unknown root ${JSON.stringify(root)}`)
          } else if (roots.has(root)) {
            errors.push(`transcriptImporter '${id}' root '${root}' is duplicated`)
          } else {
            roots.add(root)
          }
        }
      }
      if (imp.adoptOnResume !== undefined && typeof imp.adoptOnResume !== 'boolean') {
        errors.push(`transcriptImporter '${id}' adoptOnResume must be a boolean`)
      }
      if (imp.adoptOnResume === true) {
        for (const required of ['sessions.transcript.read', 'sessions.transcript.import'] as const) {
          if (!hasPermission(permissions, required)) {
            errors.push(`transcriptImporter '${id}' adoptOnResume requires permission '${required}'`)
          }
        }
      }
    }
  }

  // memory sources inject file text into every prompt: a service entry and
  // the read permission are both mandatory.
  const declaredMemory = (contributes as PluginContributions | undefined)?.memorySources
  if (Array.isArray(declaredMemory) && declaredMemory.length > 0) {
    if (typeof service !== 'string') errors.push('contributes.memorySources requires runtime.service')
    if (!hasPermission(permissions, 'memory.files.read')) {
      errors.push("contributes.memorySources requires permission 'memory.files.read'")
    }
  }

  // Read-only memory stores expose directories the host audits: a service
  // entry and the read permission are both mandatory.
  const declaredMemoryStores = (contributes as PluginContributions | undefined)?.memoryStores
  if (Array.isArray(declaredMemoryStores) && declaredMemoryStores.length > 0) {
    if (typeof service !== 'string') errors.push('contributes.memoryStores requires runtime.service')
    if (!hasPermission(permissions, 'memory.files.read')) {
      errors.push("contributes.memoryStores requires permission 'memory.files.read'")
    }
  }

  // The memory provider owns the session memory loop: a service entry and the
  // role permission are mandatory.
  const declaredMemoryProvider = (contributes as PluginContributions | undefined)?.memoryProvider
  if (declaredMemoryProvider !== undefined) {
    if (typeof service !== 'string') errors.push('contributes.memoryProvider requires runtime.service')
    if (!hasPermission(permissions, 'memory.provider')) {
      errors.push("contributes.memoryProvider requires permission 'memory.provider'")
    }
  }

  // contribution sources change what the agent sees (skills/commands/agents/
  // hooks/MCP): a service entry and the dedicated permission are mandatory.
  const declaredSourceFamilies = (contributes as PluginContributions | undefined)?.contributionSources
  if (Array.isArray(declaredSourceFamilies) && declaredSourceFamilies.length > 0) {
    if (typeof service !== 'string') errors.push('contributes.contributionSources requires runtime.service')
    if (!hasPermission(permissions, 'agent.contributions')) {
      errors.push("contributes.contributionSources requires permission 'agent.contributions'")
    }
  }

  // connectors: static connector metadata must be well formed, need a service
  // half, and declare the permission for its integration route (managed MCP
  // for 'mcp', host-managed CLI execution for 'cli').
  const declaredConnector = (contributes as PluginContributions | undefined)?.connector
  if (declaredConnector !== undefined) {
    const conn = declaredConnector as Partial<PluginConnectorContribution>
    if (!conn || typeof conn !== 'object' || Array.isArray(conn)) {
      errors.push('contributes.connector must be an object')
    } else {
      if (conn.kind !== 'mcp' && conn.kind !== 'cli') {
        errors.push("contributes.connector.kind must be 'mcp' or 'cli'")
      } else {
        const requiredPerm = conn.kind === 'mcp' ? 'mcp.register' : 'process.execute'
        if (!permissions.some((grant) => grant.permission === requiredPerm)) {
          errors.push(`contributes.connector (${conn.kind}) requires permission '${requiredPerm}'`)
        }
      }
      if (typeof service !== 'string') errors.push('contributes.connector requires runtime.service')
      if (conn.title !== undefined && !isLocalizedText(conn.title)) {
        errors.push('contributes.connector.title must be a string or language map')
      }
      if (conn.description !== undefined && !isLocalizedText(conn.description)) {
        errors.push('contributes.connector.description must be a string or language map')
      }
      if (conn.icon !== undefined) {
        const iconErr = validateIconPath(conn.icon, isWin)
        if (iconErr) errors.push(`contributes.connector.icon: ${iconErr}`)
      }
    }
  }

  // manifest size budget (defensive — installer also checks the file).
  const serialized = utf8ByteLength(JSON.stringify(raw))
  if (serialized > LIMITS.manifestBytes) {
    errors.push(`manifest exceeds ${LIMITS.manifestBytes} bytes`)
  }

  if (errors.length > 0) {
    // Even on a compatibility (engines) failure, resolve contributions so
    // the management UI can show what the plugin WOULD contribute. Structural
    // errors (bad shape) still skip resolution — there's nothing to resolve.
    const contribResult = resolvePluginContributions(
      typeof m.id === 'string' ? m.id : '',
      (contributes ?? {}) as PluginContributions,
      isWin,
    )
    for (const d of contribResult.diagnostics) warnings.push(d)
    return { ok: false, errors, warnings, permissions, contributions: packageContributions(contribResult) }
  }

  // Resolve contributions (only when structurally valid).
  const contribResult = resolvePluginContributions(
    typeof m.id === 'string' ? m.id : '',
    contributes as PluginContributions,
    isWin,
  )
  for (const d of contribResult.diagnostics) warnings.push(d)

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    permissions,
    contributions: packageContributions(contribResult),
  }
}

function packageContributions(c: ContributionResolution): ResolvedPluginContributions {
  return {
    commands: c.commands,
    contextMenus: c.contextMenus,
    actions: c.actions,
    configuration: c.configuration,
    statusIndicators: c.statusIndicators,
    widgets: c.widgets,
    mentionSources: c.mentionSources,
    panels: c.panels,
    headerChips: c.headerChips,
    sessionBadges: c.sessionBadges,
    transcriptImporters: c.transcriptImporters,
    memorySources: c.memorySources,
    memoryStores: c.memoryStores,
    sessionSettings: c.sessionSettings,
    settingsPages: c.settingsPages,
    toolServers: c.toolServers,
    contributionSources: c.contributionSources,
    ...(c.connector !== undefined ? { connector: c.connector } : {}),
    ...(c.memoryProvider !== undefined ? { memoryProvider: c.memoryProvider } : {}),
    diagnostics: c.diagnostics,
  }
}

// ── Contribution resolution ──────────────────────────────────────────

interface ContributionResolution {
  commands: PluginCommandContribution[]
  contextMenus: PluginContextMenuContribution[]
  actions: PluginActionContribution[]
  configuration: { properties: PluginConfigurationProperty[] }
  statusIndicators: PluginStatusIndicatorContribution[]
  widgets: PluginWidgetContribution[]
  mentionSources: PluginMentionSourceContribution[]
  panels: PluginPanelContribution[]
  headerChips: PluginHeaderChipContribution[]
  sessionBadges: PluginSessionBadgeContribution[]
  transcriptImporters: PluginTranscriptImporterContribution[]
  memorySources: PluginMemorySourceContribution[]
  memoryStores: PluginMemoryStoreContribution[]
  memoryProvider?: PluginMemoryProviderContribution
  sessionSettings: PluginSessionSettingsContribution[]
  settingsPages: PluginSettingsPageContribution[]
  toolServers: PluginToolServerContribution[]
  contributionSources: PluginContributionSourceContribution[]
  connector?: PluginConnectorContribution
  diagnostics: string[]
}

/** Shared validation for manifest icon paths (top-level `icon`, connector
 *  icon, session-badge icon): a string relative to the plugin dir. */
function validateIconPath(value: unknown, isWin: boolean): string | null {
  return typeof value !== 'string'
    ? 'icon must be a string'
    : validateRelativePath(value, { isWindows: isWin })
}

/** Local id used by v2 points (`git`) — slug-shaped, no separator tricks. */
function isLocalContributionId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id) && !id.includes('..')
}

export function resolvePluginContributions(pluginId: string, c: PluginContributions, isWin = false): ContributionResolution {
  const diagnostics: string[] = []
  const commands: PluginCommandContribution[] = []
  const contextMenus: PluginContextMenuContribution[] = []
  const actions: PluginActionContribution[] = []
  const statusIndicators: PluginStatusIndicatorContribution[] = []
  const widgets: PluginWidgetContribution[] = []
  const mentionSources: PluginMentionSourceContribution[] = []
  const panels: PluginPanelContribution[] = []
  const headerChips: PluginHeaderChipContribution[] = []
  const sessionBadges: PluginSessionBadgeContribution[] = []
  const transcriptImporters: PluginTranscriptImporterContribution[] = []
  const memorySources: PluginMemorySourceContribution[] = []
  const memoryStores: PluginMemoryStoreContribution[] = []
  const settingsPages: PluginSettingsPageContribution[] = []
  const toolServers: PluginToolServerContribution[] = []
  const contributionSources: PluginContributionSourceContribution[] = []
  let connector: PluginConnectorContribution | undefined
  let memoryProvider: PluginMemoryProviderContribution | undefined
  const sessionSettings: PluginSessionSettingsContribution[] = []
  const panelLocalIds = new Set<string>()

  const seenIds = new Set<string>()
  const seenToolServerIds = new Set<string>()
  const seenContributionSourceIds = new Set<string>()
  const requirePrefix = (id: string, kind: string): boolean => {
    if (typeof id !== 'string' || id.length === 0) {
      diagnostics.push(`${kind} id is required`)
      return false
    }
    if (!id.startsWith(`${pluginId}.`)) {
      diagnostics.push(`${kind} id '${id}' must be prefixed by plugin id '${pluginId}'`)
      return false
    }
    if (seenIds.has(id)) {
      diagnostics.push(`${kind} id '${id}' is duplicated`)
      return false
    }
    seenIds.add(id)
    return true
  }
  // A user-visible label may be a plain string or a language map. Both shapes
  // pass through the same predicate, and every language variant is measured
  // against the field's budget independently — a plugin cannot hide oversized
  // text in a language the host happens to skip today.
  const checkLabel = (value: unknown, requiredMessage: string, max?: number): boolean => {
    if (!isLocalizedText(value)) {
      diagnostics.push(requiredMessage)
      return false
    }
    if (max != null) {
      for (const s of localizedTextStrings(value)) {
        if (s.length > max) {
          diagnostics.push(`${requiredMessage.replace(/ is required$/, '')} exceeds ${max} characters`)
          return false
        }
      }
    }
    return true
  }

  /** Clamp every language variant to the field budget, keeping the shape. */
  const clampLabel = (value: LocalizedText, max: number): LocalizedText =>
    typeof value === 'string'
      ? value.slice(0, max)
      : Object.fromEntries(Object.entries(value).map(([tag, v]) => [tag, v?.slice(0, max)]))

  const checkWhen = (when: string | undefined, kind: string): boolean => {
    if (when == null || when.trim() === '') return true
    const compiled = compileWhen(when)
    if (!compiled) {
      diagnostics.push(`${kind} has malformed 'when' clause: ${when}`)
      return false
    }
    return true
  }

  for (const cmd of c.commands ?? []) {
    if (!requirePrefix(cmd.id, 'command')) continue
    if (!checkLabel(cmd.title, `command '${cmd.id}' title is required`)) continue
    if (!checkWhen(cmd.when, `command '${cmd.id}'`)) continue
    commands.push(cmd)
  }

  for (const menu of c.contextMenus ?? []) {
    if (!requirePrefix(menu.id, 'contextMenu')) continue
    if (!CONTEXT_MENU_LOCATIONS.has(menu.location)) {
      diagnostics.push(`contextMenu '${menu.id}' has unknown location '${menu.location}'`)
      continue
    }
    if (typeof menu.commandId !== 'string' || !menu.commandId.startsWith(`${pluginId}.`)) {
      diagnostics.push(`contextMenu '${menu.id}' commandId must reference a plugin command`)
      continue
    }
    if (!checkWhen(menu.when, `contextMenu '${menu.id}'`)) continue
    contextMenus.push(menu)
  }

  for (const act of c.actions ?? []) {
    if (!requirePrefix(act.id, 'action')) continue
    if (!ACTION_LOCATIONS.has(act.location)) {
      diagnostics.push(`action '${act.id}' has unknown location '${act.location}'`)
      continue
    }
    if (typeof act.commandId !== 'string' || !act.commandId.startsWith(`${pluginId}.`)) {
      diagnostics.push(`action '${act.id}' commandId must reference a plugin command`)
      continue
    }
    if (!checkWhen(act.when, `action '${act.id}'`)) continue
    actions.push(act)
  }

  let configurationProps: PluginConfigurationProperty[] = []
  if (c.configuration?.properties && Array.isArray(c.configuration.properties)) {
    const seenKeys = new Set<string>()
    configurationProps = c.configuration.properties.filter((prop) => {
      if (typeof prop.key !== 'string' || !prop.key.startsWith(`${pluginId}.`)) {
        diagnostics.push(`configuration key must be prefixed by plugin id '${pluginId}'`)
        return false
      }
      if (seenKeys.has(prop.key)) {
        diagnostics.push(`configuration key '${prop.key}' is duplicated`)
        return false
      }
      seenKeys.add(prop.key)
      // Labels are optional on a property, but a present one must be well
      // formed in every language it declares.
      if (prop.title !== undefined && !isLocalizedText(prop.title)) {
        diagnostics.push(`configuration '${prop.key}' title must be a string or language map`)
        return false
      }
      if (prop.description !== undefined && !isLocalizedText(prop.description)) {
        diagnostics.push(`configuration '${prop.key}' description must be a string or language map`)
        return false
      }
      if (prop.default !== undefined) {
        const verr = validateConfigValue(prop, prop.default)
        if (verr) diagnostics.push(`configuration default for '${prop.key}' invalid: ${verr.message}`)
      }
      return true
    })
  }

  // Status indicators (declarative UI override — image + when).
  for (const ind of c.statusIndicators ?? []) {
    if (!requirePrefix(ind.id, 'statusIndicator')) continue
    if (typeof ind.asset !== 'string' || ind.asset.length === 0) {
      diagnostics.push(`statusIndicator '${ind.id}' asset is required`)
      continue
    }
    const aErr = validateRelativePath(ind.asset, { isWindows: isWin })
    if (aErr) {
      diagnostics.push(`statusIndicator '${ind.id}' asset: ${aErr}`)
      continue
    }
    if (!checkWhen(ind.when, `statusIndicator '${ind.id}'`)) continue
    statusIndicators.push(ind)
  }

  for (const w of c.widgets ?? []) {
    if (!requirePrefix(w.id, 'widget')) continue
    if (!WIDGET_LOCATIONS.has(w.location)) {
      diagnostics.push(`widget '${w.id}' has unknown location '${w.location}'`)
      continue
    }
    if (!WIDGET_KINDS.has(w.kind)) {
      diagnostics.push(`widget '${w.id}' has unknown kind '${w.kind}'`)
      continue
    }
    if (!checkWhen(w.when, `widget '${w.id}'`)) continue
    widgets.push(w)
  }

  // Mention sources (phase 5.3): a prefix the plugin claims plus the title it
  // shows. Command ids are NOT referenced — the host calls the two fixed RPC
  // methods (mentions.candidates / mentions.resolve) and passes the source id.
  const seenPrefixes = new Set<string>()
  for (const src of c.mentionSources ?? []) {
    if (!requirePrefix(src.id, 'mentionSource')) continue
    if (!isValidMentionPrefix(src.prefix)) {
      diagnostics.push(
        `mentionSource '${src.id}' has an invalid prefix '${String(src.prefix)}' ` +
          `(expected ${MENTION_PREFIX_PATTERN.source}, reserved: ${RESERVED_MENTION_PREFIXES.join(', ')})`,
      )
      continue
    }
    if (seenPrefixes.has(src.prefix)) {
      diagnostics.push(`mentionSource prefix '${src.prefix}' is declared twice`)
      continue
    }
    if (!checkLabel(src.title, `mentionSource '${src.id}' title is required`)) continue
    if (!checkWhen(src.when, `mentionSource '${src.id}'`)) continue
    seenPrefixes.add(src.prefix)
    mentionSources.push({ ...src, title: clampLabel(src.title, MENTION_SOURCE_LIMITS.sourceTitleMax) })
  }

  // v2 points. Ids are local (`git`) and qualified here so the host registry
  // keeps the v1 uniqueness convention (`<pluginId>.<id>`). Dedup is per
  // point kind: a panel and its chip are both naturally called `git`, and
  // consumers key by (kind, id), so they must not collide with each other.
  const qualify = (localId: string): string => `${pluginId}.${localId}`
  const seenPanelIds = new Set<string>()
  const seenChipIds = new Set<string>()
  const seenImporterIds = new Set<string>()
  const seenPageIds = new Set<string>()
  for (const panel of c.panels ?? []) {
    if (!isLocalContributionId(panel.id)) {
      diagnostics.push(`panel id must be a lowercase slug (got ${JSON.stringify(panel.id)})`)
      continue
    }
    if (seenPanelIds.has(panel.id)) {
      diagnostics.push(`panel id '${panel.id}' is duplicated`)
      continue
    }
    if (!checkLabel(panel.title, `panel '${panel.id}' title is required`)) continue
    if (panel.location != null && !PANEL_LOCATIONS.has(panel.location)) {
      diagnostics.push(`panel '${panel.id}' has unknown location '${panel.location}'`)
      continue
    }
    if (!checkWhen(panel.when, `panel '${panel.id}'`)) continue
    seenPanelIds.add(panel.id)
    panelLocalIds.add(panel.id)
    panels.push({ ...panel, id: qualify(panel.id) })
  }

  for (const chip of c.headerChips ?? []) {
    if (!isLocalContributionId(chip.id)) {
      diagnostics.push(`headerChip id must be a lowercase slug (got ${JSON.stringify(chip.id)})`)
      continue
    }
    if (seenChipIds.has(chip.id)) {
      diagnostics.push(`headerChip id '${chip.id}' is duplicated`)
      continue
    }
    if (!checkLabel(chip.title, `headerChip '${chip.id}' title is required`)) continue
    if (typeof chip.panelId !== 'string' || !panelLocalIds.has(chip.panelId)) {
      diagnostics.push(`headerChip '${chip.id}' panelId must reference a panel declared by this plugin`)
      continue
    }
    if (!checkWhen(chip.when, `headerChip '${chip.id}'`)) continue
    seenChipIds.add(chip.id)
    headerChips.push({ ...chip, id: qualify(chip.id) })
  }

  const seenBadgeIds = new Set<string>()
  for (const badge of c.sessionBadges ?? []) {
    if (!isLocalContributionId(badge.id)) {
      diagnostics.push(`sessionBadge id must be a lowercase slug (got ${JSON.stringify(badge.id)})`)
      continue
    }
    if (seenBadgeIds.has(badge.id)) {
      diagnostics.push(`sessionBadge id '${badge.id}' is duplicated`)
      continue
    }
    if (!checkLabel(badge.title, `sessionBadge '${badge.id}' title is required`)) continue
    if (badge.icon !== undefined) {
      const iconErr = validateIconPath(badge.icon, isWin)
      if (iconErr) {
        diagnostics.push(`sessionBadge '${badge.id}' icon: ${iconErr}`)
        continue
      }
    }
    if (badge.order !== undefined && (typeof badge.order !== 'number' || !Number.isFinite(badge.order))) {
      diagnostics.push(`sessionBadge '${badge.id}' order must be a finite number`)
      continue
    }
    seenBadgeIds.add(badge.id)
    sessionBadges.push({
      id: qualify(badge.id),
      title: badge.title,
      ...(badge.icon !== undefined ? { icon: badge.icon } : {}),
      ...(badge.order !== undefined ? { order: badge.order } : {}),
    })
  }

  for (const imp of c.transcriptImporters ?? []) {
    if (!isLocalContributionId(imp.id)) {
      diagnostics.push(`transcriptImporter id must be a lowercase slug (got ${JSON.stringify(imp.id)})`)
      continue
    }
    if (seenImporterIds.has(imp.id)) {
      diagnostics.push(`transcriptImporter id '${imp.id}' is duplicated`)
      continue
    }
    if (!checkLabel(imp.title, `transcriptImporter '${imp.id}' title is required`)) continue
    const format = typeof imp.format === 'string' ? imp.format : ''
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(format)) {
      diagnostics.push(`transcriptImporter '${imp.id}' format must be a lowercase slug`)
      continue
    }
    const roots = Array.isArray(imp.roots)
      ? imp.roots.filter((root): root is typeof TRANSCRIPT_ROOT_IDS[number] =>
          typeof root === 'string' && TRANSCRIPT_ROOT_SET.has(root))
      : []
    if (roots.length === 0) {
      diagnostics.push(`transcriptImporter '${imp.id}' needs at least one known root`)
      continue
    }
    if (!checkWhen(imp.when, `transcriptImporter '${imp.id}'`)) continue
    seenImporterIds.add(imp.id)
    transcriptImporters.push({
      ...imp,
      id: qualify(imp.id),
      format,
      roots: Array.from(new Set(roots)),
      ...(imp.adoptOnResume === true ? { adoptOnResume: true } : {}),
    })
  }

  const seenMemoryIds = new Set<string>()
  const seenMemoryStoreIds = new Set<string>()
  for (const source of c.memorySources ?? []) {
    if (!isLocalContributionId(source.id)) {
      diagnostics.push(`memorySource id must be a lowercase slug (got ${JSON.stringify(source.id)})`)
      continue
    }
    if (seenMemoryIds.has(source.id)) {
      diagnostics.push(`memorySource id '${source.id}' is duplicated`)
      continue
    }
    if (!checkLabel(source.title, `memorySource '${source.id}' title is required`)) continue
    seenMemoryIds.add(source.id)
    memorySources.push({
      id: qualify(source.id),
      title: source.title,
      ...(source.description !== undefined ? { description: source.description } : {}),
    })
  }

  for (const store of c.memoryStores ?? []) {
    if (!isLocalContributionId(store.id)) {
      diagnostics.push(`memoryStore id must be a lowercase slug (got ${JSON.stringify(store.id)})`)
      continue
    }
    if (seenMemoryStoreIds.has(store.id)) {
      diagnostics.push(`memoryStore id '${store.id}' is duplicated`)
      continue
    }
    if (!checkLabel(store.title, `memoryStore '${store.id}' title is required`)) continue
    seenMemoryStoreIds.add(store.id)
    memoryStores.push({
      id: qualify(store.id),
      title: store.title,
      ...(store.description !== undefined ? { description: store.description } : {}),
    })
  }

  for (const page of c.settingsPages ?? []) {
    if (!isLocalContributionId(page.id)) {
      diagnostics.push(`settingsPage id must be a lowercase slug (got ${JSON.stringify(page.id)})`)
      continue
    }
    if (seenPageIds.has(page.id)) {
      diagnostics.push(`settingsPage id '${page.id}' is duplicated`)
      continue
    }
    if (!checkLabel(page.title, `settingsPage '${page.id}' title is required`)) continue
    seenPageIds.add(page.id)
    settingsPages.push({ ...page, id: qualify(page.id) })
  }

  for (const server of c.toolServers ?? []) {
    if (typeof server.id !== 'string' || !/^[a-z][a-z0-9._-]{1,63}$/.test(server.id)) {
      diagnostics.push(`toolServer id must match ^[a-z][a-z0-9._-]{1,63}$ (got ${JSON.stringify(server.id)})`)
      continue
    }
    if (seenToolServerIds.has(server.id)) {
      diagnostics.push(`toolServer id '${server.id}' is duplicated`)
      continue
    }
    if (!checkLabel(server.title, `toolServer '${server.id}' title is required`)) continue
    if (typeof server.defaultEnabled !== 'boolean' || typeof server.requiresCwd !== 'boolean') {
      diagnostics.push(`toolServer '${server.id}' must declare boolean defaultEnabled and requiresCwd`)
      continue
    }
    seenToolServerIds.add(server.id)
    toolServers.push({
      id: server.id,
      title: server.title,
      description: server.description,
      defaultEnabled: server.defaultEnabled,
      requiresCwd: server.requiresCwd,
    })
  }

  for (const source of c.contributionSources ?? []) {
    if (!isLocalContributionId(source.id)) {
      diagnostics.push(`contributionSource id must be a lowercase slug (got ${JSON.stringify(source.id)})`)
      continue
    }
    if (seenContributionSourceIds.has(source.id)) {
      diagnostics.push(`contributionSource id '${source.id}' is duplicated`)
      continue
    }
    if (!checkLabel(source.title, `contributionSource '${source.id}' title is required`)) continue
    if (!Array.isArray(source.kinds) || source.kinds.length === 0) {
      diagnostics.push(`contributionSource '${source.id}' kinds must be a non-empty array`)
      continue
    }
    const kinds: ContributionKind[] = []
    let badKind = false
    for (const kind of source.kinds) {
      if (!ALL_CONTRIBUTION_KINDS.includes(kind as ContributionKind)) {
        diagnostics.push(`contributionSource '${source.id}' has unknown kind ${JSON.stringify(kind)}`)
        badKind = true
        break
      }
      if (!kinds.includes(kind as ContributionKind)) kinds.push(kind as ContributionKind)
    }
    if (badKind) continue
    if (source.priority !== undefined && (!Number.isFinite(source.priority) || source.priority < 0)) {
      diagnostics.push(`contributionSource '${source.id}' priority must be a non-negative number`)
      continue
    }
    seenContributionSourceIds.add(source.id)
    contributionSources.push({
      id: qualify(source.id),
      title: source.title,
      ...(source.description !== undefined ? { description: source.description } : {}),
      kinds,
      ...(source.priority !== undefined ? { priority: source.priority } : {}),
    })
  }

  const rawConnector = c.connector as Partial<PluginConnectorContribution> | undefined
  if (rawConnector !== undefined) {
    if (!rawConnector || typeof rawConnector !== 'object' || Array.isArray(rawConnector)) {
      diagnostics.push('connector must be an object')
    } else if (rawConnector.kind !== 'mcp' && rawConnector.kind !== 'cli') {
      diagnostics.push(`connector kind must be 'mcp' or 'cli' (got ${JSON.stringify(rawConnector.kind)})`)
    } else if (
      rawConnector.icon !== undefined &&
      (typeof rawConnector.icon !== 'string' || validateRelativePath(rawConnector.icon, { isWindows: isWin }) !== null)
    ) {
      diagnostics.push('connector icon must be a valid relative path')
    } else if (
      (rawConnector.title !== undefined && !checkLabel(rawConnector.title, 'connector title must be a string or language map')) ||
      (rawConnector.description !== undefined && !checkLabel(rawConnector.description, 'connector description must be a string or language map'))
    ) {
      // checkLabel already recorded the diagnostic.
    } else {
      connector = {
        kind: rawConnector.kind,
        ...(rawConnector.title !== undefined ? { title: rawConnector.title } : {}),
        ...(rawConnector.description !== undefined ? { description: rawConnector.description } : {}),
        ...(rawConnector.icon !== undefined ? { icon: rawConnector.icon } : {}),
      }
    }
  }

  const rawMemoryProvider = c.memoryProvider as Partial<PluginMemoryProviderContribution> | undefined
  if (rawMemoryProvider !== undefined) {
    if (!rawMemoryProvider || typeof rawMemoryProvider !== 'object' || Array.isArray(rawMemoryProvider)) {
      diagnostics.push('memoryProvider must be an object')
    } else if (!isLocalContributionId(rawMemoryProvider.id)) {
      diagnostics.push(`memoryProvider id must be a lowercase slug (got ${JSON.stringify(rawMemoryProvider.id)})`)
    } else if (!checkLabel(rawMemoryProvider.title, 'memoryProvider title is required')) {
      // checkLabel recorded the diagnostic.
    } else if (
      rawMemoryProvider.description !== undefined &&
      !checkLabel(rawMemoryProvider.description, 'memoryProvider description must be a string or language map')
    ) {
      // checkLabel recorded the diagnostic.
    } else if (
      rawMemoryProvider.priority !== undefined &&
      (typeof rawMemoryProvider.priority !== 'number' || !Number.isFinite(rawMemoryProvider.priority) || rawMemoryProvider.priority < 0)
    ) {
      diagnostics.push('memoryProvider priority must be a non-negative number')
    } else {
      memoryProvider = {
        id: qualify(rawMemoryProvider.id),
        title: rawMemoryProvider.title!,
        ...(rawMemoryProvider.description !== undefined ? { description: rawMemoryProvider.description } : {}),
        ...(rawMemoryProvider.priority !== undefined ? { priority: rawMemoryProvider.priority } : {}),
      }
    }
  }

  if (c.sessionSettings !== undefined && !Array.isArray(c.sessionSettings)) {
    diagnostics.push('sessionSettings must be an array')
  }
  const seenSessionSettingsIds = new Set<string>()
  for (const section of Array.isArray(c.sessionSettings) ? c.sessionSettings : []) {
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      diagnostics.push('sessionSettings entry must be an object')
      continue
    }
    if (!isLocalContributionId(section.id)) {
      diagnostics.push(`sessionSettings id must be a lowercase slug (got ${JSON.stringify(section.id)})`)
      continue
    }
    if (seenSessionSettingsIds.has(section.id)) {
      diagnostics.push(`sessionSettings id '${section.id}' is duplicated`)
      continue
    }
    if (!checkLabel(section.title, `sessionSettings '${section.id}' title is required`)) continue
    if (
      section.description !== undefined &&
      !checkLabel(section.description, `sessionSettings '${section.id}' description must be a string or language map`)
    ) {
      continue
    }
    if (section.location !== undefined && section.location !== 'settings' && section.location !== 'panel') {
      diagnostics.push(`sessionSettings '${section.id}' location must be 'settings' or 'panel'`)
      continue
    }
    if (!Array.isArray(section.properties)) {
      diagnostics.push(`sessionSettings '${section.id}' properties must be an array`)
      continue
    }
    const properties: PluginSessionSettingsProperty[] = []
    const seenKeys = new Set<string>()
    for (const prop of section.properties) {
      if (!prop || typeof prop !== 'object' || Array.isArray(prop)) {
        diagnostics.push(`sessionSettings '${section.id}' property must be an object`)
        continue
      }
      const p = prop as Partial<PluginSessionSettingsProperty>
      if (typeof p.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(p.key)) {
        diagnostics.push(`sessionSettings '${section.id}' property key must be a slug`)
        continue
      }
      const key = p.key
      if (seenKeys.has(key)) {
        diagnostics.push(`sessionSettings '${section.id}' property '${key}' is duplicated`)
        continue
      }
      if (p.type !== 'boolean' && p.type !== 'string' && p.type !== 'enum') {
        diagnostics.push(`sessionSettings '${section.id}' property '${key}' has unknown type ${JSON.stringify(p.type)}`)
        continue
      }
      if (!checkLabel(p.title, `sessionSettings '${section.id}' property '${key}' title is required`)) continue
      if (p.description !== undefined && !checkLabel(p.description, `sessionSettings '${section.id}' property '${key}' description must be a string or language map`)) continue
      if (p.placeholder !== undefined && !checkLabel(p.placeholder, `sessionSettings '${section.id}' property '${key}' placeholder must be a string or language map`)) continue
      let enumValues: string[] | undefined
      if (p.type === 'enum') {
        const rawEnum = p.enum
        if (
          !Array.isArray(rawEnum) ||
          rawEnum.length === 0 ||
          rawEnum.some((value) => typeof value !== 'string' || value.length === 0) ||
          new Set(rawEnum).size !== rawEnum.length
        ) {
          diagnostics.push(`sessionSettings '${section.id}' property '${key}' enum must be a non-empty array of unique strings`)
          continue
        }
        enumValues = [...rawEnum]
      }
      if (p.default !== undefined) {
        if (p.type === 'boolean' ? typeof p.default !== 'boolean' : typeof p.default !== 'string') {
          diagnostics.push(`sessionSettings '${section.id}' property '${key}' default does not match type '${p.type}'`)
          continue
        }
        if (p.type === 'enum' && !enumValues!.includes(p.default as string)) {
          diagnostics.push(`sessionSettings '${section.id}' property '${key}' default is not one of its enum values`)
          continue
        }
      }
      seenKeys.add(key)
      properties.push({
        key,
        type: p.type,
        title: p.title!,
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.placeholder !== undefined ? { placeholder: p.placeholder } : {}),
        ...(p.default !== undefined ? { default: p.default } : {}),
        ...(enumValues !== undefined ? { enum: enumValues } : {}),
      })
    }
    seenSessionSettingsIds.add(section.id)
    sessionSettings.push({
      id: qualify(section.id),
      title: section.title,
      ...(section.description !== undefined ? { description: section.description } : {}),
      ...(section.location !== undefined ? { location: section.location } : {}),
      properties,
    })
  }

  return {
    commands,
    contextMenus,
    actions,
    configuration: { properties: configurationProps },
    statusIndicators,
    widgets,
    mentionSources,
    panels,
    headerChips,
    sessionBadges,
    transcriptImporters,
    memorySources,
    memoryStores,
    sessionSettings,
    settingsPages,
    toolServers,
    contributionSources,
    ...(connector !== undefined ? { connector } : {}),
    ...(memoryProvider !== undefined ? { memoryProvider } : {}),
    diagnostics,
  }
}
