// Runtime v2 host services — the eight adapters behind `ctx`.
//
// These are the SAME adapters the v1 JSON-RPC Host API uses (StorageService,
// SecretsService, ConfigurationStore, NetworkBroker, AiBroker, GitAdapter,
// WorkspaceAdapter, SessionManager reads). Runtime v2 removes the wire, not
// the permission checks: every method that needs a grant asserts it first.
//
// IMPORTANT: in-process plugins share the host's memory and event loop. These
// checks are consent UX and guard rails, NOT a sandbox. Do not describe them
// as a security boundary anywhere.

import { join } from 'node:path'
import { createLogger } from '../../log.js'
import { PermissionChecker } from '../permission-manager.js'
import { StorageService } from '../storage-service.js'
import { SecretsService } from '../secrets-service.js'
import { ConfigurationStore } from '../configuration-store.js'
import { NetworkBroker } from '../host/network-broker.js'
import { AiBroker } from '../host/ai-broker.js'
import { GitAdapter } from '../host/git-adapter.js'
import { GitGateway } from '../../git/gateway.js'
import { WorkspaceAdapter } from '../host/workspace-adapter.js'
import { appPluginHostRoot, resolveAppPluginHostId, type AppPluginHostId } from '../host-paths.js'
import type { SessionManager } from '../../session-manager.js'
import type { NormalisedPermission } from '../../../shared/app-plugins/permissions.js'
import type { PluginConfigurationProperty } from '../../../shared/app-plugins/contributions.js'
import type {
  PluginApprovalOptions,
  PluginApprovalRequest,
  PluginApprovalResult,
} from '../../../shared/app-plugins/plugin-approval.js'
import type { PluginCtx } from './types.js'
import { PluginSessionSubscriptions } from './session-subscriptions.js'

/** Tool-call options the host adds to the public approval API: the awaiting
 *  tool call id lands in the pending snapshot for tracing. */
export interface HostApprovalOptions extends PluginApprovalOptions {
  toolCallId?: string
}

export interface HostServiceInput {
  pluginId: string
  dataDir: string
  stateDir: string
  /** Host whose private cache storage this activation uses. */
  host?: AppPluginHostId
  grants: NormalisedPermission[]
  sm: SessionManager
  configurationProps?: PluginConfigurationProperty[]
  /** Rate-limited sink for plugin log lines (same cap as v1 stderr). */
  onLog?: (line: string) => void
}

export interface HostServiceBundle {
  /** Services minus `commands` / `widgets` / `sessionBadges` / `tools` /
   *  `transcripts` / `mentions` / `memory` / `contributions` (the pool
   *  supplies those per activation; they need the plugin's declared
   *  contributions) and `effect` / `signal` (bound to the activation's
   *  EffectScope). */
  services: Omit<PluginCtx, 'commands' | 'rpc' | 'widgets' | 'panelState' | 'panelMedia' | 'sessionBadges' | 'tools' | 'transcripts' | 'memory' | 'memoryStores' | 'memoryProvider' | 'mentions' | 'contributions' | 'mcpServers' | 'cliAccounts' | 'upstreamSkills' | 'effect' | 'signal' | 'dialogs'> & {
    dialogs: {
      approve(
        sessionId: string,
        request: PluginApprovalRequest,
        api?: HostApprovalOptions,
      ): Promise<PluginApprovalResult>
    }
  }
  checker: PermissionChecker
  sessionSubscriptions: PluginSessionSubscriptions
}

