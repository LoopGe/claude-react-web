// Plugin-contributed mention sources (`@<plugin-prefix><id>`).
//
// The fourth mention family, and the first one a plugin owns. Contract:
// docs/superpowers/specs/2026-12-02-plugin-mention-sources-contract.md.
//
// This module is browser-safe and pure: the manifest declares the prefix, the
// scanner finds tokens, the host validates candidate items and formats the
// token the composer inserts. All IO (candidate fetch, resolution) lives
// server-side behind the plugin RPC boundary.

import type { LocalizedText } from './localized-text.js'

/** Per-source budgets. The host enforces these regardless of what a plugin
 *  returns; a plugin may return less, never more. */
export const MENTION_SOURCE_LIMITS = {
  /** Chars the user may type after `@<prefix>` before the query is cut. */
  queryMax: 200,
  /** Candidates kept per source per request. */
  items: 12,
  /** Token payload id. */
  idMax: 200,
  labelMax: 120,
  descriptionMax: 160,
  /** Resolved text injected per mention, after escaping. */
  textBytes: 8 * 1024,
  titleMax: 80,
  sourceTitleMax: 60,
} as const

/** Prefixes the built-in families already claim. A plugin may not take them:
 *  `@agent:` / `@plugin:` are action directives and `@url:` / session tokens
 *  belong to the payload pipeline. */
export const RESERVED_MENTION_PREFIXES = ['agent:', 'plugin:', 'url:', 'session:'] as const

/** `jira:`, `linear-x:` — lowercase, up to 16 chars, always ending in `:`. */
export const MENTION_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,15}:$/u
/** A complete id (validation). Anchored: a partial match is not an id. */
export const MENTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+%#-]{0,199}$/u
/** The id RUN inside prose (collection): longest prefix at the caret. */
const MENTION_ID_RUN = /^[A-Za-z0-9][A-Za-z0-9._:/+%#-]*/u

/** What a manifest's `contributes.mentionSources` entry declares. */
export interface PluginMentionSourceContribution {
  /** `<pluginId>.<name>` */
  id: string
  /** `@` + prefix + id is the token shape. */
  prefix: string
  /** Menu group header / envelope section heading. */
  title: LocalizedText
  icon?: string
  when?: string
  order?: number
}

// ── Host→plugin mention RPC params ─────────────────────────────────────
//
// Two fixed host→plugin methods, called only for plugins that declare
// `contributes.mentionSources`. Not palette commands: the plugin id is implied
// by the peer, `sourceId` picks which of its sources is asking. Contract:
// docs/superpowers/specs/2026-12-02-plugin-mention-sources-contract.md.

export interface MentionsCandidatesParams {
  sourceId: string
  /** What the user typed after `@<prefix>`, already capped by the host. */
  query: string
  limit: number
  /** Session whose composer opened the menu. */
  sessionId?: string
  /** Reserved: the host has no workspace at this layer and does not populate
   *  it today; a plugin must not depend on it. */
  cwd?: string
}

export interface MentionsResolveParams {
  sourceId: string
  /** Candidate id (the token payload). */
  id: string
  /** The exact draft span, so the plugin can echo it. */
  token: string
  /** Target session, passed by the send pipeline. */
  sessionId?: string
  /** Reserved and unpopulated, same as the candidates side. */
  cwd?: string
}

/** One row the plugin offers while the user types. */
export interface PluginMentionCandidate {
  id: string
  label: string
  description?: string
}

/** `mentions.candidates` response. */
export interface PluginMentionCandidatesResult {
  items: PluginMentionCandidate[]
}

/** `mentions.resolve` request/response. */
export interface PluginMentionResolveResult {
  title?: string
  text: string
}

export function isValidMentionPrefix(prefix: unknown): prefix is string {
  return (
    typeof prefix === 'string' &&
    MENTION_PREFIX_PATTERN.test(prefix) &&
    !(RESERVED_MENTION_PREFIXES as readonly string[]).includes(prefix)
  )
}

export function isValidMentionId(id: unknown): id is string {
  return typeof id === 'string' && MENTION_ID_PATTERN.test(id)
}

/** The draft token for a candidate. Typed-only, never a chip. */
export function formatPluginMention(prefix: string, id: string): string {
  return `@${prefix}${id}`
}

/** A whole `@<lowercase-prefix>:<non-space tail>` word, i.e. the shape of any
 *  source token (plugin or reserved). The composer's tokenizer uses this to
 *  keep source tokens out of the file-chip grammar: the server resolves them
 *  at send time, and a chip would claim a path that does not exist.
 *
 *  Lowercase-only on purpose: a Windows drive (`@C:\x`) is not a source, and
 *  every legal prefix is lowercase by `MENTION_PREFIX_PATTERN`. Mirrors
 *  `isUrlMentionWord`/`isActionMentionWord`; no source list needed, so the
 *  tokenizer stays free of server state and the same token resolves identically
 *  before and after the catalog loads. */
const PLUGIN_MENTION_WORD = /^@[a-z][a-z0-9-]{0,15}:[^\s]+$/u

export function isPluginMentionWord(word: string): boolean {
  return PLUGIN_MENTION_WORD.test(word)
}

/** Normalise a plugin's candidate list: drop malformed items, dedupe by id,
 *  cap the count. Never throws — a malformed payload is simply empty. */
export function sanitizeMentionCandidates(raw: unknown, limit: number = MENTION_SOURCE_LIMITS.items): PluginMentionCandidate[] {
  if (!raw || typeof raw !== 'object') return []
  const items = (raw as { items?: unknown }).items
  if (!Array.isArray(items)) return []
  const out: PluginMentionCandidate[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const { id, label, description } = item as { id?: unknown; label?: unknown; description?: unknown }
    if (!isValidMentionId(id)) continue
    if (typeof label !== 'string' || label.trim() === '') continue
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: label.slice(0, MENTION_SOURCE_LIMITS.labelMax),
      ...(typeof description === 'string' && description !== ''
        ? { description: description.slice(0, MENTION_SOURCE_LIMITS.descriptionMax) }
        : {}),
    })
    if (out.length >= limit) break
  }
  return out
}

