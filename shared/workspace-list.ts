// Wire shape of `GET /api/sessions/:id/fs/list` (the side panel's Files page).

/** Hard cap on entries per directory response. */
export const WORKSPACE_LIST_MAX_ENTRIES = 2000

export interface WorkspaceListEntry {
  name: string
  type: 'dir' | 'file'
  /** Bytes, files only (absent for directories and dangling links). */
  size?: number
  /** Matched by the repository's ignore rules (a display hint). */
  ignored?: true
}

export interface WorkspaceListResult {
  /** The listed directory, cwd-relative with `/` separators ('' = root). */
  path: string
  /** Real path of the session working directory the listing is rooted at. */
  root: string
  entries: WorkspaceListEntry[]
  /** More than WORKSPACE_LIST_MAX_ENTRIES entries existed. */
  truncated: boolean
}
