// Pure GitPanel helpers: change totals and sibling-worktree path helpers.

import type { ReactNode } from 'react'
import type { GitFileEntry } from '../../shared/git-types'

/** Aggregate insertion/deletion counts across a set of file entries. */
export interface ChangeTotals {
  insertions: number
  deletions: number
}

/** Sum the per-file numstat counts into a single total. Files without
 *  counts (untracked, binary) contribute zero. */
export function sumChanges(files: GitFileEntry[]): ChangeTotals {
  let insertions = 0
  let deletions = 0
  for (const f of files) {
    insertions += f.insertions ?? 0
    deletions += f.deletions ?? 0
  }
  return { insertions, deletions }
}

/** Illustrative stash ref (the server auto-stashes to stash@{0}). */
export const STASH_REF = 'stash@{0}'

/** Sibling-worktree path helpers (`<dir>-<name>` next to the session dir). */
export function parentOf(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (idx > 0) return path.slice(0, idx)
  return idx === 0 ? '/' : path
}

export function baseNameOf(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return idx >= 0 ? path.slice(idx + 1) : path
}

export function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name}`
}

/** Confirmation dialog state shared by GitPanel and its sections. */
export interface ConfirmState {
  title: string
  message: ReactNode
  confirmLabel: string
  destructive?: boolean
  onConfirm: () => Promise<void>
}
