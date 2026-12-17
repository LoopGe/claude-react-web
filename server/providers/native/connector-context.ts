// Durable connector runtime-context reconciliation: fold the latest
// connector-context sourced user message out of model history, compare by
// digest, and emit a new durable user message only when the sections first
// appear, change, or retire. Mirrors skill-catalog.ts.

import { createHash } from 'node:crypto'
import { createUserMessage, type RequestMessage, type UserMessage } from './vocabulary/message.js'
import {
  isConnectorContextSource,
  type ConnectorContextSource,
  type ContextSnapshotSection,
} from './vocabulary/source.js'
import { renderConnectorContext } from './prompt/connector-context.js'
import type { NativeRuntimeContextEntry } from './ports.js'

export interface VisibleConnectorContext {
  sections: readonly ContextSnapshotSection[]
}

export function foldVisibleConnectorContext(history: readonly RequestMessage[]): VisibleConnectorContext | null {
  let latest: VisibleConnectorContext | null = null
  for (const message of history) {
    if (message.role !== 'user') continue
    const source = (message as { source?: unknown }).source
    if (!isConnectorContextSource(source)) continue
    const sections: ContextSnapshotSection[] = []
    if (Array.isArray(source.sections)) {
      for (const section of source.sections) {
        if (section !== null && typeof section === 'object'
          && typeof section.name === 'string' && typeof section.text === 'string') {
          sections.push({ name: section.name, text: section.text })
        }
      }
    }
    latest = { sections }
  }
  return latest
}

export function digestConnectorContext(sections: readonly ContextSnapshotSection[]): string {
  return createHash('sha1')
    .update(JSON.stringify(sections.map(({ name, text }) => ({ name, text }))))
    .digest('hex')
}

export function reconcileConnectorContext(
  entries: readonly NativeRuntimeContextEntry[],
  history: readonly RequestMessage[],
): UserMessage | null {
  const sections: ContextSnapshotSection[] = []
  for (const entry of entries) {
    if (!entry || typeof entry.text !== 'string' || entry.text.trim() === '') continue
    sections.push({ name: entry.id, text: entry.text })
  }
  const visible = foldVisibleConnectorContext(history)
  if (visible === null && sections.length === 0) return null
  const update = visible !== null
  if (visible !== null && digestConnectorContext(visible.sections) === digestConnectorContext(sections)) {
    return null
  }
  const text = renderConnectorContext({ sections, update })
  if (text === '') return null
  const source: ConnectorContextSource = {
    kind: 'connector-context',
    form: 'snapshot',
    sections,
  }
  return createUserMessage({ content: [{ type: 'text', text }], source })
}
