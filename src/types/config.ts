import type { SkillLoadMode } from '../../shared/skills'
import type { ModelCapabilityDeclaration } from '../../shared/model-capability'
import type { ProviderProtocol } from '../../shared/profile'
import { DEFAULT_ROW_GAP, type RowGapPreset } from '../../shared/row-gap'
import { DEFAULT_TEXT_SPACING, type TextSpacingPreset } from '../../shared/text-spacing'
import { DEFAULT_FONT_SIZE, type FontSizePreset } from '../../shared/font-size'
import { DEFAULT_ANIMATION_SPEED, type AnimationSpeedPreset } from '../../shared/animation-speed'
import { DEFAULT_LOCALE_PREFERENCE, isLocalePreference, type LocalePreference } from '../../shared/i18n/locales'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import type { SandboxMode } from '../../shared/sandbox'
import { DEFAULT_TRANSCRIPT_DETAIL, isTranscriptDetailMode } from '../../shared/transcript-detail'
import type { SessionInfo } from '../types'

// ---------------------------------------------------------------------------
// Canonical preference contract
//
// One shape for the server-backed global UI preferences. ConfigResponse and
// FullServerConfig inherit from it so the wire types and the UI consumers
// never drift. `firstPartyTools` stays optional on every shape: its presence
// (and reference identity) is meaningful — `undefined` means "no structured
// default yet, fall back to live tool status", while an empty object means
// "every first-party server defaults to disabled".
// ---------------------------------------------------------------------------

/** The complete set of server-backed global UI preferences. Every field is
 *  required on the full config (`FullServerConfig extends GlobalPrefs`); the
 *  lightweight `ConfigResponse` makes them all optional via
 *  `Partial<GlobalPrefs>`. `firstPartyTools` is the only optional field on
 *  `GlobalPrefs` itself. */
export interface GlobalPrefs {
  showPinnedUserMessage: boolean
  autoRecap: boolean
  /** Global transcript detail preset; sessions may override it. */
  transcriptDetail: TranscriptDetailMode
  rowGap: RowGapPreset
  textSpacing: TextSpacingPreset
  fontSize: FontSizePreset
  animationSpeed: AnimationSpeedPreset
  /** Interface language: `'auto'` (follow the environment) or a locale id.
   *  Global-only and host-stored, so every browser and device pointing at this
   *  server renders the same language. Never per-session: a transcript half in
   *  one language is worse than the wrong language everywhere. */
  language: LocalePreference
  firstPartyTools?: Record<string, { enabled: boolean }>
}

/** The subset of GlobalPrefs that a session can override. Presets
 *  (rowGap/textSpacing/fontSize/animationSpeed) are global-only — they never
 *  enter SessionPrefs. */
export type SessionPrefs = Pick<
  GlobalPrefs,
  'showPinnedUserMessage' | 'autoRecap' | 'transcriptDetail'
>

/** The appearance slice of GlobalPrefs — everything except `firstPartyTools`
 *  (which has its own independent save path). The settings modal stages the
 *  narrower `ModalAppearancePrefs`; the display presets in this type are
 *  owned by the header Theme popover. */
export type AppearancePrefs = Omit<GlobalPrefs, 'firstPartyTools'>

/** The four display presets owned by the header Theme popover. They stay part
 *  of `GlobalPrefs` (App applies them document-wide), but their controls live
 *  outside the settings modal so the popover can read and patch them as one
 *  unit. */
export type DisplayPresetPrefs = Pick<
  GlobalPrefs,
  'rowGap' | 'textSpacing' | 'fontSize' | 'animationSpeed'
>

/** The settings modal's staged slice: `AppearancePrefs` minus the four display
 *  presets owned by the Theme popover. Narrowing the type makes a
 *  reintroduced preset patch a compile error rather than a value that stages
 *  but is never written. */
export type ModalAppearancePrefs = Omit<AppearancePrefs, keyof DisplayPresetPrefs>

/** Shipped defaults for every appearance field. Typed as `AppearancePrefs`
 *  (no `firstPartyTools`) and assignable to `GlobalPrefs` since
 *  `firstPartyTools` is optional. The settings modal starts from the narrower
 *  `DEFAULT_MODAL_APPEARANCE` instead. */
