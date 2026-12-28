// First-party in-process MCP server `plugin-dev-tools`: gives a session the
// authoring docs, manifest/runtime validation, an approval-gated local
// dev-linked install and runtime status for App Plugins.
//
// The `/create-plugin` session uses these tools to go from a description to a
// running plugin:
//   plugin_dev_docs    → list/read the bundled docs/plugin-api corpus
//   plugin_dev_validate→ validate crw-plugin.json + runtime files (no exec)
//   plugin_dev_install → validate, ask the user via the host approval dialog,
//                        install as a dev link, optionally enable
//   plugin_dev_status  → runtime state / lastError for iterating
//
// Installed plugin code runs in-process with host trust (trust model B).
// Installation is gated by BOTH the normal tool permission prompt and an
// explicit host approval dialog that lists the declared permissions; a
// non-interactive session (approval unavailable) is refused.

import { promises as fs } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { z } from 'zod'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import type { PluginManifest } from '../../shared/app-plugins/manifest.js'
import { isPathInside } from '../../shared/app-plugins/path-security.js'
import { loadManifest } from '../app-plugins/manifest-loader.js'
import type { AppPluginManager } from '../app-plugins/app-plugin-manager.js'
import type { PluginApprovalRequest } from '../../shared/app-plugins/plugin-approval.js'
import type { NormalisedPermission } from '../../shared/app-plugins/permissions.js'
import type { AppPluginClientInfo } from '../../shared/app-plugins/runtime-state.js'
import type { SessionManager } from '../session-manager.js'
import { registerHostBuiltinToolServer } from '../tool-servers/builtin-servers.js'
import type { ToolServerRegistry } from '../tool-servers/registry.js'
import { guard, json, ok } from './call-result.js'
import {
  listPluginDocs,
  readPluginDoc,
  resolvePluginDocsLocation,
  type PluginDocEntry,
  type PluginDocsLocation,
} from './plugin-dev-docs.js'
import { pluginTool } from './plugin-tool.js'
import type { HostBuiltinToolServer } from './types.js'

export const PLUGIN_DEV_TOOLS_SERVER_NAME = 'plugin-dev-tools'

/** Bare tool names exempt from the permission-broker prompt via readOnlyHint. */
export const PLUGIN_DEV_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'plugin_dev_docs',
  'plugin_dev_validate',
  'plugin_dev_status',
])

export interface PluginDevRuntimeEntry {
  path: string
  exists: boolean
}

export interface PluginDevContributionsSummary {
  toolServers: string[]
  commands: string[]
  panels: string[]
  settingsPages: string[]
}

export interface PluginDevValidationReport {
  ok: boolean
  dir?: string
  id?: string
  name?: string
  version?: string
  permissions: NormalisedPermission[]
  contributions?: PluginDevContributionsSummary
  runtime: {
    service?: PluginDevRuntimeEntry
    client?: PluginDevRuntimeEntry
  }
  errors: string[]
  warnings: string[]
}

export interface PluginDevInstallOutcome {
  id: string
  version: string
  permissionRequired: boolean
  enabled: boolean
  runtimeState?: string
  lastError?: string
  enableError?: string
  sourceMode?: string
}

export interface PluginDevStatusEntry {
  id: string
  name: string
  version: string
  enabled: boolean
  runtimeState: string
  lastError?: string
  sourceMode: string
  permissionRequired: boolean
  declaredPermissions: NormalisedPermission[]
  toolServers: string[]
  commands: string[]
}

