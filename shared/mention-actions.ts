// Action mentions: `@agent:<name>`, `$<skill>`, `@plugin:<name>`.
//
// The third family in the mention architecture (spec §2). Unlike payload
// mentions, an action does not inject material — it REWRITES the user's token
// into an instruction ("use the Agent tool with name X"), and the model decides
// what to do. There is no routing plane behind it: `RunAsAgentControl` already
// phrases "run as agent X" as a prompt preamble, and a mention type must not
// invent control the runtime does not have.
//
// Grammar decisions (grounded in what the catalogs actually contain):
// - Names are matched against the LIVE catalog, not by a generic `\S+` run.
//   Agent definition names are free-form (spaces, punctuation, CJK), plugin
//   names come from marketplace manifests, skill names are ASCII. Validating
//   against the catalog is what keeps `$HOME`, `$5` and an email's `@agent:`
//   from being rewritten: an unknown name simply stays literal prose (spec §8).
// - Longest catalog name wins (`plugin:skill` beats `plugin`).
// - A quoted form (`@agent:"code reviewer"`) covers names with spaces; the
//   unquoted form requires a word boundary before the trigger and no
//   name-continuation character after the match.
// - At most ACTION_MENTION_LIMIT actions per message, first mention wins; the
//   extras stay literal (deterministic, and the send never fails).
//
// Browser-safe and dependency-free apart from the session token scanner (both
// shared, both pure): the client uses `isActionMentionWord` to keep these words
// out of the file-chip grammar, the server rewrites them.

import { messageInertRegions } from './quote-run'
import { findSessionMentions } from './session-mention'

export const AGENT_MENTION_PREFIX = '@agent:'
export const PLUGIN_MENTION_PREFIX = '@plugin:'
export const SKILL_MENTION_TRIGGER = '$'

/** One per-message cap across action kinds (mirrors the payload cap's spirit:
 *  a bounded rewrite, not an unbounded preamble). */
export const ACTION_MENTION_LIMIT = 3

export type ActionMentionKind = 'agent' | 'skill' | 'plugin'

export interface ActionMention {
  kind: ActionMentionKind
  /** Catalog name, exactly as the catalog spells it. */
  name: string
  /** Exact draft span (the token plus any quoting), removed by the rewrite. */
  text: string
  /** Start offset in the draft the span was found in. */
  index: number
  length: number
}

export interface ActionCatalogs {
  /** Enabled agent-definition names. */
  agents?: readonly string[]
  /** Discovered skill names (`plugin:skill` forms included). */
  skills?: readonly string[]
  /** Enabled plugin names (manifest names, not `name@marketplace` keys). */
  plugins?: readonly string[]
  /** One-line descriptions for those plugins, keyed by the same manifest name
   *  (phase 7.8). Best-effort and menu-only: `rewriteActionMentions` never reads
   *  it, and an absent map simply means the picker shows the kind label. */
  pluginDescriptions?: Readonly<Record<string, string>>
  /** MCP server NAMES a plugin declares in its `.mcp.json` (phase 7.9), keyed
   *  the same way. Names only — never a command line — and menu-only. */
  pluginMcpServers?: Readonly<Record<string, readonly string[]>>
  /** One-line descriptions for skills, keyed by skill name (phase 7.9). Same
   *  contract as `pluginDescriptions`: optional, best-effort, menu-only. */
  skillDescriptions?: Readonly<Record<string, string>>
}

/** True for a word that LOOKS like an action token (`@agent:…` / `@plugin:…`).
 *  The composer uses this to keep the word out of the file-mention chip
 *  grammar: a typed action stays plain text until the server rewrites it,
 *  exactly like `@url:` (spec §5 typed-only sources). */
export function isActionMentionWord(word: string): boolean {
  return word.startsWith(AGENT_MENTION_PREFIX) || word.startsWith(PLUGIN_MENTION_PREFIX)
}

/** Compose the draft token a picker inserts for a catalog entry. Skills use the
 *  bare `$` trigger; agents/plugins use their `@` prefix. A name with whitespace
 *  takes the quoted form, which is the shape the scanner reads back verbatim.
 *  A name that itself contains `"` cannot be quoted (the scanner would stop at
 *  that quote), so it stays unquoted — the scanner matches it by prefix, spaces
 *  included. Only a name STARTING with `"` has no representable form; the
 *  catalog endpoint omits those rather than offering a dead token. */
export function formatActionMention(kind: ActionMentionKind, name: string): string {
  if (kind === 'skill') return `${SKILL_MENTION_TRIGGER}${name}`
  const prefix = kind === 'agent' ? AGENT_MENTION_PREFIX : PLUGIN_MENTION_PREFIX
  if (!/\s/u.test(name) || name.includes('"')) return `${prefix}${name}`
  return `${prefix}"${name}"`
}

const NAME_CONTINUATION = /[\p{L}\p{N}_-]/u
const HAN = /\p{Script=Han}/u

/** A trigger is only a mention at a word boundary (spec §4: `email@x` must
 *  not open the menu, `US$100` must not name a skill). CJK text has no spaces,
 *  so a Han character counts as a boundary too — `用$pdf处理` should mention
 *  the skill, while `US$100` stays prose. */
function atBoundary(text: string, index: number): boolean {
  if (index === 0) return true
  const prev = text[index - 1]!
  return /\s/.test(prev) || HAN.test(prev)
}

function longestFirst(names: readonly string[]): string[] {
  return [...names].filter((name) => name.length > 0).sort((a, b) => b.length - a.length)
}

