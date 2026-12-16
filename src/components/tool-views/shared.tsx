// Shared infrastructure for per-tool tool_use views: the ToolViewProps
// contract, the URL-safety allowlist, and the click-to-copy-path helpers
// used by every file-touching / path-bearing view (Edit, Write, Read,
// NotebookEdit, Grep, Glob).
//
// Extracted from ToolUseBlock.tsx for modularity — see that file's header
// comment for the overall dispatch design.

import { type MouseEventHandler, type ReactNode } from 'react'
import { useSessionCwd } from '../../hooks/useSessionCwd'
import { useCopy } from '../../hooks/useCopy'
import { splitFilePath } from '../../utils/file-display'
import { resolveAbsolutePath } from '../../utils/paths'
import { fileResource } from '../../../shared/resource-address'
import { useResourceLinkContext } from '../../resources/ResourceLinkContext'
import type { ResourceParams } from '../../resources/tab-store'
import { IconEye } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'

// Per-tool input view. Each view receives the raw tool_use input (loosely
// type because SDK schemas drift) and falls back to formatJson internally
// when the shape is unexpected. `toolName` is forwarded so a single view
// can serve more than one tool (e.g. BashToolView covers both Bash and
// PowerShell, branching on the name to swap the prompt glyph).
// `toolUseId` is threaded so ToolCard can look up live status.
export type ToolViewProps = {
  input?: Record<string, unknown>
  toolName?: string
  toolUseId?: string
  searchQuery?: string
  /** Active match index for the tool_result body (forwarded to ToolCard). */
  activeMatchIdx?: number
  /** Active match index for the diff body (Edit/Write/NotebookEdit input) —
   *  the Nth match within this tool_use's indexed diff text. Forwarded to
   *  DiffChunk/ExpandableDiff, which rebase it per line. */
  diffActiveMatchIdx?: number
}

export const MAX_PREVIEW_LINES = 20

/**
 * Allowlist-based URL safety check for tool_use-supplied URLs we render as
 * <a href>. The model's input is *not* trusted output — a `javascript:` or
 * `data:` URL would execute on click (rel="noopener noreferrer" doesn't
 * block dangerous schemes, only window.opener leakage). We only let
 * regular web/email/file-transfer schemes through; anything else falls
 * back to a plain <code> render so the user can still see what was asked
 * for without one click compromising the page.
 */
const SAFE_URL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'ftp:', 'ftps:'])
export function isSafeUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol.toLowerCase()
    return SAFE_URL_SCHEMES.has(protocol)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// File-path header (shared)
// ---------------------------------------------------------------------------

/** Shared click-to-copy-the-absolute-path behaviour for path-bearing tool
 *  cards. Resolves `path` against the session cwd, wires the clipboard copy
 *  + 2s "copied" feedback, and returns the hover `title` and a click handler
 *  that stops propagation (so the click doesn't bubble into card chrome).
 *
 *  Used by FilePathTitle (the click-to-copy path heading on Read /
 *  NotebookEdit) and PreviewOpenButton (absPath resolution) so the two can't
 *  drift on resolution or stopPropagation semantics. */
export function useCopyablePath(path: string): {
  copied: boolean
  title: string
  onClick: MouseEventHandler<HTMLButtonElement>
  absPath: string
} {
  const cwd = useSessionCwd()
  const { copied, copy } = useCopy()
  const t = useT('transcript')
  const absPath = resolveAbsolutePath(cwd, path)
  return {
    copied,
    absPath,
    title: copied
      ? t('action.copiedConfirmation')
      : t('tool.copyPathHint', { path: absPath }),
    onClick: (e) => {
      e.stopPropagation()
      void copy(() => absPath)
    },
  }
}

/** Map the Read tool's 0-based offset/limit to the preview's 1-based line
 *  params. No offset → no navigation (the whole file). */
export function readLineParams(
  offset: number | null,
  limit: number | null,
): ResourceParams | undefined {
  if (offset == null) return undefined
  return { line: offset + 1, endLine: limit != null ? offset + limit : undefined }
}

/** The two-line heading block for file-path cards (Read, NotebookEdit): bold
 *  basename on top, muted subtitle (directory · per-card meta) below — the
 *  same `.file-card-text` rhythm the Edit / Write cards use.
 *
 *  Only the text block itself is the click-to-copy button (fit-content, not
 *  the whole heading column): one click copies the full absolute path
 *  (resolved against the session cwd — see useCopyablePath) to the clipboard.
 *  The untruncated absolute path + click hint live in the hover `title`; the
 *  copied state tints the name green and the tooltip flips to "Copied!"
 *  without shifting the two-line layout. */
export function FilePathTitle({
  path,
  subtitle,
}: {
  path: string
  subtitle?: ReactNode
}) {
  const { copied, title, onClick } = useCopyablePath(path)
  const { base } = splitFilePath(path)
  return (
    <span className="file-card-text">
      <button
        type="button"
        className={`file-card-heading-btn tool-card-filepath${copied ? ' copied' : ''}`}
        title={title}
        onClick={onClick}
      >
        <span className="file-card-name">{base || path}</span>
        {subtitle != null && <span className="file-card-sub">{subtitle}</span>}
      </button>
    </span>
  )
}

/** Open-in-preview eye — a `.icon-btn` ghost rendered in ToolCard's
 *  right-aligned actions cluster (was beside the title until the card-button
 *  unification put every card action on the right). Self-gates: without a
 *  resource-link context (dormant panels, previews not wired) it renders
 *  nothing, so consumers can pass ToolCard's `preview` prop unconditionally.
 *  Path resolution rides useCopyablePath — the same resolver the title uses,
 *  so the tooltip's absolute path and the copy target can never disagree. */
export function PreviewOpenButton({ path, params }: { path: string; params?: ResourceParams }) {
  const t = useT('transcript')
  const link = useResourceLinkContext()
  const { absPath } = useCopyablePath(path)
  if (!link || !absPath) return null
  return (
    <button
      type="button"
      className="icon-btn tool-card-filepath-open"
      title={t('tool.openPreviewHint', { path: absPath })}
      aria-label={t('tool.openPreviewAria', { path })}
      onClick={(e) => {
        e.stopPropagation()
        link.openResource(
          link.sessionId,
          fileResource(link.sessionId, absPath),
          params ? { params } : undefined,
        )
      }}
    >
      <IconEye size={14} />
    </button>
  )
}
