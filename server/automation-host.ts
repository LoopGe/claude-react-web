// Production adapter from AutomationRunnerHost onto SessionManager.
//
// Keeps SessionManager unaware of automation semantics while centralizing the
// composition -> create-options mapping (including MCP resolution and the
// post-create fast-mode toggle) in one testable place.

import type { SessionInfo } from './session-types.js'
import type { SessionManager } from './session-manager.js'
import type {
  AutomationCreateSessionInput,
  AutomationRunnerHost,
  AutomationSessionInfoLike,
} from './automation-runner.js'
import { createLogger } from './log.js'

const log = createLogger('automation')

export function createAutomationRunnerHost(sm: SessionManager): AutomationRunnerHost {
  return {
    get(sessionId: string): AutomationSessionInfoLike {
      return sm.get(sessionId)
    },
    isSessionLive(sessionId: string): boolean {
      return sm.isSessionLive(sessionId)
    },
    isSessionHeldElsewhere(sessionId: string): boolean {
      return sm.isSessionHeldElsewhere(sessionId)
    },
    isPromptPending(sessionId: string, uuid: string): boolean {
      return sm.isPromptPending(sessionId, uuid)
    },
    resume(sessionId: string): Promise<unknown> {
      return sm.resume(sessionId)
    },
    send(sessionId, text, clientOperationId, _skillMentions, origin) {
      return sm.send(sessionId, text, clientOperationId, undefined, origin)
    },
    async createSession(input: AutomationCreateSessionInput): Promise<{ id: string }> {
      const info = await createSessionFromComposition(sm, input)
      return { id: info.id, ...(info.cwd !== undefined ? { cwd: info.cwd } : {}) }
    },
  }
}

async function createSessionFromComposition(
  sm: SessionManager,
  input: AutomationCreateSessionInput,
): Promise<SessionInfo> {
  const comp = input.composition
  const opts: Record<string, unknown> = { cwd: comp.cwd }
  if (comp.model !== undefined) opts.model = comp.model
  if (comp.agent !== undefined) opts.agent = comp.agent
  if (comp.preset !== undefined) opts.preset = comp.preset
  if (comp.presetRevision !== undefined) opts.presetRevision = comp.presetRevision
  if (comp.profileId !== undefined) opts.profileId = comp.profileId
  if (comp.permissionMode !== undefined) opts.permissionMode = comp.permissionMode
  // SessionManager.create validates/records the create-time alias `effort` as
  // the session's persisted effortLevel.
  if (comp.effortLevel !== undefined) opts.effort = comp.effortLevel
  if (comp.thinking !== undefined) opts.thinking = comp.thinking
  if (comp.betas !== undefined) opts.betas = comp.betas
  if (comp.taskBudget !== undefined) opts.taskBudget = comp.taskBudget
  if (comp.additionalDirectories !== undefined) opts.additionalDirectories = comp.additionalDirectories
  if (comp.pluginSettings !== undefined) opts.pluginSettings = comp.pluginSettings
  if (comp.enabledPlugins !== undefined) opts.enabledPlugins = comp.enabledPlugins
  if (comp.firstPartyTools !== undefined) {
    const firstParty: Record<string, boolean> = {}
    for (const [name, value] of Object.entries(comp.firstPartyTools)) {
      if (typeof value === 'boolean') firstParty[name] = value
    }
    if (Object.keys(firstParty).length > 0) opts.firstPartyTools = firstParty
  }
  if (comp.mcpServerNames !== undefined) {
    // Match POST /sessions: the raw selection is snapshotted as
    // mcpServerNames while the resolved map rides to the provider.
    opts.enabledMcpServers = [...comp.mcpServerNames]
    const merged = await sm.mergeMcpServersAsync(comp.mcpServerNames, undefined)
    if (merged) opts.mcpServers = merged
  }
  if (input.title !== undefined) opts.title = input.title

  const info = await sm.create(opts as Parameters<SessionManager['create']>[0])
  if (comp.fastMode === true) {
    // Fast mode is an applyFlagSettings flag re-applied on respawn; create has
    // no spawn-time slot for it. Best-effort like fork/clear.
    try {
      await sm.setFastMode(info.id, true)
    } catch (err) {
      log.warn(
        `could not enable fast mode on new session ${info.id}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return info
}