/** Match one catalog name at `start`, longest first. A quoted span
 *  (`"code reviewer"`) is matched verbatim; an unquoted one must not run into
 *  a name-continuation character (so `@agent:foo` never splits `foo-bar`). */
function nameAt(
  text: string,
  start: number,
  names: readonly string[],
): { name: string; length: number } | null {
  if (text[start] === '"') {
    const close = text.indexOf('"', start + 1)
    if (close < 0) return null
    const name = text.slice(start + 1, close)
    return names.includes(name) ? { name, length: close - start + 1 } : null
  }
  for (const name of names) {
    if (!text.startsWith(name, start)) continue
    const after = text[start + name.length]
    // Han does not continue a name: `$pdf处理` is a skill plus prose, and a
    // hard stop would make CJK sentences unable to mention anything. Catalog
    // names that do contain Han still match by longest-first.
    if (after !== undefined && NAME_CONTINUATION.test(after) && !HAN.test(after)) continue
    return { name, length: name.length }
  }
  return null
}

function collectKind(
  text: string,
  kind: ActionMentionKind,
  trigger: string,
  names: readonly string[],
): ActionMention[] {
  if (names.length === 0) return []
  const ordered = longestFirst(names)
  const hits: ActionMention[] = []
  let from = 0
  while (true) {
    const pos = text.indexOf(trigger, from)
    if (pos < 0) break
    from = pos + trigger.length
    if (!atBoundary(text, pos)) continue
    const start = pos + trigger.length
    const match = nameAt(text, start, ordered)
    if (match === null) continue
    const spanEnd = start + match.length
    hits.push({
      kind,
      name: match.name,
      text: text.slice(pos, spanEnd),
      index: pos,
      length: spanEnd - pos,
    })
  }
  return hits
}

/** Exact draft spans that are already a complete mention: a structured session
 *  token's label may legitimately contain `$pdf` or `@agent:x`, and a quoted
 *  file path may contain `$`. Rewriting there would corrupt the payload token,
 *  so those ranges are never scanned for actions. Inert material is added for
 *  the same reason plus one more: the user did not type it as a request — a
 *  passage they quoted, or a fenced code block they pasted, must survive verbatim
 *  (spec §13.6). */
function protectedSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = findSessionMentions(text).map((mention) => ({
    start: mention.index,
    end: mention.index + mention.length,
  }))
  for (const match of text.matchAll(/@"[^"\n]+"/g)) {
    spans.push({ start: match.index!, end: match.index! + match[0].length })
  }
  return [...spans, ...messageInertRegions(text)]
}

function insideSpan(spans: ReadonlyArray<{ start: number; end: number }>, pos: number): boolean {
  return spans.some((span) => pos >= span.start && pos < span.end)
}

/** Every action mention the catalogs recognize, in document order, deduped by
 *  kind+name and capped at `limit` (first mention wins). */
export function findActionMentions(
  text: string,
  catalogs: ActionCatalogs,
  options: { limit?: number; exclude?: ReadonlySet<string> } = {},
): ActionMention[] {
  const limit = options.limit ?? ACTION_MENTION_LIMIT
  if (limit <= 0) return []
  if ((catalogs.agents?.length ?? 0) + (catalogs.skills?.length ?? 0) + (catalogs.plugins?.length ?? 0) === 0) {
    return []
  }
  const spans = protectedSpans(text)
  const hits = [
    ...collectKind(text, 'agent', AGENT_MENTION_PREFIX, catalogs.agents ?? []),
    ...collectKind(text, 'skill', SKILL_MENTION_TRIGGER, catalogs.skills ?? []),
    ...collectKind(text, 'plugin', PLUGIN_MENTION_PREFIX, catalogs.plugins ?? []),
  ]
    .filter((hit) => !insideSpan(spans, hit.index))
    .sort((a, b) => a.index - b.index)

  const out: ActionMention[] = []
  const seen = new Set<string>()
  for (const hit of hits) {
    const key = `${hit.kind}:${hit.name}`
    if (seen.has(key) || options.exclude?.has(key)) continue
    seen.add(key)
    out.push(hit)
    if (out.length >= limit) break
  }
  return out
}

/** Remove the applied spans. Reverse walk keeps earlier offsets valid. A
 *  token wedged between two spaces consumes ONE of them, so `ask @agent:x now`
 *  reads back as `ask now` instead of a double gap. No action = byte-identical
 *  input; with actions, edge whitespace is trimmed (a token at the start or
 *  end otherwise leaves a stray gap). */
export function stripActionMentions(text: string, mentions: readonly ActionMention[]): string {
  if (mentions.length === 0) return text
  let out = text
  for (let i = mentions.length - 1; i >= 0; i--) {
    const mention = mentions[i]!
    let length = mention.length
    if (out[mention.index - 1] === ' ' && out[mention.index + length] === ' ') length += 1
    out = out.slice(0, mention.index) + out.slice(mention.index + length)
  }
  if (out.trim() === '') return ''
  return out.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '')
}

/** Find and remove in one call — the send path's view. `exclude` carries
 *  actions already applied to an earlier text block, so a content array with
 *  several text blocks still applies each (kind, name) once. */
export function rewriteActionMentions(
  text: string,
  catalogs: ActionCatalogs,
  options: { limit?: number; exclude?: ReadonlySet<string> } = {},
): { text: string; applied: ActionMention[] } {
  const applied = findActionMentions(text, catalogs, options)
  return { text: stripActionMentions(text, applied), applied }
}
