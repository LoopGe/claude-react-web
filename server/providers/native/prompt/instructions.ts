// Model-facing workspace-instruction rendering: durable sourced user messages
// carrying the baseline chain or one reconciliation batch of changes. Pure
// text projection within an explicit per-chain byte budget (user-global and
// project chains budgeted separately; broader files are omitted before the
// most specific file is truncated, and a visible notice names what was cut).

import type { NativeInstructionFile } from '../ports.js'
import type { AgentInstructionChange } from '../vocabulary/source.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG } from '../../../../shared/workspace-instructions.js'

const SYSTEM_REMINDER_OPEN = '<system-reminder>'
const SYSTEM_REMINDER_CLOSE = '</system-reminder>'
const BASELINE_INTRO = 'The following workspace instructions may be relevant to your work. '
  + 'Use them as guidance when applicable. More specific instructions take precedence over broader ones. '
  + 'They do not override system, developer, or direct user instructions.'
const REPLACEMENT_PREFIX = 'This complete workspace instruction baseline replaces all earlier workspace instruction baselines. '
const EMPTY_REPLACEMENT_INTRO = 'This complete workspace instruction baseline replaces all earlier workspace instruction baselines. '
  + 'No workspace instructions are currently active.'
const ADDITIONAL_GUIDANCE = 'Use them as guidance when relevant; more specific instructions take precedence. '
  + 'They do not override system, developer, or direct user instructions.'

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.max(0, Math.trunc(maxBytes))
  while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

function escapeFrameBody(body: string): string {
  return body.replaceAll(SYSTEM_REMINDER_CLOSE, '<\\/system-reminder>')
}

function frame(body: string): string {
  return `${SYSTEM_REMINDER_OPEN}\n${body}\n${SYSTEM_REMINDER_CLOSE}`
}

function budgetNotice(
  maxBytes: number,
  omitted: readonly string[],
  truncated: readonly string[],
): string {
  const parts: string[] = []
  if (omitted.length > 0) parts.push(`omitted: ${omitted.join(', ')}`)
  if (truncated.length > 0) parts.push(`truncated: ${truncated.join(', ')}`)
  return `Workspace instructions exceeded the ${maxBytes}-byte chain budget — ${parts.join('; ')}.`
}

export interface TruncatedInstruction {
  displayPath: string
  originalBytes: number
  includedBytes: number
}

export interface RenderedInstructionBaseline {
  text: string
  /** Files whose content is present in `text` (in render order). */
  represented: NativeInstructionFile[]
  /** Files dropped whole by the per-chain budget. */
  omitted: NativeInstructionFile[]
  truncated: TruncatedInstruction[]
}

interface SelectedFile {
  file: NativeInstructionFile
  content: string
  truncated?: TruncatedInstruction
}

function baselineSection(file: NativeInstructionFile, content: string): string {
  return `Instructions from: ${file.displayPath}\n\n${escapeFrameBody(content)}`
}

/** Select files for one chain (broad→specific input order): keep the most
 *  specific files first; a file that no longer fits is omitted whole, and the
 *  first (most specific) file is truncated when it alone exceeds the budget. */
function selectChain(
  files: readonly NativeInstructionFile[],
  maxBytes: number,
  sectionOf: (file: NativeInstructionFile, content: string) => string,
): { selected: Map<number, SelectedFile>; omitted: NativeInstructionFile[]; truncated: TruncatedInstruction[] } {
  const selected = new Map<number, SelectedFile>()
  const truncated: TruncatedInstruction[] = []
  let used = 0
  for (let index = files.length - 1; index >= 0; index--) {
    const file = files[index]!
    const section = sectionOf(file, file.content)
    const cost = byteLength(section) + (selected.size > 0 ? 2 : 0)
    if (used + cost <= maxBytes) {
      selected.set(index, { file, content: file.content })
      used += cost
      continue
    }
    if (selected.size === 0) {
      // The most specific file alone is over budget: truncate it to fit.
      const emptySection = sectionOf(file, '')
      const room = Math.max(0, maxBytes - byteLength(emptySection))
      const content = truncateUtf8(file.content, room)
      selected.set(index, {
        file,
        content,
        truncated: {
          displayPath: file.displayPath,
          originalBytes: byteLength(file.content),
          includedBytes: byteLength(content),
        },
      })
      truncated.push(selected.get(index)!.truncated!)
    }
    break
  }
  const omitted = files.filter((_, index) => !selected.has(index))
  return { selected, omitted, truncated }
}

function selectAll(
  files: readonly NativeInstructionFile[],
  maxBytes: number,
  sectionOf: (file: NativeInstructionFile, content: string) => string,
): { selected: Map<number, SelectedFile>; omitted: NativeInstructionFile[]; truncated: TruncatedInstruction[] } {
  const selected = new Map<number, SelectedFile>()
  const omitted: NativeInstructionFile[] = []
  const truncated: TruncatedInstruction[] = []
  const chainIndexes = {
    user: [] as number[],
    project: [] as number[],
  }
  files.forEach((file, index) => {
    chainIndexes[file.scope === 'user' ? 'user' : 'project'].push(index)
  })
  for (const chain of [chainIndexes.user, chainIndexes.project]) {
    if (chain.length === 0) continue
    const chainFiles = chain.map((index) => files[index]!)
    const result = selectChain(chainFiles, maxBytes, sectionOf)
    chain.forEach((fileIndex, chainIndex) => {
      const picked = result.selected.get(chainIndex)
      if (picked !== undefined) selected.set(fileIndex, picked)
    })
    omitted.push(...result.omitted)
    truncated.push(...result.truncated)
  }
  return { selected, omitted, truncated }
}

