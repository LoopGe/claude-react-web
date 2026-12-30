/**
 * Placeholder bookkeeping for long pastes (and the legacy quote side-map
 * shape read by draft migration).
 *
 * A paste that exceeds the collapse threshold is replaced in the input by a
 * `[Pasted text #N +X lines]` reference; the real text lives in a side map
 * keyed by N and is spliced back in on send, so the model receives the pasted
 * text rather than the placeholder.
 *
 * Quotes are NOT composer placeholders anymore: they live as cards above the
 * editor (`PendingQuote`), outside the draft string (opencode's composer
 * model). The legacy `[Quote #N]` labels + `kind:'quote'` side-map entries are
 * still parsed by draft migration (`chat-drafts.ts` → `migrateLegacyQuoteDraft`).
 *
 * Ported from Claude Code's `src/history.ts`.
 */

import { MENTION_PATTERN_G, parseFileMention } from '../../shared/file-mention'
import { findSessionMentions } from '../../shared/session-mention'
import { isUrlMentionWord } from '../../shared/url-mention'
import { isActionMentionWord } from '../../shared/mention-actions'
import { isPluginMentionWord } from '../../shared/app-plugins/mention-sources'
import { insideInertRegion, messageInertRegions } from '../../shared/quote-run'

/** The grammar's quoted alternative (`@"[^"\n]+"`): a COMPLETE quoted mention.
 *  Used to tell a settled `@"…"` span from an open-quote opener fragment that the
 *  unquoted alternative also matches. Mirrors shared/file-mention's MENTION_SOURCE. */
const CLOSED_QUOTED_MENTION = /^@"[^"\n]+"$/

export type PastedText = {
  id: number
  content: string
  /** Legacy entries persisted before quotes became composer cards may carry
   *  `kind: 'quote'` (+ `comment`); draft migration converts them into pending
   *  quote cards. New writes are always paste entries. */
  kind?: 'paste' | 'quote'
  /** Legacy quote-only comment (read by draft migration). */
  comment?: string
}

export type PastedTextMap = Record<number, PastedText>

export type PastedRef = {
  id: number
  /** The exact matched substring, e.g. `[Pasted text #1 +10 lines]`. */
  match: string
  /** Offset of `match` in the input the refs were parsed from. */
  index: number
}

/**
 * Number of newlines in the text.
 *
 * Deliberate: `"line1\nline2\nline3"` is three lines but reports 2. The count
 * is part of the user-visible `+N lines` label, so it keeps the off-by-one the
 * original shipped with rather than "fixing" it into a mismatch.
 */
export function getPastedTextRefNumLines(text: string): number {
  return (text.match(/\r\n|\r|\n/g) || []).length
}

/**
 * A paste collapses once it reaches this many newlines — the same number the
 * `+N lines` label shows.
 *
 * Claude Code collapses at 2, but that threshold exists to protect the
 * terminal renderer, where any multi-line paste costs a full repaint. This is
 * an ordinary textarea: a few dozen lines display and edit fine, so collapsing
 * that eagerly would just make small snippets annoying to fix.
 */
export const PASTED_TEXT_COLLAPSE_LINES = 15

/**
 * Character cap for a paste that never trips the newline threshold — a single
 * minified line can still be hundreds of KB, and that is the case a controlled
 * textarea handles worst.
 */
export const PASTED_TEXT_COLLAPSE_CHARS = 8_000

/**
 * Normalize a paste before it is measured or stored.
 *
 * Every paste path must run this first: the `+N lines` label is derived from
 * the stored text, so the count and the body have to come from one string.
 * Folding CRLF/CR to LF leaves the newline count unchanged (see the test), so
 * normalizing cannot desync the label.
 *
 * ANSI escapes are deliberately left alone — browser `text/plain` clips don't
 * carry them, and the package that strips them is only a transitive
 * dependency here.
 */
export function normalizePastedText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replaceAll('\t', '    ')
}

export function shouldCollapsePaste(text: string): boolean {
  return (
    getPastedTextRefNumLines(text) >= PASTED_TEXT_COLLAPSE_LINES ||
    text.length > PASTED_TEXT_COLLAPSE_CHARS
  )
}

/**
 * Leading text of every reference. Exported so callers that only need a cheap
 * "is there anything to expand here?" check don't have to run the full regex —
 * a draft write-through runs on every keystroke.
 */
export const PASTED_TEXT_REF_PREFIX = '[Pasted text #'

export function formatPastedTextRef(id: number, numLines: number): string {
  if (numLines === 0) return `[Pasted text #${id}]`
  return `[Pasted text #${id} +${numLines} lines]`
}

