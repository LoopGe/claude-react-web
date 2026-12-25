// Composition: turn N source payloads into ONE arbitrated session snapshot.
//
// Rules (design 2026-12-02-session-contribution-sources-design.md):
// - sources are ordered by ascending priority, ties by registration order;
// - a payload may emit only kinds its source declared, anything else is refused
//   loudly and dropped;
// - skills dedupe by realpath (first source wins, the CLI rule);
// - commands/agents are keyed by `<namespace>:<bare name>`; the first source
//   wins and the loser is reported, never silently overwritten;
// - hooks concatenate per event in source order (collection-time identity dedupe
//   still happens downstream, exactly as before);
// - MCP servers keep the first declaration per name (the user map wins later,
//   when native merges the snapshot with user config).
//
// Every source failure is contained per source: one broken producer never
// rejects the pass. Composition itself never throws.

import { promises as fs } from 'node:fs'
import { createLogger } from '../log.js'
import type { HookEvent, HookMatcherConfig, SessionHooksConfig } from '../../shared/hooks.js'
import type {
  ComposedAgent,
  ComposedCommand,
  ContributionKind,
  ContributionSource,
  SessionContributionSnapshot,
  SourcePayload,
  SourceQuery,
} from '../../shared/session-contributions/types.js'

/** A source plus its registration order (the tie-breaker for equal priority). */
export interface ContributionEntry {
  source: ContributionSource
  order: number
}

const log = createLogger('session-contributions')

function message(err: unknown): string {
  return (err as Error)?.message ?? String(err)
}

function declared(payload: SourcePayload, kind: ContributionKind): boolean {
  switch (kind) {
    case 'skill':
      return (payload.skills?.length ?? 0) > 0
    case 'command':
      return (payload.commands?.length ?? 0) > 0
    case 'agent':
      return (payload.agents?.length ?? 0) > 0
    case 'hook':
      return Object.keys(payload.hooks ?? {}).length > 0
    case 'mcpServer':
      return Object.keys(payload.mcpServers ?? {}).length > 0
  }
}

/** Realpath dedupe key for a skill, best-effort: an unresolvable path is its own
 *  key, so a transient failure never drops the record. */
async function skillKey(record: { path: string }): Promise<string> {
  try {
    return await fs.realpath(record.path)
  } catch {
    return record.path
  }
}

function mergeHooks(target: SessionHooksConfig, value: SessionHooksConfig): void {
  for (const [event, matchers] of Object.entries(value) as Array<[HookEvent, HookMatcherConfig[]]>) {
    target[event] = [...(target[event] ?? []), ...matchers]
  }
}

