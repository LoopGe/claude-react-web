// Client-side "local commands" — slash commands the browser intercepts and
// handles itself instead of forwarding to the SDK as a normal user message.
//
// Why this exists: most slash commands (e.g. /init, /review, /compact) are
// real SDK / plugin commands and must be POSTed through to the `claude`
// subprocess. But a few actions are purely UI-level (e.g. /resume, which
// should pop the in-app resume picker scope to the current panel). Those are
// registered here and matched in Chat.send() before any network call.
//
// /compact is deliberately NOT local: it passes through as a plain user
// message and the CLI runs its native in-place compact (probe-verified —
// SDK streaming mode executes the prompt as a command and emits
// system/compact_boundary, keeping pre-compact history in the same session).
// The app-side summarize+clear-with-seed flow is /handoff — a local command
// that POSTs /sessions/:id/handoff (SessionManager.compact()) and swaps the
// panel X → Y like /clear. Both entry points share one implementation; they
// differ in where the compact happens (CLI in-place vs app-side continuation
// session).
//
// Extensibility: to add a new local command, append an entry to LOCAL_COMMANDS
// and (if it needs a new capability) widen LocalCommandContext. The
// interception/transport wiring in Chat/ChatPanel/App does not need to change.

import type { SlashCommand } from './types'
import type { ChatKey } from '../shared/i18n/dictionaries/en/chat'

/** Capabilities a local command can invoke. Owned by App, threaded down to
 *  each Chat panel. Grows as new local commands need new actions. */
/** Tabs of the session SettingsPanel a local command can deep-link to. A
 *  deliberately NARROW SUBSET of SettingsTab in components/SettingsPanel.tsx
 *  (only tabs some local command actually targets) — not a mirror of it, so
 *  adding a panel tab does not imply a member here. */
export type SettingsTabName = 'general' | 'context' | 'hooks' | 'plugins' | 'mcp'

export interface ClearSessionOptions {
  deleteTranscript?: boolean
}

export interface LocalCommandContext {
  /** Session id of the panel the command was type in. */
  sessionId: string
  /** The merged slash-command list (local + SDK) for the panel the command
   *  was type in. Used by /help to populate the help dialog. */
  commands: SlashCommand[]
  /** Open the resume picker so the chosen historical session REPLACES the
   *  given panel (not a new panel). `panelSessionId` is the slot to replace. */
  requestResumeForPanel: (panelSessionId: string) => void
  /** Open this panel's settings overlay and switch it to the given tab. */
  openSettingsTab: (panelSessionId: string, tab: SettingsTabName) => void
  /** Open the in-app help dialog, listing the given slash commands plus the
   *  global keyboard shortcuts. */
  showHelp: (commands: SlashCommand[]) => void
  /** Clear this session's conversation context via the server control path. */
  clearSession: (sessionId: string, opts?: ClearSessionOptions) => void
  /** `/handoff` this panel — POST /sessions/:id/handoff (summarize + spawn a
   *  fresh seeded continuation session Y) and swap X → Y like /clear.
   *  Required (like /clear) so a missing pass-through fails loudly rather
   *  than silently swallowing `/handoff`. */
  handoffSession: (sessionId: string) => void
}

export interface LocalCommand {
  name: string
  /** Resolved by the render site (`chat` namespace) so the picker and the
   *  help dialog follow the active locale. */
  descriptionKey: ChatKey
  argumentHint?: string
  aliases?: string[]
  run: (ctx: LocalCommandContext) => void
}

export const LOCAL_COMMANDS: LocalCommand[] = [
  {
    name: 'resume',
    descriptionKey: 'localCommand.resume',
    run: (ctx) => ctx.requestResumeForPanel(ctx.sessionId),
  },
  {
    name: 'mcp',
    descriptionKey: 'localCommand.mcp',
    run: (ctx) => ctx.openSettingsTab(ctx.sessionId, 'mcp'),
  },
  {
    name: 'help',
    descriptionKey: 'localCommand.help',
    run: (ctx) => ctx.showHelp(ctx.commands),
  },
  {
    name: 'clear',
    descriptionKey: 'localCommand.clear',
    aliases: ['reset', 'new'],
    run: (ctx) => ctx.clearSession(ctx.sessionId),
  },
  {
    name: 'clear-permanent',
    descriptionKey: 'localCommand.clearPermanent',
    run: (ctx) => ctx.clearSession(ctx.sessionId, { deleteTranscript: true }),
  },
  {
    name: 'handoff',
    descriptionKey: 'localCommand.handoff',
    run: (ctx) => ctx.handoffSession(ctx.sessionId),
  },
]

/** Match a composed message against the local command registry.
 *
 *  Strict matching: trims, requires a leading '/', then compares ONLY the
 *  first whitespace-delimited token (minus the slash) against each command's
 *  name/aliases. This deliberately avoids a loose `startsWith('/')` prefix
 *  test so real SDK/plugin commands (/init, /review, …) and anything that
 *  merely starts with a slash still fall through to the SDK. */
export function matchLocalCommand(text: string): LocalCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const token = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase()
  if (!token) return null
  return (
    LOCAL_COMMANDS.find(
      (c) => c.name.toLowerCase() === token || c.aliases?.some((a) => a.toLowerCase() === token),
    ) ?? null
  )
}