/**
 * Find every `[Pasted text #N ...]` reference, in document order.
 *
 * Only the pasted-text kind is matched. This app never emits `[Image #N]` or
 * `[...Truncated text...]`, and matching them would let a user-typed
 * `[Image #1]` collide with pasted text #1 and be spliced with its content.
 */
export function parseReferences(input: string): PastedRef[] {
  const pattern = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g
  return [...input.matchAll(pattern)]
    .map((m) => ({ id: parseInt(m[1] ?? '0', 10), match: m[0], index: m.index! }))
    .filter((ref) => ref.id > 0)
}

/**
 * The separating space a paste-chip insertion appends after its label: one
 * space, unless the following text already starts with whitespace (so a
 * mid-draft insert never doubles the gap).
 */
export function chipTrailingSpace(after: string): string {
  return /^\s/.test(after) ? '' : ' '
}

/**
 * Find every legacy `[Quote #N]` label, in document order. Used ONLY by draft
 * migration (`migrateLegacyQuoteDraft`) — quotes are composer cards now and
 * new drafts never contain these labels. The numeral is canonical
 * (`0|[1-9]\d*`, no leading zeros), exactly what the retired placeholder
 * writer emitted; a non-canonical hand-typed `[Quote #01]` stays ordinary text.
 */
export function parseQuoteReferences(input: string): PastedRef[] {
  const pattern = /\[Quote #(0|[1-9]\d*)\]/g
  return [...input.matchAll(pattern)]
    .map((m) => ({ id: parseInt(m[1] ?? '0', 10), match: m[0], index: m.index! }))
    .filter((ref) => ref.id > 0)
}

/**
 * One piece of composer content: literal text, a collapsed-paste reference, an
 * `@file`/`@folder` mention, or a cross-session reference — the chip kinds the
 * rich editor draws as one atomic element.
 *
 * A mention's `text` is the exact matched substring (its serialized form), so
 * `joinTokens` stays lossless even for a hand-typed backslash path; `path`/`dir`
 * are the normalized facts parsed from it (canonicalization of the TEXT happens
 * at pick time via `formatFileMention`, never here).
 */
export type PastedTextToken =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; id: number; label: string }
  | { kind: 'mention'; text: string; path: string; dir: boolean }
  /** A cross-session reference (`@[Label](claude-session:…)`). Structured and
   *  atomic: never demoted by the caret gate, never a file path. `text` is the
   *  exact serialization; `id` is the identity the server resolves. */
  | { kind: 'session'; text: string; id: string; label: string }

/**
 * Split composer text into literal runs, paste-ref, mention and session tokens.
 *
 * `joinTokens` is its exact inverse, which is what lets a DOM editor round-trip
 * through markup without the canonical string ever losing information: the
 * string stays the single source of truth, and the editor is only a view.
 *
 * All matchers scan the whole string; their hits are merged in document order
 * and a hit that starts inside an earlier token is dropped (first start wins),
 * so the kinds never overlap or double-count. Every token carries its exact
 * UTF-16 span, so `joinTokens(tokenize(s)) === s` holds for any ordering.
 *
 * A mention or session reference that starts inside INERT material — a quoted
 * passage the user typed, or a fenced code block they pasted — is NOT a chip:
 * the send path treats it as prose (spec §13.6), and the editor must not promise
 * a reference the model will never receive. Paste placeholders are left alone:
 * they are the host's own bookkeeping, always resolved at send time.
 */
