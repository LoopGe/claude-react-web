// One row per sent user message: compact two-line cards for every file the
// message @-mentions, with LIVE disk state (dir / Folder / Not found) probed
// through the session-level useMentionStat provider (see Task 2 of the plan /
// docs/superpowers/specs/2026-11-30-mention-file-cards-design.md).
//
// Display-duplication contracts, load-bearing comments:
//  - The inline prose chips stay the searchable surface: this row's text is
//    NOT in countMatches' space, and the row is data-text-interaction-exclude
//    so select-to-quote never swallows card chrome.
//  - Missing mentions are clickable on purpose: openMentionResource's
//    read-failed frame IS the answer to a dead reference.
import { useEffect, useMemo } from 'react'
import { FileGlyph } from '../FileGlyph'
import { IconFolder } from '../icons/ToolIcons'
import { useResourceLinkContext } from '../../resources/ResourceLinkContext'
import { openMentionResource } from '../../utils/mention-resource'
import { splitFilePath, shortenDir } from '../../utils/file-display'
import { useMentionStats } from './mention-stat-context'

export interface MentionRef { path: string; dir: boolean }

function useDedupedMentions(mentions: readonly MentionRef[]) {
  return useMemo(() => {
    const seen = new Map<string, MentionRef>()
    for (const m of mentions) if (!seen.has(m.path)) seen.set(m.path, m)
    return [...seen.values()]
  }, [mentions])
}

export function MentionCardRow({ mentions }: { mentions: readonly MentionRef[] }) {
  const items = useDedupedMentions(mentions)
  const stat = useMentionStats()
  const key = useMemo(() => items.map((m) => m.path).join('\n'), [items])
  useEffect(() => {
    if (stat && items.length > 0) stat.request(items.map((m) => m.path))
    // stat identity is per-session, not globally stable: the provider value
    // churns on every stats update, and request's identity churns with
    // sessionId (it closes over flush, memoized on [sessionId]). That context-
    // identity churn is precisely what re-runs this effect after a
    // git-snapshot invalidation — rows re-register on the fresh cache. Within
    // a settled cache, the joined-key memo keeps the deps quiet, so a
    // re-render with the same path set never re-registers (Task 2 dedupes
    // known/in-flight/parked anyway — this just keeps the effect quiet).
  }, [stat, key]) // eslint-disable-line react-hooks/exhaustive-deps
  if (items.length === 0) return null
  return (
    <div className="msg-mention-row" data-text-interaction-exclude="">
      {items.map((m) => <MentionCard key={m.path} mention={m} />)}
    </div>
  )
}

function MentionCard({ mention }: { mention: MentionRef }) {
  const stat = useMentionStats()
  const link = useResourceLinkContext()
  const known = stat?.stats.get(mention.path)
  const { dir, base } = splitFilePath(mention.path)
  // '.' is the cwd-root fallback: a path with no dir segment still needs a
  // non-empty second line (blank subtitles collapse the card's rhythm).
  const shortDir = (dir ? shortenDir(dir, 40) : '') || '.'
  const isDir = known ? known.isDir : mention.dir
  const missing = known !== undefined && !known.exists
  const subtitle = missing ? 'Not found' : shortDir
  // openMentionResource returns void and opens itself — exactly the chip's
  // call (UserMentionChip.tsx:50). A missing path rides the same route: the
  // preview's read-failed frame IS the answer to a dead reference.
  const open = () => {
    if (link) openMentionResource(link.openResource, link.sessionId, link.baseDir, mention.path)
  }
  const cls = `mention-card${missing ? ' mention-card-missing' : ''}${isDir && !missing ? ' mention-card-dir' : ''}`
  const inner = (
    <>
      {isDir && !missing
        ? <span className="file-glyph file-glyph-doc" aria-hidden="true"><IconFolder size={15} /></span>
        : <FileGlyph path={mention.path} />}
      <span className="file-card-text">
        <span className="file-card-name">{base || mention.path}</span>
        <span className="file-card-sub">{subtitle}</span>
      </span>
    </>
  )
  return link
    ? <button type="button" className={cls} title={mention.path} onClick={open}>{inner}</button>
    : <div className={cls} title={mention.path}>{inner}</div>
}
