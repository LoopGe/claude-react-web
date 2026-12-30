// Plan-review annotations: inline comments the reviewer pins to a passage of
// the proposed plan inside PlanReviewDialog, plus the structured feedback
// string they compose into when the review is sent back to the model.
//
// While the review is pending they are dialog drafts (surviving minimize
// through Chat's draft map). On decision they are sent with the plan-review
// request and persisted on the session meta under the reviewed SubmitPlan's
// tool_use id; the transcript PlanCard renders them read-only. Revise still
// composes them into the `revise` feedback string ("Plan revision requested:
// …"), approve hands them to the model as notes on the approved tool result.

import { PROJECTED_BLOCK_TAGS, PROJECTED_CELL_TAGS } from './text-selection'

export interface PlanAnnotation {
  /** Local dialog-scoped id. */
  id: string
  /** Ordinal of the top-level markdown block the passage starts in. */
  blockIndex: number
  /** The selected passage as visible text, trimmed. */
  quote: string
  /** Reviewer comment; empty while drafting and never sent empty. */
  comment: string
}

/** In-progress review state that must survive the dialog's minimize/reopen
 *  unmount. Held by Chat keyed by the pending request id (mirrors
 *  QuestionDraft); never persisted. */
export interface PlanReviewDraft {
  annotations: PlanAnnotation[]
  /** The overall free-text feedback box. */
  feedback: string
}

/** DOM attribute stamped on each top-level rendered markdown block. */
export const PLAN_BLOCK_ATTR = 'data-plan-block'
/** CSS Custom Highlight registry name for annotated passages. */
export const PLAN_HIGHLIGHT_NAME = 'plan-review-annotations'

/** Longest quoted passage kept in the composed feedback message. */
const MAX_QUOTE_CHARS = 600

/** Collapse whitespace runs so a quote matches the rendered text regardless of
 *  line breaks / inline-element boundaries. */
export function normalizeAnnotationQuote(quote: string): string {
  return quote.replace(/\s+/gu, ' ').trim()
}

/** Next numeric suffix for a new plan annotation id. Restored drafts keep
 *  their ids across the dialog's minimize/reopen unmount, so the counter must
 *  resume past the highest restored id instead of restarting at 1. */
export function nextAnnotationSequence(annotations: readonly PlanAnnotation[]): number {
  let max = 0
  for (const annotation of annotations) {
    const match = /^plan-annotation-(\d+)$/u.exec(annotation.id)
    if (match) max = Math.max(max, Number.parseInt(match[1]!, 10))
  }
  return max
}

/** Locate the top-level plan block containing a node, or null. */
export function planBlockIndexOf(node: Node | null): number | null {
  const element = node === null ? null : node instanceof Element ? node : node.parentElement
  const block = element?.closest<HTMLElement>(`[${PLAN_BLOCK_ATTR}]`) ?? null
  const raw = block?.getAttribute(PLAN_BLOCK_ATTR)
  if (raw == null) return null
  const index = Number.parseInt(raw, 10)
  return Number.isInteger(index) && index >= 0 ? index : null
}

/** Locate the block a selection starts in, falling back to the first block
 *  the range touches (e.g. a triple-click starting at the markdown root). */
export function planBlockIndexOfRange(range: Range, root: HTMLElement | null): number | null {
  const direct = planBlockIndexOf(range.startContainer)
  if (direct !== null) return direct
  const common = range.commonAncestorContainer
  const element = common instanceof Element ? common : common.parentElement
  const own = element?.closest<HTMLElement>(`[${PLAN_BLOCK_ATTR}]`)
  if (own) return planBlockIndexOf(own)
  if (root === null) return null
  for (const block of root.querySelectorAll<HTMLElement>(`[${PLAN_BLOCK_ATTR}]`)) {
    if (range.intersectsNode(block)) {
      const index = planBlockIndexOf(block)
      if (index !== null) return index
    }
  }
  return null
}

/** One-line quote for the feedback message; whitespace normalized, capped. */
function quoteForFeedback(quote: string): string {
  const flat = normalizeAnnotationQuote(quote)
  if (flat.length <= MAX_QUOTE_CHARS) return flat
  return `${flat.slice(0, MAX_QUOTE_CHARS - 1).trimEnd()}…`
}

/** Compose the `revise` feedback string from the reviewer's inline comments
 *  and the free-form overall feedback. With no commented annotations the
 *  overall text passes through unchanged (the pre-annotation contract, so a
 *  plain "Request changes" send stays byte-identical). */
