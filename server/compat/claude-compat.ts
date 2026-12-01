// Claude compatibility seam (plugin-center plan, Phase 0).
//
// This module is the ONE place the host reaches into artifacts that belong to
// the Claude CLI rather than to this app:
//
//   1. config dir     — `<home>/.claude` and its `.config.json`, used ONLY to
//                       locate CLI artifacts (CLAUDE_CONFIG_DIR honoured).
//   2. commands       — `<cwd>/.claude/commands/*.md` + `<userRoot>/commands`.
//   3. memory         — the CLAUDE.md chain (`<configDir>/CLAUDE.md`,
//                       `.claude/CLAUDE.md`, `CLAUDE.local.md`), read parity.
//   4. transcripts    — CLI JSONL: locate, preview, delete, convert to v3,
//                       plus the adopt-on-resume policy.
//
// Phase 0 keeps behaviour identical on purpose: every export below forwards
// to the existing implementation, which stays where it is. Phase 4b moves
// those implementations behind this seam (the adoption pilot owns them),
// so the call sites migrated here never change again.
//
// WHAT THIS SEAM IS NOT
//
// `.claude` is dual-use: the app also OWNS locations under it — the writable
// skills root (`.claude/skills`), managed worktrees (`.claude/worktrees`) and
// the native session logs (`<stateDir>/native-sessions`). Those are app
// features, not CLI compatibility, and must NOT come through here.
// `server/providers/native-resumable-listing.ts` is the sharpest example: it
// is named "resumable" but reads OUR OWN `<stateDir>/native-sessions` rows
// (see its header), so the /resume picker's listing is core, and only the
// legacy CLI transcript path is compat. The guard test
// (`server/compat/claude-compat.test.ts`) pins both directions.

import { claudeConfigDir, claudeUserConfigPath, resolveClaudeUserConfigPath } from '../claude-config-dir.js'
import { discoverCommands, type NativeCommand } from '../providers/native/commands.js'
import { createMemoryReader } from '../providers/native-host-memory.js'
import type { NativeMemoryPort } from '../providers/native/ports.js'
import type { SessionMeta } from '../persistence.js'
import {
  adoptClaudeMetaToNativeIfPossible,
  adoptClaudeSessionToNative,
  convertCliTranscript,
  type AdoptFacts,
  type AdoptResult,
  type ConvertResult,
} from '../providers/native-adopt.js'
import {
  deleteTranscriptFile,
  deleteTranscriptFiles,
  findTranscriptFile,
  readLastUserPrompt,
  type TranscriptFile,
} from '../history-reader.js'

/** Module specifiers this seam is allowed to depend on. The guard test
 *  compares the file's real import list against this set, so growing the
 *  seam is a deliberate edit, never an accident. `persistence.js` is
 *  type-only (the adopt policy's SessionMeta). */
export const CLAUDE_COMPAT_MODULES = [
  '../claude-config-dir.js',
  '../providers/native/commands.js',
  '../providers/native-host-memory.js',
  '../providers/native/ports.js',
  '../persistence.js',
  '../providers/native-adopt.js',
  '../history-reader.js',
] as const

// ── 1. config dir ────────────────────────────────────────────────────

/** The Claude config dir (CLAUDE_CONFIG_DIR override honoured). Compat callers
 *  use it to find CLI artifacts; app-owned `.claude` features must keep
 *  importing `claude-config-dir` directly so the dual-use stays visible. */
export function claudeCompatConfigDir(): string {
  return claudeConfigDir()
}

/** `<configDir>/.config.json` — read for CLI project/theme parity facts. */
export function claudeCompatUserConfigPath(): string {
  return claudeUserConfigPath()
}

/** Pure resolver for the same file, used by the config-override tests. */
export function resolveClaudeCompatUserConfigPath(override: string | undefined, home: string): string {
  return resolveClaudeUserConfigPath(override, home)
}

// ── 2. custom commands ──────────────────────────────────────────────

/** A discovered `*.md` command row. The catalog row type is shared with the
 *  builtin catalog (`native/commands.ts`), which is NOT compat — only the
 *  project/user-root discovery below is. */
export type CliCompatCommand = NativeCommand

/** Discover `<cwd>/.claude/commands` and `<userRoot>/commands`; project wins
 *  on a same-name collision. Builtins are excluded (the caller concatenates
 *  them separately). */
export async function discoverClaudeCompatCommands(cwd: string | undefined, userRoot: string): Promise<CliCompatCommand[]> {
  return discoverCommands(cwd, userRoot)
}

// ── 3. memory compat read ──────────────────────────────────────────

/** CLAUDE.md chain reader as the native provider's memory port. */
export function createClaudeCompatMemoryReader(deps?: { configDir?: string; fsRoot?: string }): NativeMemoryPort {
  return createMemoryReader(deps)
}

// ── 4. CLI transcripts ─────────────────────────────────────────────
//
// The wrappers below have NO production caller yet: they are the entrance the
// Phase 4b adoption pilot will use, landed now so the pilot only ever edits
// this file's implementation, never its own import list. The guard test pins
// the surface (names + module list) so nothing here rots silently.

export type {
  AdoptFacts,
  AdoptResult,
  ConvertResult,
  TranscriptFile,
}

/** Pure CLI-JSONL → v3 event conversion (no disk writes). */
export async function convertClaudeCompatTranscript(lines: readonly unknown[], facts: AdoptFacts): Promise<ConvertResult> {
  return convertCliTranscript(lines, facts)
}

/** Publish a native v3 successor for a CLI transcript. Non-overwriting; the
 *  CLI source is only ever read. */
export async function adoptClaudeCompatSession(opts: { stateDir: string; id: string; cwd?: string }): Promise<AdoptResult> {
  return adoptClaudeSessionToNative(opts)
}

/** Adopt-on-resume policy: decides whether a stored session's CLI transcript
 *  should be converted to a native successor and returns the (possibly
 *  rewritten) meta. The caller still owns the per-id serialization. */
export async function adoptClaudeCompatMetaIfPossible(opts: {
  meta: SessionMeta
  /** The manager's effective default INCLUDING any explicit override. */
  defaultProvider: string
  store: { getDir(): string; upsert(meta: SessionMeta): void }
}): Promise<SessionMeta> {
  return adoptClaudeMetaToNativeIfPossible(opts)
}

/** Locate a CLI transcript by session id (scans every `projects/` dir). */
export async function findClaudeCompatTranscript(sessionId: string, opts?: { strict?: boolean }): Promise<TranscriptFile | null> {
  return findTranscriptFile(sessionId, opts)
}

/** Tail-read the CLI's `last-prompt` entry (picker row preview). */
export async function readClaudeCompatLastPrompt(sessionId: string): Promise<string | undefined> {
  return readLastUserPrompt(sessionId)
}

/** Delete just the main CLI transcript. */
export async function deleteClaudeCompatTranscript(sessionId: string): Promise<boolean> {
  return deleteTranscriptFile(sessionId)
}

/** Delete the main transcript plus its companion dirs (subagents etc.). */
export async function deleteClaudeCompatTranscripts(sessionId: string): Promise<boolean> {
  return deleteTranscriptFiles(sessionId)
}
