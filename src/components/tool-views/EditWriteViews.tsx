// Edit / MultiEdit / Write / NotebookEdit tool_use views — the "file
// change" family. Edit/MultiEdit and Write both render the compact file
// card (tile glyph + basename + subtitle); Edit's main row FOLDS its diff
// (the ±stats are the subtitle), Write's opens the preview. NotebookEdit
// keeps the ToolCard chrome + FilePathTitle header and leans on the shared
// diff-rendering engine (diff-shared.tsx).
//
// Extracted from ToolUseBlock.tsx for modularity.

import { memo, useMemo } from 'react'
import { useSessionCwd } from '../../hooks/useSessionCwd'
import { useEditDiffInfo, type EditAnchor } from '../../hooks/useEditDiffInfo'
import { AnimatedDetails } from '../AnimatedCollapse'
import { CopyButton, ToolCard, ToolResultSection, ToolStatusBadge } from '../ToolCard'
import { useToolResult } from '../../hooks/usePlanStatus'
import { useT } from '../../i18n/useT'
import { useEnterOnArrival } from '../../hooks/useEnterOnArrival'
import { useReopenQuestion } from '../../hooks/useReopenQuestion'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { FileGlyph } from '../FileGlyph'

import { IconAlertCircle, IconFileCode, IconNotebook } from '../icons/ToolIcons'
import { formatBytes, formatJson } from '../../utils/format'
import { splitFilePath } from '../../utils/file-display'
import { useResourceLinkContext } from '../../resources/ResourceLinkContext'
import { fileResource } from '../../../shared/resource-address'
import { extractToolUseDiffText } from '../../search'
import type { ToolViewProps } from './shared'
import { FilePathTitle, PreviewOpenButton, useCopyablePath } from './shared'
import { countDiffDelta, countHunkDelta, DiffChunk, ExpandableDiff, locateActiveSegment } from './diff-shared'

// ---------------------------------------------------------------------------
// Edit / MultiEdit
// ---------------------------------------------------------------------------

export const EditToolView = memo(function EditToolView({ input, toolUseId, searchQuery, activeMatchIdx, diffActiveMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  // Hooks must run before the early return below, so derive editList /
  // filePath via useMemo and resolve start lines unconditionally.
  const cwd = useSessionCwd()

  const filePath = useMemo(
    () =>
      input && typeof input === 'object' && typeof input.file_path === 'string'
        ? input.file_path
        : null,
    [input],
  )

  // MultiEdit: { file_path, edits: [{ old_string, new_string }] }
  // Single Edit: { file_path, old_string, new_string }
  const editList = useMemo<Array<{ old: string; new: string }>>(() => {
    if (!input || typeof input !== 'object') return []
    const edits = input.edits
    if (Array.isArray(edits)) {
      return edits.map((e) => {
        const o = e as Record<string, unknown>
        return {
          old: typeof o.old_string === 'string' ? o.old_string : '',
          new: typeof o.new_string === 'string' ? o.new_string : '',
        }
      })
    }
    return [
      {
        old: typeof input.old_string === 'string' ? input.old_string : '',
        new: typeof input.new_string === 'string' ? input.new_string : '',
      },
    ]
  }, [input])

  // Real file line numbers + surrounding context per edit — the server reads
  // <cwd>/<path> and locates new_string (applied) or old_string (not applied),
  // returning the start line plus 3 unchanged lines above/below (git-diff
  // style). null startLine while loading or when the location can't be pinned
  // down (file changed / ambiguous / missing) — DiffChunk then renders no
  // gutter and no context rather than misleading numbers.
  const anchors = useMemo<EditAnchor[]>(() => editList.map((e) => ({ old: e.old, new: e.new })), [editList])
  const diffInfos = useEditDiffInfo(cwd, filePath ?? undefined, anchors)

  // Per-edit active match. The diff-local index covers ALL edits' del+add text
  // concatenated (see extractToolUseDiffText for MultiEdit), so locate which
  // edit holds it + its local sub-index. Memoized (and before the early return
  // — hooks can't be conditional): extractToolUseDiffText runs a lineDiff
  // (O(M·N) DP) per edit, so avoid re-running it on unrelated re-renders.
  const qq = searchQuery?.trim()
  const activeEdit = useMemo(
    () =>
      qq && diffActiveMatchIdx != null && diffActiveMatchIdx >= 0
        ? locateActiveSegment(
            editList.map((e) => extractToolUseDiffText({ old_string: e.old, new_string: e.new }, 'Edit')),
            qq,
            diffActiveMatchIdx,
          )
        : null,
    [editList, qq, diffActiveMatchIdx],
  )

  // Aggregate +N −M across every edit so the collapsed summary matches the
  // diff that expands. When the server's hunks are available we count THOSE
  // (countHunkDelta — the same rows DiffChunk renders), so an EOF trailing-
  // newline edit that countDiffDelta miscounts can't make the stat disagree
  // with the expanded diff. Missing/unlocatable hunks fall back to the local
  // lineDiff count, which matches the lineDiff fallback render. Memoised on
  // editList + diffInfos (both already stable per input).
  const delta = useMemo(() => {
    let add = 0
    let del = 0
    for (let i = 0; i < editList.length; i++) {
      const hunks = diffInfos[i]?.hunks
      const d =
        hunks && hunks.length > 0
          ? countHunkDelta(hunks)
          : countDiffDelta(editList[i].old, editList[i].new)
      add += d.add
      del += d.del
    }
    return { add, del }
  }, [editList, diffInfos])

  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }

  // Copy: serialise the edit as -/+ marked lines so a paste into chat,
  // a code review tool, or a Slack thread reads visually like a diff.
  // This is NOT a real unified diff — there's no `--- a/file +++ b/file`
  // header and no `@@` hunk marker, so `patch` won't apply it. The
  // button is labelled "Copy edit" rather than "Copy diff" to make
  // that contract honest. If a future caller actually needs an
  // applicable patch, generate one with a real diff library here.
  const copyValue = () =>
    editList
      .map((e, i) => {
        const header = editList.length > 1 ? `# edit ${i + 1}\n` : ''
        const oldLines = e.old.split('\n').map((l) => `- ${l}`).join('\n')
        const newLines = e.new.split('\n').map((l) => `+ ${l}`).join('\n')
        return `${header}${oldLines}\n${newLines}`
      })
      .join('\n\n')

  // Path-less fallback keeps the generic ToolCard chrome (raw JSON body).
  if (!filePath) {
    return (
      <ToolCard
        icon={<IconFileCode />}
        title={t('edit.title')}
        toolUseId={toolUseId}
        copyValue={copyValue}
        copyLabel={t('edit.copyEdit')}
        className="tool-card-diff"
        searchQuery={searchQuery}
        activeMatchIdx={activeMatchIdx}
      >
        <div className="tool-input">{formatJson(input)}</div>
      </ToolCard>
    )
  }

  return (
    <EditFileCard
      path={filePath}
      editList={editList}
      diffInfos={diffInfos}
      delta={delta}
      copyValue={copyValue}
      toolUseId={toolUseId}
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
      activeEdit={activeEdit}
    />
  )
})

