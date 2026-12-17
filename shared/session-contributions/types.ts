// Neutral session-contribution contract: what an external producer may hand a
// native session, with no knowledge of any particular bundle format.
//
// A source resolves a payload for one session; core (server/session-contributions)
// owns ordering, namespacing, dedupe, conflict reporting and trust accounting
// (enforcement happens at host-API registration, where the registrant is known).
// Payload item shapes are the SAME host-side models the catalog already consumes
// (SkillRecord, StoredAgentDefinition, SessionHooksConfig), so a source never
// has to re-encode a skill or an agent into a second dialect.

import type { SkillRecord } from '../skills.js'
import type { StoredAgentDefinition } from '../agent-definitions.js'
import type { SessionHooksConfig } from '../hooks.js'

export type ContributionKind = 'skill' | 'command' | 'agent' | 'hook' | 'mcpServer'

/** Every kind, for adapters that contribute the full set. */
export const ALL_CONTRIBUTION_KINDS: readonly ContributionKind[] = [
  'skill', 'command', 'agent', 'hook', 'mcpServer',
]

export type ContributionTrust = 'core' | 'first-party' | 'third-party'

/** One slash command contributed by a source. `name` is BARE and may already
 *  carry the source's own sub-directory namespace (`frontend:component`); the
 *  source namespace is prefixed by composition, exactly like plugin skills. */
export interface ContributionCommand {
  name: string
  description: string
  argumentHint: string
  body: string
}

/** A contained failure from one source. `kind` names what refused
 *  ('manifest' | 'commands' | 'agents' | 'hooks' | 'mcp' | 'modules' |
 *  'traversal' | 'scan' | 'source' | 'undeclared-kind'). */
export interface ContributionError {
  kind: string
  detail: string
}

/** What one source resolves for one session. `namespace` is the prefix authority
 *  for skills/commands/agents (read fresh by the source, not a catalog guess). */
export interface SourcePayload {
  namespace: string
  skills?: SkillRecord[]
  commands?: ContributionCommand[]
  agents?: StoredAgentDefinition[]
  hooks?: SessionHooksConfig
  mcpServers?: Record<string, unknown>
  errors?: ContributionError[]
}

/** The session view a source resolves against. Deliberately minimal: no handle,
 *  no bus, no mutation surface. */
export interface SourceQuery {
  sessionId: string
  cwd: string
  providerId: string
  /** Opaque per-session selection tokens, forwarded from whatever session flag
   *  produced them (for the Claude marketplace: the compound plugin keys).
   *  `undefined` means "no session-specific selection — every registered source
   *  contributes"; a concrete list selects only sources whose `selectionKey`
   *  appears in it. Core never interprets the tokens. */
  selection?: readonly string[]
}

/** Display metadata for the generic contribution-source catalog (the plugin
 *  pickers and the chat empty-state chips). Sources that omit `describe` are
 *  still selectable but list under their namespace. */
export interface SourceDescriptor {
  /** Opaque token a session uses to select this source. Absent = always on. */
  selectionKey?: string
  /** Display name (the plugin's own title). */
  name: string
  description?: string
  /** MCP server names this source contributes; menu metadata only. */
  mcpServers?: string[]
  /** Free-form markers for the plugin detail UI ("agents", "hooks", ...). */
  tags?: string[]
}

/** A descriptor plus host-assigned provenance, as served by the generic
 *  contribution-source catalog. */
export interface ContributionSourceDescriptor extends SourceDescriptor {
  sourceId: string
  trust: ContributionTrust
  priority: number
}

/** One producer of session content. `id` is an opaque, namespaced string owned
 *  by the registering host adapter; core only compares it for identity, it never
 *  parses it. */
export interface ContributionSource {
  id: string
  trust: ContributionTrust
  /** Lower wins a cross-source name collision; equal priority keeps registration
   *  order (the deterministic order enabled entries were discovered in). */
  priority: number
  /** Kinds this source may emit. Composition rejects anything undeclared. */
  kinds: readonly ContributionKind[]
  /** Opaque token under which a session can select this source when the host
   *  forwards a per-session selection (see SourceQuery.selection). Sources
   *  without a token are always on once registered. */
  selectionKey?: string
  /** Host-internal source (e.g. `core:connectors`): participates in
   *  composition but is omitted from the user-facing contribution-source
   *  catalog and session pickers. */
  hidden?: boolean
  list(query: SourceQuery): Promise<SourcePayload>
  /** Optional catalog metadata. No session context: the source already knows
   *  its own identity; a source that needs a session can return null. */
  describe?(): SourceDescriptor | null | Promise<SourceDescriptor | null>
}

/** The subset of a source an App Plugin implements. The host fills in `trust`,
 *  `priority` and `kinds` from the manifest declaration, so a plugin cannot
 *  widen its own trust or emit undeclared kinds. */
export interface PluginContributionSource {
  /** Stable source id. The host requires `<pluginId>:<familyId>:` as prefix. */
  id: string
  selectionKey?: string
  list(query: SourceQuery): Promise<SourcePayload> | SourcePayload
  describe?(): SourceDescriptor | null | Promise<SourceDescriptor | null>
}

/** One command after composition: bare name plus the namespace to qualify it
 *  with at integration. `sourceId` is provenance only. */
export interface ComposedCommand extends ContributionCommand {
  sourceId: string
  namespace: string
}

/** One agent after composition (same convention as ComposedCommand). */
export interface ComposedAgent {
  sourceId: string
  namespace: string
  definition: StoredAgentDefinition
}

export interface ComposedError extends ContributionError {
  sourceId: string
}

/** The arbitrated session payload: one flat view per kind, already ordered,
 *  deduped and conflict-checked. Native consumes this and performs only the
 *  final user-config merge (settings hooks, user MCP map). */
export interface SessionContributionSnapshot {
  skills: SkillRecord[]
  commands: ComposedCommand[]
  agents: ComposedAgent[]
  hooks: SessionHooksConfig
  mcpServers: Record<string, unknown>
  errors: ComposedError[]
}