export interface PluginDevToolsHost {
  listDocs(): Promise<{ docs: PluginDocEntry[] }>
  readDoc(topic: string): Promise<{ id: string; content: string; truncated: boolean }>
  validate(path: string, cwd: string | null): Promise<PluginDevValidationReport>
  install(dir: string, options: { enable: boolean }): Promise<PluginDevInstallOutcome>
  status(id?: string): Promise<PluginDevStatusEntry[]>
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function requireCwd(cwd: string | null): string {
  if (!cwd) throw new Error('Plugin development tools require a session with a workspace directory')
  return cwd
}

function displayName(name: LocalizedText | undefined, fallback: string): string {
  if (typeof name === 'string') return name
  if (name && typeof name === 'object') {
    for (const key of ['en', 'zh']) {
      const value = name[key]
      if (typeof value === 'string' && value.trim()) return value
    }
    for (const value of Object.values(name)) {
      if (typeof value === 'string' && value.trim()) return value
    }
  }
  return fallback
}

function idsOf(items: unknown): string[] {
  if (!Array.isArray(items)) return []
  return items
    .map((item) => (item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string')
}

function summariseContributions(manifest: Partial<PluginManifest> | undefined): PluginDevContributionsSummary {
  const c = manifest?.contributes as Record<string, unknown> | undefined
  return {
    toolServers: idsOf(c?.toolServers),
    commands: idsOf(c?.commands),
    panels: idsOf(c?.panels),
    settingsPages: idsOf(c?.settingsPages),
  }
}

function summarisePermissionParams(params: NormalisedPermission['params']): string {
  if (!params || typeof params !== 'object') return ''
  const entries = Object.entries(params as Record<string, unknown>).filter(
    ([, value]) => value !== undefined && value !== null,
  )
  if (entries.length === 0) return ''
  return entries
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
    .join('; ')
}

function permissionsText(permissions: NormalisedPermission[]): string {
  if (permissions.length === 0) return 'none'
  return permissions
    .map((p) => {
      const detail = summarisePermissionParams(p.params)
      return detail ? `${p.permission} (${detail})` : p.permission
    })
    .join(', ')
}

export function buildInstallApprovalRequest(report: PluginDevValidationReport): PluginApprovalRequest {
  const id = report.id ?? 'plugin'
  const label = report.name ? `${report.name} (${id})` : id
  const version = report.version ? ` v${report.version}` : ''
  const permissions = permissionsText(report.permissions)
  return {
    title: {
      en: `Install plugin "${label}"${version}?`,
      zh: `安装插件“${label}”${version}？`,
    },
    detail: {
      en: `Directory: ${report.dir ?? '(unknown)'}\nDeclared permissions: ${permissions}`,
      zh: `目录：${report.dir ?? '（未知）'}\n声明的权限：${permissions}`,
    },
    warning: {
      en: 'Plugin code runs inside this app process with your user permissions. Only install plugins you trust.',
      zh: '插件代码会在本应用进程内以你的用户权限运行。请只安装你信任的插件。',
    },
    subject: {
      name: label,
      detail: `${id}${version}${report.dir ? ` · ${report.dir}` : ''}`,
    },
    remember: false,
  }
}

export function buildPluginDevTools(host: PluginDevToolsHost): HostBuiltinToolServer['tools'] {
  const readOnly = { readOnlyHint: true }

  return [
    pluginTool(
      'plugin_dev_docs',
      'List or read the bundled App Plugin authoring docs. Call without a topic to list available doc ids, then read `zero-dependency` and `readme` first; the other docs use unpublished `@claude-react-web/plugin-api` import examples to be translated to the dependency-free contract.',
      {
        topic: z
          .string()
          .optional()
          .describe('Doc id from the list (e.g. "readme", "manifest", "tool-provider", "client-ui", "panel-ui", "testing", "schema"). Omit to list available docs.'),
      },
      async (args) =>
        guard(async () => {
          if (!args.topic) return json(await host.listDocs())
          const doc = await host.readDoc(args.topic)
          return ok(doc.truncated ? `${doc.content}\n\n[truncated]` : doc.content)
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'plugin_dev_validate',
      'Validate a local App Plugin directory inside the session workspace: checks crw-plugin.json against the running host version and verifies the runtime entry files exist inside the directory. Never executes plugin code.',
      {
        path: z.string().describe('Plugin directory path, relative to the session workspace (for example ".crw-plugins/my-plugin").'),
      },
      async (args, ctx) =>
        guard(async () => {
          const cwd = requireCwd(ctx.cwd)
          return json(await host.validate(args.path, cwd))
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'plugin_dev_install',
      'Validate a local App Plugin directory from the session workspace, ask the user to approve installation, install it as a dev-linked plugin, and optionally enable it. Returns runtime state; stop when the user does not approve.',
      {
        path: z.string().describe('Plugin directory path, relative to the session workspace (for example ".crw-plugins/my-plugin").'),
        enable: z.boolean().optional().describe('Enable the plugin after installing. Default: true.'),
      },
      async (args, ctx) =>
        guard(async () => {
          const cwd = requireCwd(ctx.cwd)
          const report = await host.validate(args.path, cwd)
          if (!report.ok || !report.dir) return json(report)
          const decision = await ctx.dialogs.approve(buildInstallApprovalRequest(report), { signal: ctx.signal })
          if (decision.outcome !== 'approved') {
            return json({
              ok: false,
              approved: false,
              outcome: decision.outcome,
              message: 'Installation was not approved; nothing was installed or enabled.',
            })
          }
          const outcome = await host.install(report.dir, { enable: args.enable !== false })
          return json({ ok: true, approved: true, ...outcome })
        }),
    ),
    pluginTool(
      'plugin_dev_status',
      'Inspect installed App Plugin runtime state (defaults to dev-linked plugins; pass id for any plugin), including active tool servers, declared permissions and the last activation error.',
      {
        id: z.string().optional().describe('Plugin id. Omit to list dev-linked plugins.'),
      },
      async (args) =>
        guard(async () => json({ plugins: await host.status(args.id) })),
      { annotations: readOnly },
    ),
  ]
}

export function createPluginDevTools(host: PluginDevToolsHost): HostBuiltinToolServer {
  return {
    name: PLUGIN_DEV_TOOLS_SERVER_NAME,
    description: 'Author, validate and install Claude React Web App Plugins for this workspace',
    // Lazily enabled for a session when it sends /create-plugin (or explicitly
    // via the tool-server settings / global firstPartyTools config).
    defaultEnabled: false,
    requiresCwd: false,
    tools: buildPluginDevTools(host),
  }
}

export interface PluginDevToolsHostDeps {
  manager: Pick<AppPluginManager, 'install' | 'enable' | 'get' | 'list'>
  hostVersion: string
  hostNodeMajor: number
  docsLocation: PluginDocsLocation | null
  isWindows?: boolean
}

/** Production host over the real AppPluginManager, manifest loader and bundled
 *  docs. Path arguments must resolve inside the session workspace. */
export function createPluginDevToolsHost(deps: PluginDevToolsHostDeps): PluginDevToolsHost {
  const isWindows = deps.isWindows ?? process.platform === 'win32'

  async function resolveContainedPluginDir(inputPath: string, cwd: string): Promise<string> {
    let cwdReal: string
    try {
      cwdReal = await fs.realpath(cwd)
    } catch (err) {
      throw new Error(`session workspace is not accessible: ${errorMessage(err)}`)
    }
    const candidate = resolvePath(cwdReal, inputPath)
    let dir: string
    try {
      dir = await fs.realpath(candidate)
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code === 'ENOENT') throw new Error(`plugin directory not found: ${inputPath}`)
      throw new Error(`failed to resolve plugin directory ${inputPath}: ${e.message}`)
    }
    const stat = await fs.stat(dir)
    if (!stat.isDirectory()) throw new Error(`plugin path is not a directory: ${inputPath}`)
    if (!isPathInside(dir, cwdReal, { isWindows })) {
      throw new Error(`plugin directory must stay inside the session workspace: ${inputPath}`)
    }
    return dir
  }

  return {
    async listDocs() {
      if (!deps.docsLocation) throw new Error('plugin authoring docs are not available in this build')
      return { docs: await listPluginDocs(deps.docsLocation) }
    },

    async readDoc(topic) {
      if (!deps.docsLocation) throw new Error('plugin authoring docs are not available in this build')
      return readPluginDoc(deps.docsLocation, topic)
    },

    async validate(path, cwd) {
      const empty = (errors: string[], dir?: string): PluginDevValidationReport => ({
        ok: false,
        ...(dir ? { dir } : {}),
        permissions: [],
        runtime: {},
        errors,
        warnings: [],
      })
      if (!cwd) return empty(['a session workspace directory is required'])
      let dir: string
      try {
        dir = await resolveContainedPluginDir(path, cwd)
      } catch (err) {
        return empty([errorMessage(err)])
      }
      let loaded
      try {
        loaded = await loadManifest(dir, {
          hostVersion: deps.hostVersion,
          hostNodeMajor: deps.hostNodeMajor,
          isWindows,
        })
      } catch (err) {
        return empty([errorMessage(err)], dir)
      }
      const manifest = loaded.manifest as Partial<PluginManifest> | undefined
      const errors = [...loaded.validation.errors]
      const warnings = [...loaded.validation.warnings]
      const runtime: PluginDevValidationReport['runtime'] = {}
      for (const field of ['service', 'client'] as const) {
        const rel = manifest?.runtime?.[field]
        if (typeof rel !== 'string' || !rel) continue
        try {
          const real = await fs.realpath(resolvePath(dir, rel))
          const stat = await fs.stat(real)
          const inside = isPathInside(real, dir, { isWindows })
          runtime[field] = { path: rel, exists: inside && stat.isFile() && stat.size > 0 }
          if (!inside) errors.push(`runtime.${field} escapes the plugin directory: ${rel}`)
          else if (!stat.isFile()) errors.push(`runtime.${field} is not a regular file: ${rel}`)
          else if (stat.size === 0) errors.push(`runtime.${field} is empty: ${rel}`)
        } catch {
          runtime[field] = { path: rel, exists: false }
          errors.push(`runtime.${field} file not found: ${rel}`)
        }
      }
      const id = typeof manifest?.id === 'string' ? manifest.id : undefined
      return {
        ok: loaded.validation.ok && errors.length === 0,
        dir,
        ...(id ? { id, name: displayName(manifest?.name, id) } : {}),
        ...(typeof manifest?.version === 'string' ? { version: manifest.version } : {}),
        permissions: loaded.validation.permissions,
        contributions: summariseContributions(manifest),
        runtime,
        errors,
        warnings,
      }
    },

    async install(dir, options) {
      const result = await deps.manager.install({ type: 'local', path: dir }, { store: false })
      let enableError: string | undefined
      if (options.enable) {
        if (result.permissionRequired) {
          enableError = 'the updated plugin asks for additional permissions; review and enable it in Extensions'
        } else {
          try {
            await deps.manager.enable(result.id)
          } catch (err) {
            enableError = errorMessage(err)
          }
        }
      }
      const info = deps.manager.get(result.id)
      const lastError = info?.lastError ?? enableError
      return {
        id: result.id,
        version: result.version,
        permissionRequired: result.permissionRequired,
        enabled: info?.enabled ?? false,
        ...(info?.runtimeState ? { runtimeState: info.runtimeState } : {}),
        ...(lastError ? { lastError } : {}),
        ...(enableError ? { enableError } : {}),
        ...(info?.sourceMode ? { sourceMode: info.sourceMode } : {}),
      }
    },

    async status(id) {
      const records: AppPluginClientInfo[] = id
        ? (() => {
            const one = deps.manager.get(id)
            return one ? [one] : []
          })()
        : deps.manager.list().filter((plugin) => plugin.sourceMode === 'dev-linked')
      return records.map((info) => ({
        id: info.id,
        name: displayName(info.name, info.id),
        version: info.version,
        enabled: info.enabled,
        runtimeState: info.runtimeState,
        ...(info.lastError ? { lastError: info.lastError } : {}),
        sourceMode: info.sourceMode,
        permissionRequired: info.permissionRequired,
        declaredPermissions: info.declaredPermissions,
        toolServers: idsOf(info.contributions?.toolServers),
        commands: idsOf(info.contributions?.commands),
      }))
    },
  }
}

export interface PluginDevToolServerDeps {
  registry: ToolServerRegistry
  sm: SessionManager
  stateDir: string
  manager: AppPluginManager
  hostVersion: string
  hostNodeMajor: number
  docsLocation?: PluginDocsLocation | null
}

/** Register `plugin-dev-tools` into the host tool registry. Idempotent by
 *  server id (bootstrap may re-enter). */
export function registerPluginDevToolServer(deps: PluginDevToolServerDeps): boolean {
  const docsLocation =
    deps.docsLocation !== undefined ? deps.docsLocation : resolvePluginDocsLocation()
  const host = createPluginDevToolsHost({
    manager: deps.manager,
    hostVersion: deps.hostVersion,
    hostNodeMajor: deps.hostNodeMajor,
    docsLocation,
  })
  return registerHostBuiltinToolServer(
    { registry: deps.registry, sm: deps.sm, stateDir: deps.stateDir },
    createPluginDevTools(host),
  )
}
