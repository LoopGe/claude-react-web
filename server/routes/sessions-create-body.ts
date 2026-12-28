// POST /sessions create-body validation and whitelist helpers.
// Extracted from routes/sessions.ts so create-body narrowing stays isolated from route wiring.

import type { Options } from '../../shared/sdk-shapes/index.js'
import { TRANSCRIPT_DETAIL_MODES, isTranscriptDetailMode } from '../../shared/transcript-detail.js'
import { isValidEffortId } from '../../shared/model-capability.js'
import { coerceTaskBudget } from '../persistence.js'
import { coerceThinkingSetting } from '../../shared/session-info.js'
import { coerceToolProfile } from '../../shared/tool-profile.js'
import { isBlockedEnvVar } from '../session-env.js'

/** Create-body shape with the two app-level preset fields. `Options` must stay
 *  untouched (vendored SDK shapes); `preset`/`presetRevision` are stripped from
 *  the SDK payload in session-manager's spawn funnel. */
export type PresetCreateBody = Partial<Options> & {
  cwd?: string
  provider?: string
  enabledMcpServers?: string[]
  enabledPlugins?: string[]
  firstPartyTools?: Record<string, boolean>
  preset?: string
  presetRevision?: string
}

/** Validate an optional string-array field (e.g. `enabledMcpServers`,
 *  `enabledPlugins`). Returns an error string if present-but-malformed, or
 *  null if absent or a valid string[]. Guards against a string being passed
 *  where an array is expected — callers iterate the result, and a stray
 *  string would otherwise be split character-by-character. */
export function validateStringArray(fieldName: string, value: unknown): string | null {
  if (value == null) return null
  if (!Array.isArray(value) || !value.every((s) => typeof s === 'string')) {
    return `${fieldName} must be an array of strings`
  }
  return null
}

/** Validate the optional `enabledMcpServers` field shared by the create and
 *  dynamic-MCP routes. See {@link validateStringArray}. */
export function validateEnabledMcpServers(value: unknown): string | null {
  return validateStringArray('enabledMcpServers', value)
}

/** Validate the optional `enabledPlugins` field on POST /sessions. See
 *  {@link validateStringArray}. */
export function validateEnabledPlugins(value: unknown): string | null {
  return validateStringArray('enabledPlugins', value)
}

/** Validate the optional `env` field accepted by session creation. The SDK
 *  expects a string-to-string map for subprocess environment overrides; reject
 *  malformed input instead of letting object spread coerce arrays/strings into
 *  numeric env var names or pass non-string values to the child process. */
export function validateEnv(value: unknown): string | null {
  if (value == null) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    return 'env must be an object with string values'
  }
  for (const [key, envValue] of Object.entries(value)) {
    if (typeof envValue !== 'string') {
      return `env.${key} must be a string`
    }
    if (isBlockedEnvVar(key)) {
      return `env.${key} is not allowed — overriding this variable is blocked for security`
    }
  }
  return null
}

/** Every POST /sessions body field that may reach `sm.create` — i.e. every
 *  field the app's own client sends (NewSessionForm / NewSessionDialog,
 *  the restart flow in App.tsx, new-like-this), or that the route itself
 *  injects onto `rest` before narrowing (mcpServers / enabledMcpServers /
 *  enabledPlugins). `env`, `joinGroupOf` and `evictingSource` are
 *  destructured out by the route before narrowing and never reach here.
 *
 *  Anything else is DROPPED (not a 400): a stale tab or older client still
 *  sending a removed key keeps working, while SDK Options the UI never sets
 *  (`pathToClaudeCodeExecutable`, `executable`, `extraArgs`, `spawnClaudeCodeProcess`,
 *  …) can no longer be injected from a request body. A NEW create-time field
 *  must be added here or it is silently dropped — including the per-session
 *  UI prefs, which must stay on all three carry paths (see AGENTS.md). */
const CREATE_BODY_FIELDS = new Set([
  'provider', 'cwd', 'model', 'profileId', 'agent', 'title',
  'permissionMode', 'systemPrompt',
  'betas', 'additionalDirectories', 'effort', 'effortLevel', 'thinking',
  'fallbackModel', 'maxTurns', 'maxBudgetUsd', 'taskBudget',
  'tools', 'allowedTools', 'disallowedTools', 'toolAliases', 'toolConfig',
  'includePartialMessages', 'includeHookEvents', 'settings',
  'cliDebug', 'firstPartyTools',
  'showPinnedUserMessage', 'autoRecap', 'transcriptDetail', 'pinned',
  'mcpServers', 'enabledMcpServers', 'enabledPlugins',
  'isolateWorktree',
  // App-level preset snapshot. Set by the route after a successful resolution;
  // stripped before the SDK payload in session-manager's spawn funnel.
  'preset', 'presetRevision',
])