/** Ids stop at trailing sentence punctuation: `@jira:PROJ-1.` is the ref
 *  `PROJ-1`, not `PROJ-1.`. */
const TRAILING_PUNCTUATION = /[.,;:!?]$/u

/** A trailing id char that only belongs to prose is dropped; `:` stays inside
 *  ids (namespaced keys) unless it is the last char. */
function trimId(id: string): string {
  let out = id
  while (out.length > 0 && TRAILING_PUNCTUATION.test(out)) out = out.slice(0, -1)
  return out
}

/** Tokens for ONE source, in document order, deduped by id and capped.
 *  A repeated `@jira:PROJ-1` must not cost a second RPC or a quota slot: the
 *  first occurrence wins, exactly like the session and URL collectors. Ids are
 *  case-sensitive — the plugin owns its key space. */
export function collectPluginMentionRefs(
  text: string,
  prefix: string,
  limit = 3,
): Array<{ id: string; token: string; index: number; length: number }> {
  if (limit <= 0) return []
  const trigger = `@${prefix}`
  const out: Array<{ id: string; token: string; index: number; length: number }> = []
  const seen = new Set<string>()
  let from = 0
  while (out.length < limit) {
    const pos = text.indexOf(trigger, from)
    if (pos < 0) break
    from = pos + trigger.length
    // Word boundary before `@`: start of text, whitespace, or a Han char (CJK
    // has no spaces); `mail@jira:x` is not a mention.
    const prev = pos === 0 ? '' : text[pos - 1]!
    if (prev !== '' && !/\s/u.test(prev) && !/\p{Script=Han}/u.test(prev)) continue
    const rest = text.slice(from)
    const match = MENTION_ID_RUN.exec(rest)
    if (match === null) continue
    const id = trimId(match[0])
    if (id === '') continue
    const token = `${trigger}${id}`
    // Advance past THIS token whether or not it is a duplicate, or the next
    // indexOf could land back inside the same id.
    from = pos + token.length
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, token, index: pos, length: token.length })
  }
  return out
}

/** Cheap pre-check for a send: does the text contain any source trigger? */
export function mayContainPluginMention(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => text.includes(`@${prefix}`))
}