export async function composeSessionContributions(
  entries: readonly ContributionEntry[],
  query: SourceQuery,
): Promise<SessionContributionSnapshot> {
  const ordered = [...entries].sort((a, b) =>
    a.source.priority - b.source.priority || a.order - b.order)
  // Selection filtering happens BEFORE any source runs: a source the session
  // did not select must not pay a disk scan (or a plugin timeout) at all.
  const selected = ordered.filter(({ source }) =>
    source.selectionKey === undefined ||
    query.selection === undefined ||
    query.selection.includes(source.selectionKey))
  const snapshot: SessionContributionSnapshot = {
    skills: [],
    commands: [],
    agents: [],
    hooks: {},
    mcpServers: emptyMcpMap(),
    errors: [],
  }

  const skillPaths = new Set<string>()
  const commandNames = new Map<string, string>()
  const agentNames = new Map<string, string>()
  const mcpNames = new Map<string, string>()

  // Fetch in parallel, merge in priority order. Parallel fetch bounds the pass
  // by the slowest source instead of the SUM of every source's latency; the
  // ordered merge keeps first-wins dedupe and the conflict report deterministic.
  const results = await Promise.all(selected.map(async ({ source }) => {
    try {
      return { source, payload: await source.list(query) }
    } catch (err) {
      return { source, error: err as unknown }
    }
  }))

  for (const result of results) {
    const { source } = result
    if ('error' in result) {
      snapshot.errors.push({ sourceId: source.id, kind: 'source', detail: message(result.error) })
      continue
    }
    const payload = result.payload
    if (!payload || typeof payload.namespace !== 'string' || !payload.namespace) {
      snapshot.errors.push({ sourceId: source.id, kind: 'source', detail: 'payload has no namespace' })
      continue
    }
    for (const error of payload.errors ?? []) {
      snapshot.errors.push({ sourceId: source.id, ...error })
    }
    const namespace = payload.namespace
    // A kind the source did not declare is a contract breach, not silently
    // ignored: drop the items and say which kind was refused.
    const payloadKinds: ContributionKind[] = ['skill', 'command', 'agent', 'hook', 'mcpServer']
    for (const kind of payloadKinds) {
      if (declared(payload, kind) && !source.kinds.includes(kind)) {
        snapshot.errors.push({
          sourceId: source.id,
          kind: 'undeclared-kind',
          detail: `source emitted ${kind} without declaring it`,
        })
      }
    }

    if (source.kinds.includes('skill')) {
      for (const skill of payload.skills ?? []) {
        const key = await skillKey(skill)
        if (skillPaths.has(key)) continue
        skillPaths.add(key)
        snapshot.skills.push(skill)
      }
    }

    if (source.kinds.includes('command')) {
      for (const command of payload.commands ?? []) {
        const qualified = `${namespace}:${command.name}`
        const owner = commandNames.get(qualified)
        if (owner !== undefined) {
          snapshot.errors.push({
            sourceId: source.id,
            kind: 'name-collision',
            detail: `command "${qualified}" is already provided by ${owner}; keeping the earlier source`,
          })
          continue
        }
        commandNames.set(qualified, source.id)
        const row: ComposedCommand = { ...command, sourceId: source.id, namespace }
        snapshot.commands.push(row)
      }
    }

    if (source.kinds.includes('agent')) {
      for (const def of payload.agents ?? []) {
        const qualified = `${namespace}:${def.name}`
        const owner = agentNames.get(qualified)
        if (owner !== undefined) {
          snapshot.errors.push({
            sourceId: source.id,
            kind: 'name-collision',
            detail: `agent "${qualified}" is already provided by ${owner}; keeping the earlier source`,
          })
          continue
        }
        agentNames.set(qualified, source.id)
        const row: ComposedAgent = { sourceId: source.id, namespace, definition: def }
        snapshot.agents.push(row)
      }
    }

    if (source.kinds.includes('hook') && payload.hooks) {
      mergeHooks(snapshot.hooks, payload.hooks)
    }

    if (source.kinds.includes('mcpServer')) {
      for (const [name, config] of Object.entries(payload.mcpServers ?? {})) {
        const owner = mcpNames.get(name)
        if (owner !== undefined) {
          log.warn(`MCP server "${name}" from ${source.selectionKey ?? source.id} collides with ${owner}; keeping the first declaration`)
          continue
        }
        mcpNames.set(name, source.selectionKey ?? source.id)
        // The accumulator is null-prototype (emptyMcpMap), so a hostile name
        // such as `__proto__` lands as an own data property.
        snapshot.mcpServers[name] = config
      }
    }
  }

  snapshot.commands.sort((a, b) => `${a.namespace}:${a.name}`.localeCompare(`${b.namespace}:${b.name}`))
  snapshot.agents.sort((a, b) => `${a.namespace}:${a.definition.name}`.localeCompare(`${b.namespace}:${b.definition.name}`))
  // The errors field is the diagnostic record for callers/tests; log each one
  // so source failures stay visible now that no session UI renders them.
  for (const error of snapshot.errors) {
    log.warn(`contribution error [${error.sourceId}] (${error.kind}): ${error.detail}`)
  }
  return snapshot
}

/** Null-prototype accumulator helper kept next to the composition rules so MCP
 *  composition can never turn a `__proto__` server name into a prototype write. */
export function emptyMcpMap(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}