export function tokenize(text: string): PastedTextToken[] {
  const hits: Array<{ index: number; length: number; token: PastedTextToken }> = []
  for (const ref of parseReferences(text)) {
    hits.push({
      index: ref.index,
      length: ref.match.length,
      token: { kind: 'ref', id: ref.id, label: ref.match },
    })
  }
  const inert = messageInertRegions(text)
  // Structured session references scan FIRST: the file grammar deliberately
  // rejects `@[` now, but keeping this first also makes the precedence explicit
  // instead of relying on "stable sort happened to keep my push order".
  for (const mention of findSessionMentions(text)) {
    if (insideInertRegion(inert, mention.index)) continue
    hits.push({
      index: mention.index,
      length: mention.length,
      token: {
        kind: 'session',
        text: mention.text,
        id: mention.id,
        label: mention.label,
      },
    })
  }
  // matchAll, not .exec/.test on the shared global regex (it carries lastIndex).
  for (const m of text.matchAll(MENTION_PATTERN_G)) {
    // Inert material first: `>` lines the user typed as a quote, and snippets
    // they fenced, are prose the send path keeps literal.
    if (insideInertRegion(inert, m.index!)) continue
    // An open-quote opener (`@"my` in the forming drill `@"my dir/`) is matched
    // by the grammar's UNQUOTED alternative because the quoted alternative needs
    // a closing quote. That fragment is not a mention — it is the head of an
    // unfinished quoted span — so it stays editable text. Without this, the
    // caret gate (which only demotes the token spanning the caret) would chipify
    // `@"my` the moment the caret moved past it into ` dir/`, breaking the
    // folder drill. A COMPLETE quoted span (`@"…"`) is kept: it is a real mention.
    if (m[0].startsWith('@"') && !CLOSED_QUOTED_MENTION.test(m[0])) continue
    // A typed URL reference (`@url:https://…`) is deliberately NOT a chip: it
    // has no pickable candidate and stays readable/editable as plain text, then
    // the server resolves it at send time (spec §5 typed-only sources).
    if (isUrlMentionWord(m[0])) continue
    // Action mentions (`@agent:…`, `@plugin:…`) are the same case with a
    // different consumer: the server rewrites them into an instruction, so they
    // must never become file chips pointing at a nonexistent path.
    if (isActionMentionWord(m[0])) continue
    // Plugin-source tokens (`@jira:PROJ-1`) are the same shape again: the
    // server resolves them through the plugin, so they stay plain text instead
    // of becoming a chip for a path that does not exist.
    if (isPluginMentionWord(m[0])) continue
    // Every remaining hit is exactly one of parseFileMention's two accepted
    // forms (closed quoted span or `@` + non-space run), so this never nulls.
    const parsed = parseFileMention(m[0])!
    hits.push({
      index: m.index!,
      length: m[0].length,
      token: { kind: 'mention', text: m[0], path: parsed.path, dir: parsed.dir },
    })
  }
  hits.sort((a, b) => a.index - b.index)

  const tokens: PastedTextToken[] = []
  let cursor = 0
  for (const hit of hits) {
    if (hit.index < cursor) continue // overlaps an earlier token — first start wins
    if (hit.index > cursor) tokens.push({ kind: 'text', text: text.slice(cursor, hit.index) })
    tokens.push(hit.token)
    cursor = hit.index + hit.length
  }
  if (cursor < text.length) tokens.push({ kind: 'text', text: text.slice(cursor) })
  return tokens
}

/**
 * Inverse of `tokenize`: `joinTokens(tokenize(s)) === s` for any `s`.
 *
 * ref → its label; text/mention/session → their `text` (each IS its serialized
 * form). Every kind concatenates verbatim.
 */
export function joinTokens(tokens: PastedTextToken[]): string {
  let out = ''
  for (const t of tokens) {
    out += t.kind === 'ref' ? t.label : t.text
  }
  return out
}

/**
 * Decide what a clipboard paste should become.
 *
 * The caller inserts/stores `normalized` either way, so the `+N lines` label
 * and the stored body are always derived from the same string. Every composer
 * that supports collapsed pastes goes through here so the threshold and the
 * normalization cannot drift between entry points or between components.
 */
export type PastePlan = {
  collapsed: boolean
  /** Normalized text — what the caller inserts or stores. */
  normalized: string
  /** Newline count of `normalized`, for the reference label. Carried here so
   *  a caller that already planned a paste doesn't re-scan the whole string. */
  numLines: number
}

export function planPaste(raw: string): PastePlan {
  const normalized = normalizePastedText(raw)
  return {
    collapsed: shouldCollapsePaste(normalized),
    normalized,
    numLines: getPastedTextRefNumLines(normalized),
  }
}

/**
 * Splice each paste reference's stored content back into the text.
 *
 * Replacements walk the refs in reverse document order, using offsets computed
 * from the ORIGINAL input. That keeps earlier offsets valid after a later
 * replacement, and means a ref-shaped string *inside* spliced content is never
 * mistaken for a real reference and expanded a second time — a pasted body
 * containing `[Pasted text #N]` keeps that literal. Unresolvable refs (no entry
 * in the map) are left verbatim.
 */
export function expandPastedTextRefs(input: string, texts: PastedTextMap): string {
  const refs = parseReferences(input)
  let expanded = input
  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i]!
    const entry = texts[ref.id]
    // Legacy-kind entries ('quote') are migrated out of the side map, but if
    // one still sits there it must not expand as a paste.
    if (entry === undefined || (entry.kind ?? 'paste') !== 'paste') continue
    const replacement = entry.content
    expanded =
      expanded.slice(0, ref.index) + replacement + expanded.slice(ref.index + ref.match.length)
  }
  return expanded
}
