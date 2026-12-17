// Per-session catalog of local SKILL.md skills.
//
// The SDK/CLI resolves skill visibility in two layers:
//   1. the spawn policy (`Options.skills`) — a hard context filter: an
//      unlisted skill is hidden from the model's listing and refused by the
//      Skill tool, no matter what any later override says;
//   2. `Settings.skillOverrides` — per-skill corrections applied on top of the
//      spawn default ('on' | 'name-only' | 'user-invocable-only' | 'off').
//
// This catalog reproduces exactly that so the prompt section, the command
// catalog, the Skill tool and user `/name` expansion all agree on one answer
// for a given skill.

import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import {
  DEFAULT_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH,
  MAX_SKILL_BYTES,
  MIN_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH,
} from '../../../shared/skills.js'
import type { SkillRecord, SkillScope } from '../../../shared/skills.js'
import { createLogger } from '../../log.js'
import { estimateText } from './estimate.js'
import type { NativeSkillPort } from './ports.js'
import { renderNativeSkillBody } from './skill-render.js'

const log = createLogger('native-skills')

/** The CLI caps the model-facing skill listing at ~1% of the context window.
 *  The session multiplies its resolved window by this fraction and pushes the
 *  result through {@link NativeSkillCatalog.setListingBudget}. */
export const LISTING_BUDGET_FRACTION = 0.01

/** Fallback budget until the first context-window resolve:
 *  floor(200000 × LISTING_BUDGET_FRACTION). A LOCAL constant — this module is
 *  neutral core and must not import the model-context/model-discovery side. */
const DEFAULT_LISTING_BUDGET_TOKENS = 2000

/** The CLI's per-skill listing states (`Settings.skillOverrides` values). */
export type NativeSkillState = 'on' | 'name-only' | 'user-invocable-only' | 'off'

/** One entry of the `/` command catalog. `builtin` is reserved for the
 *  session's own commands; local skills never set it. */
export interface NativeSkillCommand {
  name: string
  description: string
  argumentHint: string
  builtin?: boolean
}

interface CatalogEntry {
  record: SkillRecord
  /** Full cached SKILL.md document. Canonical rendering happens against this
   *  same snapshot when a view is queried. */
  document: string
}

export interface NativeSkillView {
  section(): string
  /** Structured model-facing catalog entries after policy + budget, plus
   *  whether the last discovery was incomplete. */
  catalog(): NativeSkillCatalogData
  /** The skill body with the invocation's positional arguments substituted;
   *  omitted args render the unsubstituted canonical body. */
  bodyOf(name: string, args?: string): { text: string; isError?: boolean }
  expand?(name: string, args?: string): { name: string; body: string } | null
  commands(): NativeSkillCommand[]
  /** The policy-applied listing behind `section()`: every model-listable
   *  skill with its exact rendered line, plus the catalog's total entry
   *  count (listed + hidden). Reads the same snapshot the section renders. */
  listing(): { total: number; listed: Array<{ name: string; source: SkillScope; line: string }> }
}

export interface NativeSkillCatalogEntry {
  name: string
  /** Normalized/capped description; empty for name-only entries. */
  description: string
}

export interface NativeSkillCatalogData {
  entries: NativeSkillCatalogEntry[]
  lines: string[]
  incomplete: boolean
}

interface CatalogRow {
  name: string
  source: SkillScope
  description: string
  line: string
  described: boolean
}

/** Invocation-capable view returned by the catalog. The base interface keeps
 *  listing-only consumers source-compatible while this surface makes `expand`
 *  mandatory for slash turns and every other invocation caller. */
export type NativeSkillInvocationView = NativeSkillView & {
  expand(name: string, args?: string): { name: string; body: string } | null
}