/** Whitelist + validate the fields that flow from POST /sessions into the SDK
 *  spawn (the provider copies them into its own spawn options). The manager
 *  historically accepted the whole body via a blind `as Options` cast, so a
 *  malformed value (e.g. `maxTurns: "abc"`) leaked into the subprocess, and any
 *  SDK Option — including the executable path — was settable by the caller.
 *  Only CREATE_BODY_FIELDS survive (unknown keys are dropped and reported in
 *  `dropped`); the known fields are narrowed to the SDK's documented shapes. */
export function narrowCreateBody(body: Record<string, unknown>): { ok: true; value: Record<string, unknown>; dropped: string[] } | { ok: false; error: string } {
  // `rest` is a fresh object holding ONLY whitelisted keys; every check below
  // operates on it, never on the caller's body.
  const rest: Record<string, unknown> = {}
  const dropped: string[] = []
  for (const [key, value] of Object.entries(body)) {
    if (CREATE_BODY_FIELDS.has(key)) rest[key] = value
    else dropped.push(key)
  }
  const stringFields = ['cwd', 'model', 'title', 'profileId', 'provider', 'fallbackModel', 'preset', 'presetRevision']
  for (const name of stringFields) {
    const v = rest[name]
    if (v !== undefined && typeof v !== 'string') {
      return { ok: false, error: `${name} must be a string` }
    }
  }
  // `systemPrompt` accepts the SDK's three documented shapes: a plain string,
  // a string[] (dynamic-boundary form), or the `{ type: 'preset', ... }`
  // object form. Reject numbers/booleans/null that would otherwise reach the
  // subprocess, but don't refuse valid documented options.
  const sp = rest.systemPrompt
  if (sp !== undefined && sp !== null
    && typeof sp !== 'string'
    && !(Array.isArray(sp) && sp.every((s) => typeof s === 'string'))
    && !(typeof sp === 'object' && !Array.isArray(sp))) {
    return { ok: false, error: 'systemPrompt must be a string, a string[], or a preset object' }
  }
  for (const name of ['betas', 'additionalDirectories']) {
    const err = validateStringArray(name, rest[name])
    if (err) return { ok: false, error: err }
  }
  for (const name of ['includePartialMessages', 'includeHookEvents', 'isolateWorktree']) {
    const v = rest[name]
    if (v !== undefined && typeof v !== 'boolean') {
      return { ok: false, error: `${name} must be a boolean` }
    }
  }
  // Tool-surface fields are spawn-time SDK Options. Validate shape so a
  // malformed value (e.g. tools: "Bash") is a 400 instead of leaking into the
  // CLI arg builder. `tools` is special-cased because the SDK accepts BOTH a
  // string[] and a `{ type: 'preset', preset: 'claude_code' }` object — the
  // per-session coerce only knows the string[] form, which would wrongly
  // reject the valid preset object.
  const toolFields = ['tools', 'allowedTools', 'disallowedTools', 'toolAliases', 'toolConfig'] as const
  if (toolFields.some((k) => rest[k] !== undefined)) {
    const tools = rest.tools
    if (tools !== undefined) {
      const t = tools as { type?: unknown; preset?: unknown }
      // Only the single documented preset value is accepted; anything else
      // shaped like {type:'preset'} (omitted/unknown preset) is rejected here
      // rather than forwarding a spawn-time failure to the SDK.
      const isPreset = typeof tools === 'object' && tools !== null
        && t.type === 'preset' && t.preset === 'claude_code'
      if (!isPreset && (!Array.isArray(tools) || tools.some((x) => typeof x !== 'string'))) {
        return { ok: false, error: 'tools must be a string[] or { type: "preset", preset: "claude_code" }' }
      }
    }
    // The remaining fields ride the same strict coerce as the per-session
    // /tool-profile route (string[] vars + plain-object maps)
    const profile = coerceToolProfile({
      allowedTools: rest.allowedTools,
      disallowedTools: rest.disallowedTools,
      toolAliases: rest.toolAliases,
      toolConfig: rest.toolConfig,
    })
    if (profile === null) {
      return {
        ok: false,
        error: 'allowedTools/disallowedTools must be string[]; toolAliases/toolConfig must be plain objects',
      }
    }
  }
  const maxTurns = rest.maxTurns
  if (maxTurns !== undefined && (typeof maxTurns !== 'number' || !Number.isFinite(maxTurns))) {
    return { ok: false, error: 'maxTurns must be a finite number' }
  }
  const effort = rest.effortLevel
  if (effort !== undefined && (typeof effort !== 'string' || !isValidEffortId(effort))) {
    return { ok: false, error: 'effortLevel must be a valid reasoning level id' }
  }
  // `effortLevel` is shape-checked here; the manager validates the id against
  // the created session's resolved model. `effort` (Options.effort) is the
  // create-time alias and is validated the same way by the manager.
  if (rest.effort !== undefined && rest.effort !== null && typeof rest.effort !== 'string') {
    return { ok: false, error: 'effort must be a string' }
  }
  const maxBudgetUsd = rest.maxBudgetUsd
  if (maxBudgetUsd !== undefined && (typeof maxBudgetUsd !== 'number' || !Number.isFinite(maxBudgetUsd))) {
    return { ok: false, error: 'maxBudgetUsd must be a finite number' }
  }
  const taskBudget = rest.taskBudget
  if (taskBudget === null) {
    // JSON bodies cannot express undefined; treat an explicit null as "unset"
    // rather than letting a null reach sdkOptions.
    delete rest.taskBudget
  } else if (taskBudget !== undefined && coerceTaskBudget(taskBudget) === undefined) {
    return { ok: false, error: 'taskBudget.total must be a finite positive number' }
  }
  // The auto-compact window rides `settings.autoCompactWindow` (the spawn
  // channel — the top-level key it replaced was dropped from the whitelist
  // above). Validate it where it lives now: a malformed value must be a 400,
  // not a silent drop paired with a raw value leaking into the CLI's
  // settings parser.
  const settingsAcw = (rest.settings as { autoCompactWindow?: unknown } | undefined)?.autoCompactWindow
  if (
    settingsAcw !== undefined && settingsAcw !== null
    && (typeof settingsAcw !== 'number' || !Number.isFinite(settingsAcw) || settingsAcw <= 0)
  ) {
    return { ok: false, error: 'settings.autoCompactWindow must be a finite number > 0' }
  }
  if (rest.cliDebug !== undefined && typeof rest.cliDebug !== 'boolean') {
    return { ok: false, error: 'cliDebug must be a boolean' }
  }
  // App-level `thinking` field (SDK ThinkingConfig shape, forwarded verbatim
  // to Options.thinking at spawn). coerceThinkingSetting accepts the three
  // documented variants; anything else is a 400 instead of reaching the CLI.
  if (rest.thinking !== undefined && rest.thinking !== null && coerceThinkingSetting(rest.thinking) === undefined) {
    return { ok: false, error: "thinking must be {type:'adaptive'} | {type:'disabled'} | {type:'enabled', budgetTokens?: number}" }
  }
  // App-level `firstPartyTools` map (per-first-party-server enable/disable
  // chosen at create time — NOT an SDK Options key; snapshotMeta ignores it
  // and the claude provider whitelists what reaches the subprocess). Values
  // must be booleans; unknown server names are tolerated and stored verbatim
  // (injection looks up overrides by registry name — the same lenient
  // pattern as the per-session toggle route).
  if (rest.firstPartyTools !== undefined && rest.firstPartyTools !== null) {
    const fpt = rest.firstPartyTools
    if (typeof fpt !== 'object' || Array.isArray(fpt)) {
      return { ok: false, error: 'firstPartyTools must be an object of booleans' }
    }
    for (const [name, value] of Object.entries(fpt)) {
      if (typeof value !== 'boolean') {
        return { ok: false, error: `firstPartyTools.${name} must be a boolean` }
      }
    }
  }
  // Create-time per-session UI prefs (app-level, NOT SDK Options). The restart
  // flow sends these so the replacement session keeps the panel's overrides
  // instead of silently reverting to the global defaults. Absent = inherit
  // (never `null` — that form belongs to the /prefs route).
  for (const name of ['showPinnedUserMessage', 'autoRecap', 'pinned']) {
    const v = rest[name]
    if (v !== undefined && typeof v !== 'boolean') {
      return { ok: false, error: `${name} must be a boolean` }
    }
  }
  if (rest.transcriptDetail !== undefined && !isTranscriptDetailMode(rest.transcriptDetail)) {
    return { ok: false, error: `transcriptDetail must be one of ${TRANSCRIPT_DETAIL_MODES.join(', ')}` }
  }
  return { ok: true, value: rest, dropped }
}
