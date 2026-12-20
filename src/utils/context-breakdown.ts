// Pure grouping / share math for the side-panel Context page.
//
// The provider's detailed payload speaks in flat `categories` rows (English
// names + kind). The page mirrors opencode's context tab: rows are grouped by
// what owns them — the conversation ("session") vs. the fixed prompt scaffolding
// ("config & rules") — and each row's percentage is its share of the USED
// context, while the header ring/bar report share of the full window.
//
// Classification keys on the canonical category name (never on a localized
// label); unknown names fall through as `other` under config & rules. Zero-token
// rows are dropped (the SDK's own doc says renderers typically hide them).

import type { ContextUsage } from '../types/context-usage'
import { contextWindowTokens, contextUsageStats } from './context-usage'

export type ContextCategoryId =
  | 'messages'
  | 'checkpoint'
  | 'system'
  | 'tools'
  | 'mcpTools'
  | 'mcpInstructions'
  | 'skills'
  | 'memoryFiles'
  | 'memory'
  | 'other'

export type ContextGroupId = 'session' | 'config'
export type ContextTone = ContextCategoryId

export interface ContextBreakdownChild {
  key: string
  name: string
  tokens: number
  hint?: string
  /** Share of the used context (0–1), or null when used tokens are unknown. */
  share: number | null
}

export interface ContextBreakdownRow {
  key: string
  id: ContextCategoryId
  /** Raw provider name (used as the label for unknown categories). */
  name: string
  tokens: number
  kind: 'used' | 'buffer' | 'free' | 'deferred'
  tone: ContextTone
  /** Share of the used context (0–1) for used rows, else null. */
  share: number | null
  /** Share of the full window (0–1). */
  windowShare: number | null
  children: ContextBreakdownChild[]
}

export interface ContextBreakdownGroup {
  id: ContextGroupId
  rows: ContextBreakdownRow[]
  tokens: number
  share: number | null
}

export interface ContextBreakdown {
  window: number | null
  usedTokens: number | null
  usedPct: number | null
  level: 'ok' | 'warn' | 'danger'
  groups: ContextBreakdownGroup[]
  usedRows: ContextBreakdownRow[]
  bufferTokens: number
  freeTokens: number
  deferredRows: ContextBreakdownRow[]
  threshold: number | undefined
  thresholdPct: number | null
}

const NAME_TO_ID: Readonly<Record<string, ContextCategoryId>> = {
  'system prompt': 'system',
  'system tools': 'tools',
  'mcp tools': 'mcpTools',
  'mcp server instructions': 'mcpInstructions',
  skills: 'skills',
  'memory files': 'memoryFiles',
  memory: 'memory',
  'compaction checkpoint': 'checkpoint',
  messages: 'messages',
}

/** Classify one provider category row. Unknown rows stay visible as `other`. */
export function contextCategoryId(name: string): ContextCategoryId {
  const key = name.trim().toLowerCase()
  if (key.startsWith('mcp tools')) return 'mcpTools'
  if (key.startsWith('compaction checkpoint')) return 'checkpoint'
  return NAME_TO_ID[key] ?? 'other'
}

/** Conversation-owned rows live under the Session group; everything else is
 *  prompt scaffolding under Config & rules. */
function isSessionCategory(id: ContextCategoryId): boolean {
  return id === 'messages' || id === 'checkpoint'
}

/** Percent label for a 0–1 share: whole percents from 2% up, one decimal
 *  below so sub-1% rows (0.1%) never collapse into a misleading 0%. */
export function formatContextShare(share: number | null): string {
  if (share == null || !Number.isFinite(share)) return '—'
  const pct = share * 100
  if (pct <= 0) return '0%'
  if (pct >= 2) return `${Math.round(pct)}%`
  return `${pct.toFixed(1)}%`
}