export class NativeSkillCatalog {
  private cwd: string | undefined
  private readonly skillPort: NativeSkillPort
  /** The contributed skill records for this session (composed by the host's
   *  contribution sources). The catalog never resolves third-party content
   *  itself; the port applies the writable-root dedupe. Replaced by the
   *  session before each reload. */
  private contributedSkills: readonly SkillRecord[] = []
  /** Spawn `Options.skills`. `undefined` keeps the CLI default: every skill
   *  listed by name only. */
  private policy: string[] | 'all' | undefined
  private overrides: Record<string, NativeSkillState> = {}
  private entries: CatalogEntry[] = []
  private byName = new Map<string, CatalogEntry>()
  private nextGeneration = 0
  private committedGeneration = 0
  /** Token cap for the model-facing listing, refreshed by the session from
   *  its resolved context window. The default holds until the first resolve. */
  private listingBudget = DEFAULT_LISTING_BUDGET_TOKENS
  /** Per-description character cap; the session pushes the live config value. */
  private descriptionMaxLength = DEFAULT_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH
  /** True when the last discovery pass could not check every skill root/file. */
  private incomplete = false

  constructor(cwd: string | undefined, skillPort: NativeSkillPort) {
    this.cwd = cwd
    this.skillPort = skillPort
  }

  /** Re-point project-scope discovery at a new launch directory. Takes effect
   *  on the next `reload()`; the committed snapshot stands until then. */
  setCwd(cwd: string | undefined): void {
    this.cwd = cwd
  }

  /** Store the spawn policy. Does not touch discovered skills — state is
   *  resolved lazily, so calls may precede or follow `reload()`. */
  configure(skills: string[] | 'all' | undefined): void {
    this.policy = Array.isArray(skills) ? [...skills] : skills
  }

  /** Replace the contributed skill set for the NEXT reload (the session feeds
   *  it from the same contribution snapshot as its command pass). Discovered
   *  entries are untouched until then, same lazy contract as `configure`. */
  setContributionSkills(skills: readonly SkillRecord[]): void {
    this.contributedSkills = skills
  }

  /** Replace the override layer (a `Settings.skillOverrides` snapshot).
   *  Passing `{}` restores the spawn default for every skill. */
  applyOverrides(overrides: Record<string, NativeSkillState>): void {
    this.overrides = { ...overrides }
  }

  /** Set the token cap for the model-facing listing (the session pushes
   *  floor(contextWindow × LISTING_BUDGET_FRACTION) after each resolve).
   *  `section()` stays synchronous and reads this configured value. */
  setListingBudget(tokens: number): void {
    this.listingBudget = tokens
  }

  /** Set the per-description character cap (config skillCatalogDescriptionMaxLength). */
  setDescriptionMaxLength(maxLength: number): void {
    this.descriptionMaxLength = Number.isFinite(maxLength)
      ? Math.max(MIN_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH, Math.trunc(maxLength))
      : DEFAULT_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH
  }

  /** Whether the last discovery pass could not check every skill root/file. */
  isIncomplete(): boolean {
    return this.incomplete
  }

  /** Re-read every skill root and cache each valid skill's body. */
  async reload(): Promise<void> {
    const generation = ++this.nextGeneration
    const listing = await this.skillPort.listSkills(this.cwd, this.contributedSkills)
    let incomplete = listing.incomplete === true
    const { skills } = listing
    // The skill port's listSkills returns the four writable roots in dedup
    // order — agents-user, user, agents-project, project — so a later record
    // wins: project .claude > project .agents > user .claude > user .agents
    // (client-native wins a level, project wins over user).
    // Invalid records are dropped BEFORE the dedupe, so a broken project skill
    // leaves a valid user skill of the same name in place.
    const byName = new Map<string, SkillRecord>()
    for (const record of skills) {
      if (record.valid) byName.set(record.name, record)
    }
    const entries: CatalogEntry[] = []
    for (const record of byName.values()) {
      let document: string
      try {
        // The port's listSkills already rejects oversized files; a file that
        // grew since then is skipped rather than failing the whole catalog.
        const stat = await fs.stat(record.path)
        if (stat.size > MAX_SKILL_BYTES) {
          incomplete = true
          continue
        }
        document = await fs.readFile(record.path, 'utf8')
      } catch (err) {
        // Deleted or made unreadable between the listing and this read. Skip
        // just this record like the oversized case: rejecting the pass would
        // leave `skillsReady` rejected for every later turn.
        log.warn(`reload: skipping unreadable skill ${record.name} (${record.path}):`, err)
        incomplete = true
        continue
      }
      entries.push({ record, document })
    }
    entries.sort((a, b) => a.record.name.localeCompare(b.record.name))
    if (generation <= this.committedGeneration) return
    this.entries = entries
    this.byName = new Map(entries.map((entry) => [entry.record.name, entry]))
    this.incomplete = incomplete
    this.committedGeneration = generation
  }