/**
 * Edit/MultiEdit as a compact file card — the Write card's anatomy with a
 * fold: tile glyph + basename over the ±stat subtitle; the main row FOLDS
 * the diff (it is not a preview link — the eye in the tail cluster keeps
 * that job). Below the fold: the same DiffChunk stack the old ToolCard
 * body rendered, then the shared reopen row + result section. Searching
 * force-expands so highlights stay reachable.
 */
function EditFileCard({ path, editList, diffInfos, delta, copyValue, toolUseId, searchQuery, activeMatchIdx, activeEdit }: {
  path: string
  editList: Array<{ old: string; new: string }>
  diffInfos: Array<ReturnType<typeof useEditDiffInfo>[number]>
  delta: { add: number; del: number }
  copyValue: () => string
  toolUseId?: string
  searchQuery?: string
  activeMatchIdx?: number
  activeEdit: { segment: number; local: number } | null
}) {
  const t = useT('transcript')
  const { absPath } = useCopyablePath(path)
  const { base } = splitFilePath(path)
  const result = useToolResult(toolUseId)
  const resultEntering = useEnterOnArrival(result)
  const hasSearch = Boolean(searchQuery?.trim())
  // The unfolded diff scrolls horizontally on wide lines — it rides the
  // app's overlay scrollbar like every other code surface (DiffView,
  // NumberedCode), never the OS bar.
  const setDiffOs = useOverlayScrollbar({ orientation: 'horizontal', autoHide: 'leave' })

  const stats = (
    <>
      <span className="diff-stat diff-stat-del">−{delta.del}</span>
      {' '}
      <span className="diff-stat diff-stat-add">+{delta.add}</span>
      {editList.length > 1 && <> · {t.plural('edit.edits', editList.length)}</>}
      {' · '}
      {delta.del + delta.add > 0 ? t('edit.viewChanges') : t('edit.noChange')}
    </>
  )

  return (
    <div className="file-card tool-card tool-card-diff">
      <AnimatedDetails
        className="edit-diff-details"
        summaryClassName="edit-diff-summary"
        open={hasSearch ? true : undefined}
        summary={(
          <span className="file-card-main" title={absPath || path}>
            <FileGlyph path={path} />
            <span className="file-card-text">
              <span className="file-card-name">{base || path}</span>
              <span className="file-card-sub">{stats}</span>
            </span>
            {/* The summary's click toggles the fold — the actions must not. */}
            <span className="tool-card-actions" onClick={(e) => e.stopPropagation()}>
              {toolUseId && <ToolStatusBadge toolUseId={toolUseId} />}
              <CopyButton getValue={copyValue} label={t('edit.copyEdit')} />
              <PreviewOpenButton path={path} />
            </span>
          </span>
        )}
      >
        <div className="edit-diff-scroll" ref={setDiffOs}>
          <div className="diff-block-inner">
            {editList.map((e, i) => (
              <DiffChunk
                key={i}
                oldText={e.old}
                newText={e.new}
                filePath={path}
                label={editList.length > 1 ? t('edit.chunkLabel', { index: i + 1 }) : undefined}
                info={diffInfos[i]}
                searchQuery={searchQuery}
                activeMatchIdx={i === activeEdit?.segment ? activeEdit.local : undefined}
              />
            ))}
          </div>
        </div>
      </AnimatedDetails>
      <WriteReopenRow toolUseId={toolUseId} />
      {result && <ToolResultSection result={result} entering={resultEntering} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

/**
 * Compact two-line file card: type glyph + basename over a STATIC size
 * line computed from the tool input (lines · UTF-8 bytes — a fact about
 * this write, never re-probed against the disk). The written CONTENT does
 * not render inline any more — the card's click opens the file preview,
 * resolving exactly like PreviewOpenButton (useCopyablePath → fileResource
 * → link.openResource), so dormant panels and unwired hosts degrade the
 * same way the eye button did: an inert div.
 *
 * The card still OWNS its tool_result (shared ToolResultSection, exactly
 * like the old ToolCard footer): MessageView suppresses the standalone
 * result bubble for ids the tool card consumed, and the search ordinal
 * walks index the result text — so dropping it here would orphan failure
 * reasons AND make counted matches unrenderable. Same story for the
 * minimized-permission reopen chip (WriteReopenRow) and for the JSON
 * fallback (WriteRawView): both were ToolCard behaviours the view must
 * not silently lose.
 *
 * The card carries the `tool-card` class deliberately — the transcript's
 * width (`:has`), inter-card rhythm, corner clipping and grouped-surface
 * lifts all hang off that family contract; the compact card is a tool
 * card that paints its own innards (no header/body/diff), with the
 * surface background overridden to the flat hole (chat.css).
 */
export const WriteToolView = memo(function WriteToolView({ input, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  const filePath =
    input && typeof input === 'object' && typeof input.file_path === 'string' && input.file_path
      ? input.file_path
      : null
  const content = input && typeof input === 'object' && typeof input.content === 'string' ? input.content : ''

  // A write without a usable path (or a malformed input) has no file to
  // point the card at — the raw-JSON fallback SHOWS the content, so it
  // stays indexed too (shared/search/extract.ts lockstep).
  if (!filePath) {
    return <WriteRawView input={input} toolUseId={toolUseId} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
  }

  return (
    <WriteFileCard
      path={filePath}
      content={content}
      toolUseId={toolUseId}
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    />
  )
})

/**
 * Not memo'd — it forwards searchQuery/activeMatchIdx into the result
 * section, so search navigation must re-render it. The expensive part
 * (the content scan for the size line) lives in FileSizeLine, memoised
 * on the content string: search keystrokes change only the query props,
 * so the split + full UTF-8 encode never re-runs for unchanged content.
 * During streaming content genuinely changes per flush and the size line
 * recomputes — the same cadence the old line-count chip and per-line
 * diff rendering ran at.
 */
function WriteFileCard({ path, content, toolUseId, searchQuery, activeMatchIdx }: {
  path: string
  content: string
  toolUseId?: string
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const link = useResourceLinkContext()
  // absPath rides useCopyablePath — the same resolver the open-eye and the
  // path tooltips use, so the hover title and the preview target can never
  // disagree. (The copy behaviour itself is intentionally not wired here:
  // a click on this card opens the preview.)
  const { absPath } = useCopyablePath(path)
  const { base } = splitFilePath(path)
  const result = useToolResult(toolUseId)
  const resultEntering = useEnterOnArrival(result)

  const open = () => {
    if (link && absPath) link.openResource(link.sessionId, fileResource(link.sessionId, absPath))
  }

  const main = (
    <>
      <FileGlyph path={path} />
      <span className="file-card-text">
        <span className="file-card-name">{base || path}</span>
        <FileSizeLine content={content} />
      </span>
      {toolUseId && <ToolStatusBadge toolUseId={toolUseId} />}
    </>
  )

  const title = absPath || path
  return (
    <div className="file-card tool-card">
      {link && absPath ? (
        <button type="button" className="file-card-main" title={title} onClick={open}>
          {main}
        </button>
      ) : (
        <div className="file-card-main" title={title}>{main}</div>
      )}
      <WriteReopenRow toolUseId={toolUseId} />
      {result && <ToolResultSection result={result} entering={resultEntering} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />}
    </div>
  )
}

/** The path-less / malformed-input fallback: raw JSON on the tool-card
 *  surface — and like every Write render, it owns its tool_result (the
 *  SDK InputValidationError text is the whole point of a failed
 *  parameterless Write). */
function WriteRawView({ input, toolUseId, searchQuery, activeMatchIdx }: {
  input?: Record<string, unknown>
  toolUseId?: string
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const result = useToolResult(toolUseId)
  const resultEntering = useEnterOnArrival(result)
  return (
    <div className="tool-card file-card-raw">
      <div className="file-card-raw-body">
        <div className="tool-input">{formatJson(input)}</div>
      </div>
      <WriteReopenRow toolUseId={toolUseId} />
      {result && <ToolResultSection result={result} entering={resultEntering} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />}
    </div>
  )
}

/** Self-gating "Review permission" row — the only path back to a parked
 *  permission dialog after it has been minimized. ToolCard renders the
 *  same chip in its actions cluster; the Write card owns its innards, so
 *  it mirrors that behaviour here. Renders nothing otherwise. */
function WriteReopenRow({ toolUseId }: { toolUseId?: string }) {
  const t = useT('transcript')
  const { minimizedPermissionToolUseIds, onReopenPermission } = useReopenQuestion()
  if (!toolUseId || !minimizedPermissionToolUseIds.has(toolUseId)) return null
  return (
    <div className="file-card-reopen">
      <button type="button" className="tool-card-perm-reopen" onClick={() => onReopenPermission(toolUseId)}>
        {t('tool.reviewPermission')}
      </button>
    </div>
  )
}

const FileSizeLine = memo(function FileSizeLine({ content }: { content: string }) {
  const t = useT('transcript')
  const lines = content.split('\n').length
  const bytes = new TextEncoder().encode(content).length
  return (
    <span className="file-card-sub">
      {t.plural('edit.lineCount', lines)} · {formatBytes(bytes)}
    </span>
  )
})

// ---------------------------------------------------------------------------
// NotebookEdit
// ---------------------------------------------------------------------------

/**
 * Path header + cell metadata chip row + a +/- diff body. NotebookEdit's
 * edit_mode has three values:
 *   - 'replace' (default) : the new_source replaces the cell — show
 *                           it as +-only (we don't have the old text).
 *   - 'insert'            : a fresh cell is added — show +-only.
 *   - 'delete'            : cell removed — show an empty body with
 *                           "(cell deleted)" instead of a diff.
 */
export function NotebookEditToolView({ input, toolUseId, searchQuery, activeMatchIdx, diffActiveMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const filePath = typeof input.notebook_path === 'string' ? input.notebook_path : null
  const cellId = typeof input.cell_id === 'string' ? input.cell_id : null
  const cellType = typeof input.cell_type === 'string' ? input.cell_type : null
  const editMode = typeof input.edit_mode === 'string' ? input.edit_mode : 'replace'
  const newSource = typeof input.new_source === 'string' ? input.new_source : ''

  if (!filePath) return <div className="tool-input">{formatJson(input)}</div>

  const isDelete = editMode === 'delete'
  const lines = newSource.split('\n')
  const totalLines = lines.length

  const chips = (
    <>
      <span className={`pill tool-chip tool-chip-${editMode === 'delete' ? 'danger' : 'accent'}`}>
        {editMode}
      </span>
      {cellId && <span className="pill tool-chip">{t('edit.cellChip', { id: cellId })}</span>}
      {cellType && <span className="pill tool-chip">{cellType}</span>}
      {!isDelete && <span className="pill tool-chip">{t.plural('edit.lineCount', totalLines)}</span>}
    </>
  )

  return (
    <ToolCard
      icon={<IconNotebook />}
      title={<FilePathTitle path={filePath} />}
      preview={{ path: filePath }}
      chips={chips}
      toolUseId={toolUseId}
      copyValue={isDelete ? undefined : () => newSource}
      copyLabel={t('edit.copyCellContent')}
      className="tool-card-diff"
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    >
      {isDelete ? (
        <div className="notebook-edit-deleted">
          <IconAlertCircle size={12} /> {t('edit.cellDeleted')}
        </div>
      ) : (
        <div className="diff-block-inner">
          <ExpandableDiff
            lines={lines}
            filePath={filePath}
            searchQuery={searchQuery}
            activeMatchIdx={diffActiveMatchIdx}
          />
        </div>
      )}
    </ToolCard>
  )
}