export function createHostServices(input: HostServiceInput): HostServiceBundle {
  const checker = new PermissionChecker(input.pluginId, input.grants)
  const host = resolveAppPluginHostId(input.host)
  const cacheDir = join(appPluginHostRoot(input.stateDir, host), 'data', input.pluginId)
  const storage = new StorageService(input.pluginId, input.dataDir, { cacheDir })
  const secrets = new SecretsService(input.pluginId, input.stateDir)
  const config = new ConfigurationStore(input.pluginId, input.dataDir)
  const network = new NetworkBroker(checker)
  const ai = new AiBroker(
    checker,
    (id) => input.sm.auxTargetFor(id, 'pluginAi'),
    (id, usage, model) => input.sm.recordAuxUsage(id, 'pluginAi', usage, model),
  )
  const gateway = new GitGateway({
    sessions: input.sm,
    changeSink: {
      publish: (event) => input.sm.broadcastGitStatusChanged(event.sessionId, { snapshot: event.snapshot }),
    },
  })
  const git = new GitAdapter(checker, gateway, input.pluginId)
  const workspace = new WorkspaceAdapter(checker)
  const pluginLog = createLogger(`plugin:${input.pluginId}`)

  const cwdOf = (sessionId: string): string => {
    const s = (input.sm as unknown as { get(id: string): { cwd?: string } | undefined }).get(sessionId)
    if (!s || !s.cwd) throw new Error(`session not found or has no cwd: ${sessionId}`)
    return s.cwd
  }

  const emitLog = (level: 'info' | 'warn' | 'error' | 'debug', message: string): void => {
    const line = `[${level}] ${message}`
    if (input.onLog) input.onLog(line)
    else pluginLog[level](message)
  }
  const sessionSubscriptions = new PluginSessionSubscriptions(input.sm, (message) => {
    emitLog('warn', message)
  })

  const services: HostServiceBundle['services'] = {
    pluginId: input.pluginId,
    dataDir: input.dataDir,
    paths: { stateDir: input.stateDir },
    dialogs: {
      approve: async (sessionId, request, api) => {
        checker.assert('ui.dialogs')
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('sessionId is required')
        }
        return input.sm.requestPluginApproval(sessionId, request, {
          signal: api?.signal,
          pluginId: input.pluginId,
          toolCallId: api?.toolCallId,
        })
      },
    },
    log: {
      info: (m) => emitLog('info', m),
      warn: (m) => emitLog('warn', m),
      error: (m) => emitLog('error', m),
      debug: (m) => emitLog('debug', m),
    },
    ai: {
      request: async (params) => {
        return ai.request(params as unknown as Parameters<typeof ai.request>[0])
      },
    },
    storage: {
      get: async (scope, key) => {
        checker.assert('storage')
        return storage.get(scope, key)
      },
      set: async (scope, key, value) => {
        checker.assert('storage')
        return storage.set(scope, key, value)
      },
      delete: async (scope, key) => {
        checker.assert('storage')
        return storage.delete(scope, key)
      },
    },
    secrets: {
      get: async (key) => {
        checker.assert('secrets.read')
        return secrets.get(key)
      },
      set: async (key, value) => {
        checker.assert('secrets.write')
        return secrets.set(key, value)
      },
    },
    config: {
      // No grant: a plugin may only read its OWN declared config.
      get: async () => config.get(input.configurationProps ?? []),
    },
    session: {
      read: async (sessionId) => {
        checker.assert('sessions.read')
        const s = (input.sm as unknown as {
          get(id: string): { provider?: string; cwd?: string; model?: string } | undefined
        }).get(sessionId)
        if (!s) return null
        return { provider: s.provider ?? 'claude', cwd: s.cwd ?? '', model: s.model }
      },
      send: async (sessionId, text) => {
        checker.assert('sessions.send')
        if (typeof text !== 'string' || text.length === 0) throw new Error('text is required')
        if (text.length > 20_000) throw new Error('text too long (max 20000 chars)')
        await input.sm.send(sessionId, text)
      },
      interrupt: async (sessionId) => {
        checker.assert('sessions.interrupt')
        await input.sm.interrupt(sessionId)
      },
      list: async () => {
        checker.assert('sessions.read')
        return input.sm.listActivity()
      },
      contextUsage: async (sessionId) => {
        checker.assert('sessions.read')
        return input.sm.getCachedContextUsage(sessionId)
      },
      compact: async (sessionId) => {
        checker.assert('sessions.compact')
        const fresh = await input.sm.compact(sessionId)
        return { ok: true as const, sessionId: fresh.id }
      },
      subscribe: (sessionId, onEvent) => {
        checker.assert('sessions.read')
        return sessionSubscriptions.subscribe(sessionId, onEvent)
      },
    },
    workspace: {
      read: async (sessionId, path) => workspace.read(cwdOf(sessionId), path),
      write: async (sessionId, path, content) => workspace.write(cwdOf(sessionId), path, content),
    },
    git: {
      forSession: (sessionId, _opts) => git.forSession(sessionId),
    },
    network: {
      fetch: async (params) => {
        return network.fetch(params as unknown as Parameters<typeof network.fetch>[0])
      },
    },
  }

  return { services, checker, sessionSubscriptions }
}