  /** An immutable view over the CURRENT cached entries and overrides. A turn
   *  takes this after its discovery await so a later reload cannot mix a new
   *  prompt section or Skill-tool body with the invocation it already stored. */
  snapshot(policy?: readonly string[] | 'all'): NativeSkillInvocationView {
    const snapshot = new NativeSkillCatalog(this.cwd, this.skillPort)
    snapshot.contributedSkills = this.contributedSkills
    snapshot.overrides = { ...this.overrides }
    snapshot.entries = [...this.entries]
    snapshot.byName = new Map(this.byName)
    snapshot.listingBudget = this.listingBudget
    snapshot.descriptionMaxLength = this.descriptionMaxLength
    snapshot.incomplete = this.incomplete
    return snapshot.view(policy)
  }

  /** A scoped policy over the same discovery cache. The view reads the
   *  catalog's current entries on every call, so reloads are visible without
   *  another disk scan. */
  view(policy?: readonly string[] | 'all'): NativeSkillInvocationView {
    const scopedPolicy = Array.isArray(policy) ? [...policy] : policy
    return {
      section: () => this.sectionFor(scopedPolicy),
      catalog: () => this.catalogFor(scopedPolicy),
      bodyOf: (name, args) => this.bodyOfFor(name, scopedPolicy, args),
      expand: (name, args) => this.expandFor(name, scopedPolicy, args),
      commands: () => this.commandsFor(scopedPolicy),
      listing: () => this.listingFor(scopedPolicy),
    }
  }

  /** The `<available_skills>` block, or `''` when nothing is listable. */
  section(): string {
    return this.view(this.policy).section()
  }

  /** The `/` command catalog: everything the user can still type. */
  commands(): NativeSkillCommand[] {
    return this.view(this.policy).commands()
  }

  /** Body for the model-facing Skill tool, with the invocation's positional
   *  arguments substituted. Refused unless the skill is model-listable
   *  (`disable-model-invocation` is clamped out of that set by
   *  {@link stateOf}). */
  bodyOf(name: string, args = ''): { text: string; isError?: boolean } {
    return this.view(this.policy).bodyOf(name, args)
  }

  /** Body for a user `/name args` turn, with the arguments substituted. Works
   *  for every state except `off`, and ignores `disable-model-invocation`
   *  (that flag governs the model only). */
  expand(name: string, args = ''): { name: string; body: string } | null {
    return this.view(this.policy).expand(name, args)
  }