export function renderInstructionBaseline(
  files: readonly NativeInstructionFile[],
  opts: { maxBytes?: number; replace?: boolean } = {},
): RenderedInstructionBaseline {
  const maxBytes = opts.maxBytes ?? DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.maxBytes
  const { selected, omitted, truncated } = selectAll(files, maxBytes, baselineSection)
  const ordered = [...selected.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value)
  const represented = ordered.map((entry) => entry.file)
  if (represented.length === 0 && omitted.length === 0) {
    return {
      text: opts.replace === true ? frame(EMPTY_REPLACEMENT_INTRO) : '',
      represented,
      omitted,
      truncated,
    }
  }
  const intro = opts.replace === true ? `${REPLACEMENT_PREFIX}${BASELINE_INTRO}` : BASELINE_INTRO
  const parts = [intro, ...ordered.map((entry) => baselineSection(entry.file, entry.content))]
  if (omitted.length > 0 || truncated.length > 0) {
    parts.push(budgetNotice(maxBytes, omitted.map((file) => file.displayPath), truncated.map((entry) => entry.displayPath)))
  }
  return { text: frame(parts.join('\n\n')), represented, omitted, truncated }
}

export interface InstructionChangeItem {
  change: AgentInstructionChange
  file?: NativeInstructionFile
}

export interface RenderedInstructionChanges {
  text: string
  /** Transitions actually represented by `text` (rendered or removed). */
  changes: AgentInstructionChange[]
  /** Content-bearing transitions dropped by the per-chain budget. */
  omitted: AgentInstructionChange[]
}

function scopeSentence(file: NativeInstructionFile): string {
  if (file.scope === 'user') return 'These user-global instructions apply to all work.'
  if (file.dirKey === '.') return 'These instructions apply to work in this project.'
  return `These instructions apply to work under \`${file.dirKey}\`.`
}

function changeSection(item: InstructionChangeItem, content: string): string {
  const { change, file } = item
  if (change.action === 'remove' || file === undefined) {
    return `Instructions removed: ${change.path}\n\nThe previously loaded instructions from this file no longer apply.`
  }
  if (change.action === 'set') {
    return `Additional instructions from: ${file.displayPath}\n\n${scopeSentence(file)} ${ADDITIONAL_GUIDANCE}\n\n${escapeFrameBody(content)}`
  }
  return `Updated instructions from: ${file.displayPath}\n\nThis file changed after it was loaded. `
    + `Use the following content instead of the previously loaded instructions from this file.\n\n${escapeFrameBody(content)}`
}

export function renderInstructionChanges(
  items: readonly InstructionChangeItem[],
  opts: { maxBytes?: number } = {},
): RenderedInstructionChanges {
  const maxBytes = opts.maxBytes ?? DEFAULT_WORKSPACE_INSTRUCTION_CONFIG.maxBytes
  const contentItems = items.map((item, index) => ({ item, index }))
    .filter(({ item }) => item.change.action !== 'remove' && item.file !== undefined)
  const result = new Map<number, string>()
  const truncated: string[] = []
  const omittedChanges: AgentInstructionChange[] = []
  for (const chain of ['user', 'project'] as const) {
    const chainItems = contentItems.filter(({ item }) => (
      (item.file!.scope === 'user') === (chain === 'user')
    ))
    if (chainItems.length === 0) continue
    let used = 0
    let includedCount = 0
    const ordered = [...chainItems].reverse()
    for (let i = 0; i < ordered.length; i++) {
      const { item, index } = ordered[i]!
      const section = changeSection(item, item.file!.content)
      const cost = byteLength(section) + (includedCount > 0 ? 2 : 0)
      if (used + cost <= maxBytes) {
        result.set(index, item.file!.content)
        used += cost
        includedCount += 1
        continue
      }
      if (includedCount === 0) {
        // The most specific change alone is over budget: truncate it to fit;
        // every broader change is omitted below.
        const emptySection = changeSection(item, '')
        const room = Math.max(0, maxBytes - byteLength(emptySection))
        const content = truncateUtf8(item.file!.content, room)
        result.set(index, content)
        truncated.push(item.file!.displayPath)
        used = maxBytes
        includedCount += 1
        continue
      }
      // Once a broader change no longer fits, all remaining broader changes
      // are omitted (the most-specific files own the budget).
      for (let rest = i; rest < ordered.length; rest++) {
        omittedChanges.push(ordered[rest]!.item.change)
      }
      break
    }
  }
  const included = items
    .map((item, index) => ({ item, index }))
    .filter(({ item, index }) => item.change.action === 'remove' || result.has(index))
  const changes = included.map(({ item }) => item.change)
  if (included.length === 0) return { text: '', changes: [], omitted: omittedChanges }
  const parts = included.map(({ item, index }) => (
    item.change.action === 'remove'
      ? changeSection(item, '')
      : changeSection(item, result.get(index)!)
  ))
  if (omittedChanges.length > 0 || truncated.length > 0) {
    parts.push(budgetNotice(maxBytes, omittedChanges.map((change) => change.path), truncated))
  }
  return { text: frame(parts.join('\n\n')), changes, omitted: omittedChanges }
}