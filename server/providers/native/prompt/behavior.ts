// server/providers/native/prompt/behavior.ts
/** Behavior/tone prompt sections for the native system prompt. Intentionally
 *  empty: the seven CLI-adapted sections were removed to cut default prompt
 *  weight (see .agents/notes/implemented/simplification/2026-12-17-remove-native-behavior-sections.md).
 *  The export and registration loop stay so adding a section remains a local,
 *  ordered edit in both prompt variants. */
import type { PromptSection } from './sections.js'

export const BEHAVIOR_SECTIONS: readonly PromptSection[] = []
