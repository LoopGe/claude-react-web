// Single source of truth for the git status letters shown in file rows.
// The letters themselves come from `git status --porcelain` (the XY column)
// and are rendered as coloured chips in the Git panel; the keys here feed
// their hover tooltips so a bare "M" is never cryptic.

import type { StatusKey } from '../../shared/i18n/dictionaries/en/status'
import type { TFunction } from '../i18n/useT'

export const GIT_STATUS_LABELS: Record<string, StatusKey> = {
  M: 'git.status.modified',
  A: 'git.status.added',
  D: 'git.status.deleted',
  R: 'git.status.renamed',
  C: 'git.status.copied',
  U: 'git.status.unmerged',
  T: 'git.status.typeChanged',
  '?': 'git.status.untracked',
}

/** Tooltip text for a status letter: "M — modified" for known letters,
 *  the raw letter for anything unrecognised. */
export function gitStatusTitle(status: string, t: TFunction<'status'>): string {
  const key = GIT_STATUS_LABELS[status]
  return key ? `${status} — ${t(key)}` : status
}