  /** The ONE budgeted listing renderer behind `sectionFor`, `catalogFor` and
   *  `listingFor`, so the prompt section, structured catalog and per-skill
   *  rows can never drift — under budget or not. Renders the full lines, then
   *  while the section exceeds the budget converts the LAST still-described
   *  row (entries are alphabetical, so this is reverse alphabetical) to its
   *  name-only line. A skill NAME is never dropped: at the name-only floor
   *  the section is best-effort over budget. Name-only (default) listings
   *  carry no descriptions, so the budget is a no-op for them. */
  private catalogRows(policy: readonly string[] | 'all' | undefined): CatalogRow[] {
    const rows: CatalogRow[] = []
    for (const entry of this.entries) {
      const state = this.stateOf(entry, policy)
      if (state !== 'on' && state !== 'name-only') continue
      const described = state === 'on'
      const description = described
        ? catalogDescription(entry.record.description, this.descriptionMaxLength)
        : ''
      rows.push({
        name: entry.record.name,
        source: entry.record.scope,
        description,
        line: described && description !== '' ? `- ${entry.record.name}: ${description}` : `- ${entry.record.name}`,
        described,
      })
    }
    while (estimateText(sectionTextOf(rows.map((row) => row.line))) > this.listingBudget) {
      let last = -1
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].described) {
          last = i
          break
        }
      }
      if (last === -1) break
      rows[last].description = ''
      rows[last].line = `- ${rows[last].name}`
      rows[last].described = false
    }
    return rows
  }

  private sectionFor(policy: readonly string[] | 'all' | undefined): string {
    return sectionTextOf(this.catalogRows(policy).map((row) => row.line))
  }

  private catalogFor(policy: readonly string[] | 'all' | undefined): NativeSkillCatalogData {
    const rows = this.catalogRows(policy)
    return {
      entries: rows.map(({ name, description }) => ({ name, description })),
      lines: rows.map((row) => row.line),
      incomplete: this.incomplete,
    }
  }

  private listingFor(policy: readonly string[] | 'all' | undefined): {
    total: number
    listed: Array<{ name: string; source: SkillScope; line: string }>
  } {
    return {
      total: this.entries.length,
      listed: this.catalogRows(policy).map(({ name, source, line }) => ({ name, source, line })),
    }
  }

  private commandsFor(policy: readonly string[] | 'all' | undefined): NativeSkillCommand[] {
    const out: NativeSkillCommand[] = []
    for (const entry of this.entries) {
      if (this.stateOf(entry, policy) === 'off') continue
      if (entry.record.userInvocable === false) continue
      // Plugin-scope commands carry a leading `(plugin) ` tag so the picker
      // groups them by owning plugin (`pluginTagOf`). The model-facing listing
      // (`sectionFor`) stays plain — the tag is a user-surface affordance only.
      const description = entry.record.scope === 'plugin'
        ? `(${entry.record.plugin}) ${entry.record.description}`
        : entry.record.description
      out.push({
        name: entry.record.name,
        description,
        argumentHint: entry.record.argumentHint ?? '',
      })
    }
    return out
  }

  private bodyOfFor(name: string, policy: readonly string[] | 'all' | undefined, args = ''): { text: string; isError?: boolean } {
    const entry = this.byName.get(name)
    if (!entry) return unknownSkill(name)
    const state = this.stateOf(entry, policy)
    if (state !== 'on' && state !== 'name-only') return unknownSkill(name)
    return { text: this.canonicalBodyOf(entry, args) }
  }

  private expandFor(name: string, policy: readonly string[] | 'all' | undefined, args = ''): { name: string; body: string } | null {
    const entry = this.byName.get(name)
    if (!entry) return null
    if (this.stateOf(entry, policy) === 'off') return null
    if (entry.record.userInvocable === false) return null
    return { name: entry.record.name, body: this.canonicalBodyOf(entry, args) }
  }

  private canonicalBodyOf(entry: CatalogEntry, args = ''): string {
    return renderNativeSkillBody({
      directory: entry.record.baseDir ?? dirname(entry.record.path),
      document: entry.document,
      args,
    })
  }

  private stateOf(entry: CatalogEntry, policy: readonly string[] | 'all' | undefined): NativeSkillState {
    const name = entry.record.name
    let base: NativeSkillState
    if (policy === 'all') {
      base = 'on'
    } else if (Array.isArray(policy)) {
      // The spawn allowlist is a hard context filter — an excluded skill can
      // never be re-enabled by an override.
      if (!policy.includes(name)) return 'off'
      base = 'on'
    } else {
      base = 'name-only'
    }
    const effective = this.overrides[name] ?? base
    // `disable-model-invocation: true` clamps the skill to
    // 'user-invocable-only' in the CLI: it is never listed for the model and
    // no 'on'/'name-only' override can lift that. An explicit 'off' still
    // hides it from the user surfaces too.
    if (entry.record.disableModelInvocation === true && effective !== 'off') return 'user-invocable-only'
    return effective
  }
}

/** The `<available_skills>` wrapper shared by the budget loop's pricing and
 *  the rendered section, so the estimate prices exactly what is emitted. */
function sectionTextOf(lines: readonly string[]): string {
  if (lines.length === 0) return ''
  return `<available_skills>\n${lines.join('\n')}\n</available_skills>`
}

/** Collapse whitespace and cap one catalog description (DSH semantics:
 *  normalized first, then truncated with a three-dot suffix). Characters are
 *  counted as Unicode code points so CJK/emoji are never split. */
function catalogDescription(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  const chars = Array.from(normalized)
  return chars.length <= maxLength ? normalized : `${chars.slice(0, maxLength - 3).join('')}...`
}

function unknownSkill(name: string): { text: string; isError: true } {
  return { text: `unknown skill: ${name}`, isError: true }
}