export const DEFAULT_GLOBAL_PREFS: AppearancePrefs = {
  showPinnedUserMessage: true,
  autoRecap: true,
  transcriptDetail: DEFAULT_TRANSCRIPT_DETAIL,
  rowGap: DEFAULT_ROW_GAP,
  textSpacing: DEFAULT_TEXT_SPACING,
  fontSize: DEFAULT_FONT_SIZE,
  animationSpeed: DEFAULT_ANIMATION_SPEED,
  language: DEFAULT_LOCALE_PREFERENCE,
}

/** Resolve a full `GlobalPrefs` from a partial config body. Each field uses
 *  `?? DEFAULT_GLOBAL_PREFS.<field>` so an explicit `false` is preserved
 *  (nullish coalescing only falls through on `null`/`undefined`) while an
 *  absent field inherits the default. `firstPartyTools` is passed through
 *  as-is — `undefined` stays `undefined`. */
export function globalPrefsFromConfig(config: Partial<GlobalPrefs>): GlobalPrefs {
  return {
    showPinnedUserMessage: config.showPinnedUserMessage ?? DEFAULT_GLOBAL_PREFS.showPinnedUserMessage,
    autoRecap: config.autoRecap ?? DEFAULT_GLOBAL_PREFS.autoRecap,
    transcriptDetail: isTranscriptDetailMode(config.transcriptDetail)
      ? config.transcriptDetail
      : DEFAULT_GLOBAL_PREFS.transcriptDetail,
    rowGap: config.rowGap ?? DEFAULT_GLOBAL_PREFS.rowGap,
    textSpacing: config.textSpacing ?? DEFAULT_GLOBAL_PREFS.textSpacing,
    fontSize: config.fontSize ?? DEFAULT_GLOBAL_PREFS.fontSize,
    animationSpeed: config.animationSpeed ?? DEFAULT_GLOBAL_PREFS.animationSpeed,
    // Wire/disk value is untrusted (hand-edited config.json, an older server
    // that never sends the field), so narrow instead of trusting the cast:
    // an unknown string must not become a locale id downstream.
    language: isLocalePreference(config.language) ? config.language : DEFAULT_GLOBAL_PREFS.language,
    firstPartyTools: config.firstPartyTools,
  }
}

/** Extract the settings modal's staged slice from a full config. Reuses the
 *  same field mapping as `globalPrefsFromConfig`; `firstPartyTools` and the
 *  four display presets (owned by the Theme popover) are dropped so the
 *  modal's state never carries values it does not render or write. */
export function appearanceFromFullConfig(config: FullServerConfig): ModalAppearancePrefs {
  const g = globalPrefsFromConfig(config)
  return {
    showPinnedUserMessage: g.showPinnedUserMessage,
    autoRecap: g.autoRecap,
    transcriptDetail: g.transcriptDetail,
    language: g.language,
  }
}

/** Initial staged state for the settings modal — the fields it owns. */
export const DEFAULT_MODAL_APPEARANCE: ModalAppearancePrefs = {
  showPinnedUserMessage: DEFAULT_GLOBAL_PREFS.showPinnedUserMessage,
  autoRecap: DEFAULT_GLOBAL_PREFS.autoRecap,
  transcriptDetail: DEFAULT_GLOBAL_PREFS.transcriptDetail,
  language: DEFAULT_GLOBAL_PREFS.language,
}

/** Shallow scalar equality plus reference identity for `firstPartyTools`.
 *  Used by App's `setGlobalPrefs` guard so an unchanged /config refresh
 *  preserves object identity and avoids re-rendering every panel. */
export function sameGlobalPrefs(a: GlobalPrefs, b: GlobalPrefs): boolean {
  return (
    a.showPinnedUserMessage === b.showPinnedUserMessage &&
    a.autoRecap === b.autoRecap &&
    a.transcriptDetail === b.transcriptDetail &&
    a.rowGap === b.rowGap &&
    a.textSpacing === b.textSpacing &&
    a.fontSize === b.fontSize &&
    a.animationSpeed === b.animationSpeed &&
    a.language === b.language &&
    a.firstPartyTools === b.firstPartyTools
  )
}

/** Resolve the effective per-session preferences. A session-level boolean
 *  override (including explicit `false`) wins; `undefined` inherits the
 *  global value. Only the `SessionPrefs` fields are resolved — presets are
 *  global-only and read directly off `GlobalPrefs` where needed. */
