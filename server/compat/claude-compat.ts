// Claude compatibility seam — the host's one CLI-facing fence.
//
// This module is the ONE place the host reaches into artifacts that belong to
// the Claude CLI rather than to this app:
//
//   1. config dir     — `<home>/.claude` and its `.config.json`, used ONLY to
//                       locate CLI artifacts (CLAUDE_CONFIG_DIR honoured).
//   2. commands       — `<cwd>/.claude/commands/*.md` + `<userRoot>/commands`.
//   3. memory         — moved to the bundled claude-plugins plugin (the
//                       CLAUDE.md chain is a `memorySources` contribution).
//   4. transcripts    — parsing/adoption moved to the same plugin
//                       (`transcriptImporters`); the native
//                       fallbacks that still locate CLI JSONL files (history
//                       page cache, subagent reads, permanent delete) are pinned
//                       by an allowlist in claude-compat.test.ts.
//
// Every export forwards to the existing implementation; the implementation
// modules stay where their other callers need them. Closing the remaining gap
// (setup import, user skills, custom commands, the hooks path) needs new plugin
// APIs or would change user-visible identifiers — see the Phase 4 final state
// in .agents/notes/implemented/architecture/2026-12-10-claude-plugin-compat-as-app-plugin.md.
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

/** Module specifiers this seam is allowed to depend on. The guard test
 *  compares the file's real import list against this set, so growing the
 *  seam is a deliberate edit, never an accident. */
export const CLAUDE_COMPAT_MODULES = [
  '../claude-config-dir.js',
  '../providers/native/commands.js',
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

// ── 3. memory ─────────────────────────────────────────────────────
//
// The CLAUDE.md chain moved to the bundled claude-plugins plugin (a
// `memorySources` contribution; its memory switch gates it). The host keeps
// only its AGENTS.md reader.

// ── 4. CLI transcript files ────────────────────────────────────────
//
// Locating/previewing/deleting CLI JSONL files stays in the native fallbacks
// that still need it (jsonl page cache, host subagent transcripts, permanent
// delete); claude-compat.test.ts pins that allowlist. The seam no longer
// re-exports those readers — they are not a plugin-facing surface.
