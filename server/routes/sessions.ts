// Session routes: CRUD, messaging, control, MCP/plugin per-session, queries.
// Domain modules live beside this file; this module only composes them in the
// original registration order (static /sessions/resumable and /importable must
// precede /sessions/:id).

import { Hono } from 'hono'
import type { AgentStoreReadSurface } from '../../shared/agent-definitions.js'
import type { PluginMentionHost } from '../plugin-mentions.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore } from '../preset-store.js'
import type { SessionManager } from '../session-manager.js'
import { registerSessionCoreRoutes } from './sessions-core.js'
import { registerSessionTranscriptRoutes } from './sessions-transcript.js'
import { registerSessionTasksRoutes } from './sessions-tasks.js'
import { registerSessionSettingsRoutes } from './sessions-settings.js'
import { registerSessionTeamRoutes } from './sessions-team.js'
import { registerSessionWorkspaceRoutes } from './sessions-workspace.js'
import { registerSessionCatalogRoutes } from './sessions-catalog.js'

export function buildSessionRouter(
  sm: SessionManager,
  agentDefinitionStore?: AgentStoreReadSurface,
  // The state dir (AppOptions.configDir ? bootstrap passes stateDir here).
  // Isolated worktrees live under <stateDir>/worktrees/<sessionId>, the same
  // layout session-worktree.ts provisions against the manager's store dir.
  stateDir?: string,
  // Plugin-contributed mention sources (phase 5.3). Absent means no plugin
  // family: the built-in session/url families are unaffected.
  mentionHost?: PluginMentionHost,
  // Preset create-time composition. Both travel together ? the resolver maps a
  // preset document to session fields, the store supplies the revision hash
  // persisted with the session. Absent on hosts/tests without presets ? a
  // `preset` body field is then a 400 rather than a silent no-op.
  presetResolver?: PresetResolver,
  presetStore?: PresetStore,
): Hono {
  const app = new Hono()
  registerSessionCoreRoutes(app, { sm, agentDefinitionStore, stateDir, mentionHost, presetResolver, presetStore })
  registerSessionTranscriptRoutes(app, sm)
  registerSessionTasksRoutes(app, sm)
  registerSessionSettingsRoutes(app, sm)
  registerSessionTeamRoutes(app, sm)
  registerSessionWorkspaceRoutes(app, sm)
  registerSessionCatalogRoutes(app, { sm, agentDefinitionStore })
  return app
}
