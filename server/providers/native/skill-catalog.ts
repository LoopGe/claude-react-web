// Durable skill-catalog reconciliation: the visible catalog state is folded out
// of model history (latest skill-catalog sourced user message), diffed by a
// digest over entries + completeness, and emitted as a new durable user
// message only when the list first appears, changes, empties, or its
// incomplete-discovery state changes.

import { createHash } from 'node:crypto'
import type { NativeSkillCatalogData } from './skills.js'
import { createUserMessage, type RequestMessage, type UserMessage } from './vocabulary/message.js'
import {
  isSkillCatalogSource,
  type SkillCatalogEntry,
  type SkillCatalogSource,
} from './vocabulary/source.js'
import { renderSkillCatalog } from './prompt/skill-catalog.js'

export interface VisibleSkillCatalog {
  entries: readonly SkillCatalogEntry[]
  incomplete: boolean
}

/** Fold the latest visible skill-catalog message out of model history. */
export function foldVisibleSkillCatalog(history: readonly RequestMessage[]): VisibleSkillCatalog | null {
  let latest: VisibleSkillCatalog | null = null
  for (const message of history) {
    if (message.role !== 'user') continue
    const source = (message as { source?: unknown }).source
    if (!isSkillCatalogSource(source)) continue
    const entries: SkillCatalogEntry[] = []
    if (Array.isArray(source.entries)) {
      for (const entry of source.entries) {
        if (entry !== null && typeof entry === 'object'
          && typeof entry.name === 'string' && typeof entry.description === 'string') {
          entries.push({ name: entry.name, description: entry.description })
        }
      }
    }
    latest = { entries, incomplete: source.incomplete === true }
  }
  return latest
}

/** Canonical digest over the published entries and completeness flag. */
export function digestSkillCatalog(entries: readonly SkillCatalogEntry[], incomplete: boolean): string {
  return createHash('sha1')
    .update(JSON.stringify({
      entries: entries.map(({ name, description }) => ({ name, description })),
      incomplete,
    }))
    .digest('hex')
}

/** Reconcile the current catalog view against model history. Returns null when
 *  nothing should be published (unchanged, or empty+complete with no visible
 *  predecessor). */
export function reconcileSkillCatalog(
  catalog: NativeSkillCatalogData,
  history: readonly RequestMessage[],
): UserMessage | null {
  const visible = foldVisibleSkillCatalog(history)
  if (visible === null && catalog.entries.length === 0 && !catalog.incomplete) return null
  const update = visible !== null
  if (visible !== null
    && digestSkillCatalog(visible.entries, visible.incomplete)
      === digestSkillCatalog(catalog.entries, catalog.incomplete)) {
    return null
  }
  const text = renderSkillCatalog({
    lines: catalog.lines,
    incomplete: catalog.incomplete,
    update,
  })
  if (text === '') return null
  const source: SkillCatalogSource = {
    kind: 'skill-catalog',
    form: 'catalog',
    ...(update ? { update: true } : {}),
    ...(catalog.incomplete ? { incomplete: true } : {}),
    entries: catalog.entries.map(({ name, description }) => ({ name, description })),
  }
  return createUserMessage({ content: [{ type: 'text', text }], source })
}