export function composePlanReviewFeedback(
  annotations: readonly PlanAnnotation[],
  overall: string,
): string {
  const overallText = overall.trim()
  const comments = annotations
    .map((a) => ({ quote: quoteForFeedback(a.quote), comment: a.comment.trim() }))
    .filter((a) => a.comment !== '')
  if (comments.length === 0) return overallText
  const blocks: string[] = []
  comments.forEach((a, index) => {
    blocks.push(`${index + 1}. On: "${a.quote}"\n${a.comment}`)
  })
  let composed = `Plan annotations:\n\n${blocks.join('\n\n')}`
  if (overallText !== '') composed += `\n\nOverall feedback:\n${overallText}`
  return composed
}

// ── Highlight re-anchoring ──────────────────────────────────────────────
//
// The highlight is derived from (block, quote) rather than a stored DOM
// Range, so it also survives the dialog unmounting on minimize/reopen.

function boundaryOf(node: Node | null): ' ' | '' {
  if (!(node instanceof Element)) return ''
  if (PROJECTED_CELL_TAGS.has(node.tagName)) return ' '
  return PROJECTED_BLOCK_TAGS.has(node.tagName) ? ' ' : ''
}

/** Renderer chrome the visible-text projection drops (mirrors
 *  utils/text-selection.ts so a quote matches the text the user saw). */
function skippedElement(element: Element): boolean {
  if (element.matches('.katex-mathml, .sr-only, [hidden], [data-text-interaction-exclude]')) return true
  return element.matches('[aria-hidden="true"]') && !element.matches('.katex-html')
}

interface CharPosition {
  readonly node: Text
  readonly offset: number
}

interface BlockProjection {
  text: string
  positions: (CharPosition | null)[]
}

function projectBlock(block: HTMLElement): BlockProjection {
  let text = ''
  const positions: (CharPosition | null)[] = []
  const pushSpace = () => {
    if (text === '' || text.endsWith(' ')) return
    text += ' '
    positions.push(null)
  }
  const pushChars = (node: Text) => {
    const value = node.data
    for (let offset = 0; offset < value.length; offset++) {
      const ch = value[offset]!
      if (/\s/u.test(ch)) {
        pushSpace()
      } else {
        text += ch
        positions.push({ node, offset })
      }
    }
  }
  const walk = (element: Element) => {
    let previous: Node | null = null
    for (const child of element.childNodes) {
      if (boundaryOf(previous) !== '' || boundaryOf(child) !== '') pushSpace()
      if (child.nodeType === Node.TEXT_NODE) {
        pushChars(child as Text)
      } else if (child instanceof Element && !skippedElement(child)) {
        walk(child)
      }
      previous = child
    }
  }
  walk(block)
  return { text, positions }
}

/** Re-find a quoted passage inside a rendered plan block and return the DOM
 *  range covering it. Whitespace in both the quote and the block is
 *  normalized to single spaces so a selection spanning inline elements still
 *  matches. Returns null when the passage is not in this block (e.g. the
 *  selection spanned several blocks). */
export function findQuoteRange(block: HTMLElement, quote: string): Range | null {
  const target = normalizeAnnotationQuote(quote)
  if (target === '') return null
  const { text, positions } = projectBlock(block)
  const at = text.indexOf(target)
  if (at < 0) return null
  let first = at
  while (first < at + target.length && positions[first] == null) first++
  let last = at + target.length - 1
  while (last >= first && positions[last] == null) last--
  const start = positions[first]
  const end = positions[last]
  if (start == null || end == null) return null
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset + 1)
  return range
}

// Every mounted annotated surface (the review dialog + any transcript plan
// card) publishes its highlight ranges under the one shared registry name;
// this map unions them so one surface mounting/unmounting never clobbers the
// other's highlights.
const highlightOwners = new Map<string, Range[]>()

/** Publish one surface's highlight ranges (owner = a stable per-surface key,
 *  e.g. React useId). Empty ranges remove the owner. No-op where the CSS
 *  Custom Highlight API is unavailable. */
export function setPlanHighlightRanges(owner: string, ranges: readonly Range[]): void {
  const support = resolveHighlightSupport()
  if (support === null) return
  if (ranges.length === 0) highlightOwners.delete(owner)
  else highlightOwners.set(owner, [...ranges])
  const all = [...highlightOwners.values()].flat()
  if (all.length === 0) support.registry.delete(PLAN_HIGHLIGHT_NAME)
  else support.registry.set(PLAN_HIGHLIGHT_NAME, new support.HighlightCtor(...all))
}

/** Highlight registry surface we use (CSS Custom Highlight API — unavailable
 *  in some test DOMs and older browsers; callers no-op there). */
export interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void
  delete(name: string): void
}

/** Resolve the browser's highlight registry + constructor, or null when the
 *  platform does not support the CSS Custom Highlight API. */
export function resolveHighlightSupport(): {
  registry: HighlightRegistryLike
  HighlightCtor: new (...ranges: Range[]) => unknown
} | null {
  if (typeof CSS === 'undefined') return null
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
  if (registry == null || typeof HighlightCtor !== 'function') return null
  return { registry, HighlightCtor }
}