interface RawCategory {
  name: string
  tokens: number
  kind: 'used' | 'free' | 'buffer' | 'deferred'
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function fallbackCategories(usage: ContextUsage | null): RawCategory[] {
  if (!usage) return []
  const out: RawCategory[] = []
  const memory = usage.memoryFiles
  if (memory) {
    const tokens = Array.isArray(memory)
      ? memory.reduce((sum, file) => sum + file.tokens, 0)
      : memory.tokenCount
    if (tokens > 0) out.push({ name: 'Memory Files', tokens, kind: 'used' })
  }
  const mcp = usage.mcpTools
  if (mcp) {
    const tokens = Array.isArray(mcp)
      ? mcp.reduce((sum, tool) => sum + tool.tokens, 0)
      : mcp.tokenCount
    if (tokens > 0) out.push({ name: 'MCP tools', tokens, kind: 'used' })
  }
  return out
}

/** Per-server MCP totals aggregated case-insensitively (the two payload arrays
 *  spell serverName differently by contract). */
function mcpServers(usage: ContextUsage | null): {
  name: string
  tools: number
  deferred: number
  instructions: number
}[] {
  const byKey = new Map<string, { name: string; tools: number; deferred: number; instructions: number }>()
  const rowFor = (name: string) => {
    const key = name.toLowerCase()
    let row = byKey.get(key)
    if (!row) {
      row = { name, tools: 0, deferred: 0, instructions: 0 }
      byKey.set(key, row)
    }
    return row
  }
  if (Array.isArray(usage?.mcpTools)) {
    for (const tool of usage.mcpTools) {
      const row = rowFor(tool.serverName)
      row.tools += tool.tokens
      if (tool.isLoaded === false) row.deferred += tool.tokens
    }
  }
  for (const entry of usage?.mcpInstructions ?? []) {
    rowFor(entry.serverName).instructions += entry.tokens
  }
  return [...byKey.values()]
}

function buildChildren(usage: ContextUsage | null): Partial<Record<ContextCategoryId, ContextBreakdownChild[]>> {
  const out: Partial<Record<ContextCategoryId, ContextBreakdownChild[]>> = {}

  const skills = usage?.skills?.skillFrontmatter
  if (Array.isArray(skills) && skills.length > 0) {
    out.skills = skills.map((skill, index) => ({
      key: `skill:${skill.name}:${index}`,
      name: skill.name,
      tokens: skill.tokens,
      ...(skill.pluginName ? { hint: skill.pluginName } : {}),
      share: null,
    }))
  }

  if (Array.isArray(usage?.memoryFiles) && usage.memoryFiles.length > 0) {
    out.memoryFiles = usage.memoryFiles.map((file, index) => ({
      key: `memory:${file.path}:${index}`,
      name: basename(file.path),
      tokens: file.tokens,
      ...(file.type ? { hint: file.type } : {}),
      share: null,
    }))
  }

  const servers = mcpServers(usage)
  const toolChildren: ContextBreakdownChild[] = []
  const instructionChildren: ContextBreakdownChild[] = []
  for (const server of servers) {
    const toolsInWindow = server.tools - server.deferred
    if (toolsInWindow > 0) {
      toolChildren.push({
        key: `mcp-tools:${server.name.toLowerCase()}`,
        name: server.name,
        tokens: toolsInWindow,
        share: null,
      })
    }
    if (server.instructions > 0) {
      instructionChildren.push({
        key: `mcp-instructions:${server.name.toLowerCase()}`,
        name: server.name,
        tokens: server.instructions,
        share: null,
      })
    }
  }
  if (toolChildren.length > 0) out.mcpTools = toolChildren
  if (instructionChildren.length > 0) out.mcpInstructions = instructionChildren

  for (const children of Object.values(out)) {
    children?.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
  }
  return out
}

/** Build the page model from the merged (lite + detailed) usage snapshot. */
export function buildContextBreakdown(usage: ContextUsage | null): ContextBreakdown {
  const stats = contextUsageStats(usage)
  const window = contextWindowTokens(usage)
  const hasWindow = window != null && window > 0
  const raw =
    usage?.categories && usage.categories.length > 0
      ? usage.categories.map((c) => ({ name: c.name, tokens: c.tokens, kind: c.kind }))
      : fallbackCategories(usage)

  const converted: Array<Omit<ContextBreakdownRow, 'share' | 'windowShare' | 'children'>> = []
  for (let i = 0; i < raw.length; i++) {
    const category = raw[i]!
    if (!(category.tokens > 0)) continue
    converted.push({
      key: `${category.kind}:${category.name}:${i}`,
      id: contextCategoryId(category.name),
      name: category.name,
      tokens: category.tokens,
      kind: category.kind,
      tone: contextCategoryId(category.name),
    })
  }

  const usedBase = converted.filter((row) => row.kind === 'used')
  const derivedUsed = usedBase.reduce((sum, row) => sum + row.tokens, 0)
  const usedTokens = usage?.totalTokens ?? (usedBase.length > 0 ? derivedUsed : null)
  const usedPct = stats.hasData && stats.bounded != null
    ? stats.bounded
    : hasWindow && usedTokens != null
      ? Math.min(100, Math.max(0, (usedTokens / window) * 100))
      : null
  const level = stats.hasData ? stats.level : 'ok'

  const childrenById = buildChildren(usage)
  const withShares = (row: Omit<ContextBreakdownRow, 'share' | 'windowShare' | 'children'>): ContextBreakdownRow => {
    const children = (childrenById[row.id] ?? []).map((child) => ({
      ...child,
      share: row.kind === 'used' && usedTokens != null && usedTokens > 0 ? child.tokens / usedTokens : null,
    }))
    return {
      ...row,
      share: row.kind === 'used' && usedTokens != null && usedTokens > 0 ? row.tokens / usedTokens : null,
      windowShare: hasWindow ? row.tokens / window : null,
      children,
    }
  }

  const rows = converted.map(withShares)
  const usedRows = rows.filter((row) => row.kind === 'used')
  const deferredRows = rows.filter((row) => row.kind === 'deferred')
  const bufferTokens = rows
    .filter((row) => row.kind === 'buffer')
    .reduce((sum, row) => sum + row.tokens, 0)
  const explicitFree = rows.filter((row) => row.kind === 'free')
  const freeTokens =
    explicitFree.length > 0
      ? explicitFree.reduce((sum, row) => sum + row.tokens, 0)
      : hasWindow && usedTokens != null
        ? Math.max(0, window - usedTokens - bufferTokens)
        : 0

  const makeGroup = (id: ContextGroupId): ContextBreakdownGroup => {
    const groupRows = usedRows.filter((row) =>
      (isSessionCategory(row.id) ? 'session' : 'config') === id,
    )
    const tokens = groupRows.reduce((sum, row) => sum + row.tokens, 0)
    return {
      id,
      rows: groupRows,
      tokens,
      share: usedTokens != null && usedTokens > 0 ? tokens / usedTokens : null,
    }
  }

  return {
    window,
    usedTokens,
    usedPct,
    level,
    groups: [makeGroup('session'), makeGroup('config')],
    usedRows,
    bufferTokens,
    freeTokens,
    deferredRows,
    threshold: stats.threshold,
    thresholdPct: stats.thresholdPct,
  }
}
