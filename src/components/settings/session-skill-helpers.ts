// Session skill policy option helpers extracted from SettingsPanel.tsx.

import type { SessionSkillOverride } from '../../../shared/skills'

export type SessionSkillKind = 'inherit' | 'default' | 'all' | 'allowlist' | 'disabled'

export const SESSION_SKILL_OPTION_KINDS: SessionSkillKind[] = ['inherit', 'default', 'all', 'allowlist', 'disabled']

export function overrideToKind(override: SessionSkillOverride | undefined): SessionSkillKind {
  if (!override || override.kind === 'inherit') return 'inherit'
  if (override.kind === 'disabled') return 'disabled'
  return override.mode
}

export function kindToOverride(kind: SessionSkillKind, allowlist: string[]): SessionSkillOverride {
  if (kind === 'inherit') return { kind: 'inherit' }
  if (kind === 'disabled') return { kind: 'disabled' }
  if (kind === 'allowlist') return { kind: 'mode', mode: 'allowlist', allowlist }
  return { kind: 'mode', mode: kind }
}