export function resolveSessionPrefs(
  session: SessionInfo,
  globalPrefs: GlobalPrefs,
): SessionPrefs {
  return {
    showPinnedUserMessage: session.showPinnedUserMessage ?? globalPrefs.showPinnedUserMessage,
    autoRecap: session.autoRecap ?? globalPrefs.autoRecap,
    transcriptDetail: session.transcriptDetail ?? globalPrefs.transcriptDetail,
  }
}

// ---------------------------------------------------------------------------
// Wire types (config responses)
// ---------------------------------------------------------------------------

/** Client-side mirror of a provider profile. */
export interface ProviderProfile {
  id: string
  name: string
  authTokenMasked?: string
  baseUrl: string
  /** Wire dialect; the server always resolves it (absent → 'anthropic'). */
  protocol?: ProviderProtocol
  modelList: string[]
  modelContextWindows?: Record<string, number>
  modelCapabilities?: Record<string, ModelCapabilityDeclaration>
  /** Route ceiling/default for the per-request output cap. Absent/0 = follow
   *  the global `ConfigResponse.maxOutputTokens`. */
  maxOutputTokens?: number
  /** Exact request model id → output cap. */
  modelMaxOutputTokens?: Record<string, number>
  recapModel: string
  isActive: boolean
}

export interface Defaults {
  cwd?: string
  model?: string
}

/** Lightweight config returned by GET /api/config (startup). Inherits every
 *  pref field as optional from `Partial<GlobalPrefs>`; the non-pref fields
 *  (configured, defaults, models, …) stay declared here. `appToolsGit` is
 *  the legacy boolean form kept alongside the structured `firstPartyTools`
 *  map — GET /config folds it in at load. */
export interface ConfigResponse extends Partial<GlobalPrefs> {
  configured?: boolean
  /** True when at least one profile carries an auth token (`configured`
   *  itself reflects the ACTIVE profile only). Keeps the client's setup gate
   *  from re-entering the first-run wizard when the user switches to a
   *  tokenless profile while another profile is still configured. */
  hasAnyConfiguredProfile?: boolean
  /** Effective default provider for new sessions — auth-aware server default
   *  (`native` when an API token is configured, else `claude`), read live.
   *  Absent on a legacy server; consumers fall back to `claude`. */
  defaultProvider?: string
  defaults: Defaults
  models?: string[]
  /** Active profile's canonical model capability declarations (for model metadata). */
  modelCapabilities?: Record<string, ModelCapabilityDeclaration>
  /** Active profile's per-model context-window overrides (for the picker flyout). */
  modelContextWindows?: Record<string, number>
  maxGroupPanels?: number
  maxUploadBytes?: number
  /** Internal cap on the total size of pasted images in one message (bytes).
   *  NOT a user setting — these bytes ride the buffered JSON message body. */
  maxPastedImageBytes?: number
  /** Global default for the first-party `git-tools` git MCP server (legacy
   *  single-entry form; `firstPartyTools` is the structured map). */
  appToolsGit?: boolean
  /** Currently active profile id (multi-profile mode). */
  activeProfileId?: string
  /** Currently active profile name (display only). */
  activeProfileName?: string
}

/** Full config returned by GET /api/config/full (settings modal). Inherits
 *  every pref field (required, except `firstPartyTools` which is optional)
 *  from `GlobalPrefs`; the non-pref fields stay declared here. */
export interface FullServerConfig extends GlobalPrefs {
  configured?: boolean
  authTokenMasked?: string
  baseUrl: string
  modelList: string[]
  recapModel: string
  maxUploadBytes: number
  maxPastedImageBytes?: number
  /** Process-sandbox mode; server default workspace-write. */
  sandbox?: { mode: SandboxMode }
  historyCap: number
  maxGroupPanels: number
  workingStuckMs: number
  logToFile?: boolean
  /** Empty string when the user hasn't configured a registry — the
   *  update checker treats that as "disabled". */
  updateCheckRegistry: string
  skillLoadMode: SkillLoadMode
  enabledSkills: string[]
  /** Global default for the first-party `git-tools` git MCP server (legacy
   *  single-entry form). */
  appToolsGit: boolean
  /** Enable shadow-repo file snapshots. Default: true. */
  fileSnapshots: boolean
  /** Maximum bytes per untracked file the sidecar ingests per capture.
   *  Default: 2 MiB. */
  fileSnapshotsMaxUntrackedBytes: number
  defaults: Defaults
  /** All provider profiles (multi-profile mode). Undefined when profiles are disabled. */
  profiles?: ProviderProfile[]
  /** The currently active profile id. */
  activeProfileId?: string
}
