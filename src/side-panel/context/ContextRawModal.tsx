// Raw context inspector: wire-order tape, filterable virtualized rail and a
// per-part reader (tool Input/Output/Error tabs, image previews, media cards).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CONTEXT_RAW_TRUNCATED_MARK,
  type ContextBucketId,
  type ContextPartImage,
  type ContextPartText,
  type ContextRawPart,
  type ContextRef,
} from '../../../shared/context-usage'
import { useContextRawIndex, useContextRawPart } from '../../hooks/useContextRaw'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useMergedRef } from '../../utils/mergedRef'
import { useT } from '../../i18n/useT'
import { formatBytes, formatTokens } from '../../utils/format'
import { Overlay } from '../../components/Overlay'
import { IconChevronLeft, IconChevronRight, IconCopy, IconX } from '../../components/icons/ToolIcons'

export type RawSlotFilter = 'all' | 'system' | 'tools' | 'messages'
type ToolTab = 'all' | 'input' | 'output' | 'error'

export interface RawTarget {
  ref?: ContextRef
  category?: ContextBucketId
  label?: string
}

export interface ContextRawModalProps {
  sessionId: string
  initialTarget?: RawTarget | null
  onClose: () => void
}

const RAIL_ROW_HEIGHT = 32
/** Fallback before the rail is measured; the live viewport height drives the
 *  virtual window so the rail fills whatever the modal gives it. */
const RAIL_VIEWPORT_FALLBACK = 430

function refsMatch(part: ContextRef | undefined, target: ContextRef | undefined): boolean {
  if (!part || !target) return false
  if (part.messageId && target.messageId) {
    if (part.messageId !== target.messageId) return false
    if (target.kind === 'tool' && part.kind === 'tool') return part.toolCallId === target.toolCallId
    if (target.kind === 'instruction') return part.kind === 'instruction'
    if (target.kind === 'compaction') return part.kind === 'compaction' && part.part === target.part
    if (target.kind === 'part') {
      return part.kind === 'part' && (target.blockIndex === undefined || part.blockIndex === target.blockIndex)
        && (target.toolCallId === undefined || part.toolCallId === target.toolCallId)
    }
    if (target.kind === 'message') return part.kind === 'message' || part.kind === 'part'
    return part.kind === target.kind && (target.toolCallId === undefined || part.toolCallId === target.toolCallId)
  }
  if (target.toolCallId && part.toolCallId === target.toolCallId) return true
  if (target.kind === part.kind) {
    if (target.kind === 'system') return target.source !== undefined && target.source === part.source
    if (target.kind === 'tools') return target.name === part.name
    if (target.kind === 'compaction') return (target.seq !== undefined && target.seq === part.seq && target.part === part.part)
    if (target.kind === 'context' || target.kind === 'skill' || target.kind === 'supplement') {
      return target.seq !== undefined && target.seq === part.seq
    }
  }
  return false
}

function findTargetPart(parts: readonly ContextRawPart[], target: RawTarget | null | undefined): number {
  if (!target) return 0
  if (target.ref) {
    const byRef = parts.findIndex((part) => refsMatch(part.ref, target.ref))
    if (byRef !== -1) return byRef
  }
  if (target.category) {
    const byCat = parts.findIndex((part) => part.category === target.category && (!target.label || part.title === target.label))
    if (byCat !== -1) return byCat
    const firstCat = parts.findIndex((part) => part.category === target.category)
    if (firstCat !== -1) return firstCat
  }
  return 0
}

function slotLabelKey(slot: ContextRawPart['slot']): 'contextPage.raw.slot.system' | 'contextPage.raw.slot.tools' | 'contextPage.raw.slot.messages' {
  return slot === 'system'
    ? 'contextPage.raw.slot.system'
    : slot === 'tools'
      ? 'contextPage.raw.slot.tools'
      : 'contextPage.raw.slot.messages'
}

function TapeBar({
  parts,
  selectedIndex,
  onSelect,
  label,
}: {
  parts: readonly ContextRawPart[]
  selectedIndex: number | null
  onSelect: (index: number) => void
  label: string
}) {
  const bins = useMemo(() => {
    const total = Math.max(1, parts.reduce((sum, part) => sum + Math.max(1, part.tokens), 0))
    const minShare = parts.length > 180 ? 0.011 : parts.length > 80 ? 0.006 : 0.003
    const out: Array<{ slot: ContextRawPart['slot']; weight: number; rep: ContextRawPart; hasSel: boolean; start: number; end: number }> = []
    for (const part of parts) {
      const weight = Math.max(1, part.tokens)
      const isSel = part.index === selectedIndex
      const prev = out[out.length - 1]
      if (!isSel && prev && !prev.hasSel && prev.slot === part.slot && weight / total < minShare && prev.weight / total < minShare * 2.4) {
        prev.weight += weight
        prev.end = part.index
      } else {
        out.push({ slot: part.slot, weight, rep: part, hasSel: isSel, start: part.index, end: part.index })
      }
    }
    return out
  }, [parts, selectedIndex])
  if (parts.length === 0) return null
  return (
    <div className="ctx-raw-tape" role="group" aria-label={label}>
      {bins.map((bin, index) => (
        <button
          key={index}
          type="button"
          className={`ctx-raw-tape-bin${bin.hasSel ? ' selected' : ''}`}
          data-ctx-tone={bin.rep.category}
          style={{ flexGrow: bin.weight }}
          title={bin.rep.title}
          aria-label={bin.rep.title}
          onClick={() => onSelect(bin.rep.index)}
        />
      ))}
    </div>
  )
}

function ImageCards({ images }: { images: readonly ContextPartImage[] }) {
  const t = useT('chat')
  return (
    <div className="ctx-raw-images">
      {images.map((image, index) => {
        if (image.nonImage) {
          return (
            <div key={index} className="ctx-raw-media-card">
              <div className="ctx-raw-media-title">{image.name || t('contextPage.raw.mediaBinary')}</div>
              <div className="ctx-raw-media-meta">
                {[image.name ? image.mime : null, image.bytes > 0 ? formatBytes(image.bytes) : null, t('contextPage.raw.mediaBinary')]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </div>
          )
        }
        if (image.omitted) {
          return (
            <div key={index} className="ctx-raw-media-card">
              <div className="ctx-raw-media-meta">{t('contextPage.raw.mediaPreviewSkipped')}</div>
            </div>
          )
        }
        const src = image.dataUrl ?? image.url
        const meta = [
          image.name,
          image.mime.replace(/^image\//, '').toUpperCase(),
          image.bytes > 0 ? formatBytes(image.bytes) : null,
          image.width && image.height ? `${image.width}×${image.height}` : null,
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <div key={index} className="ctx-raw-image-card">
            {src ? <img className="ctx-raw-image" src={src} alt={image.name || image.mime} loading="lazy" /> : null}
            <div className="ctx-raw-media-meta">{meta}</div>
          </div>
        )
      })}
    </div>
  )
}

export function ContextRawModal({ sessionId, initialTarget, onClose }: ContextRawModalProps) {
  const t = useT('chat')
  const { raw, loading, error, retry } = useContextRawIndex(sessionId, true)
  const [filter, setFilter] = useState<RawSlotFilter>('all')
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const [toolTab, setToolTab] = useState<ToolTab>('all')
  const [copied, setCopied] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const setRailOs = useOverlayScrollbar({ autoHide: 'leave' })
  const setReaderOs = useOverlayScrollbar({ autoHide: 'leave' })
  const railRef = useMergedRef(scrollRef, setRailOs)
  const [railHeight, setRailHeight] = useState(RAIL_VIEWPORT_FALLBACK)
  const pendingScrollRef = useRef<number | null>(null)

  const parts = useMemo(() => raw?.parts ?? [], [raw])
  const hasRail = parts.length > 0

  // The rail fills the modal's available height (CSS flex stretch), so its
  // virtual window must track the measured viewport instead of a fixed size.
  useLayoutEffect(() => {
    if (!hasRail) return
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      const next = el.clientHeight
      if (next > 0) setRailHeight(next)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasRail])

  // Initial selection once the index lands (or when the index changes identity).
  const initialisedRef = useRef(false)
  useEffect(() => {
    if (!raw) return
    if (initialisedRef.current) return
    initialisedRef.current = true
    const target = findTargetPart(raw.parts, initialTarget)
    setSelectedIndex(raw.parts.length > 0 ? target : null)
  }, [raw, initialTarget])

  const visibleParts = useMemo(
    () => (filter === 'all' ? parts : parts.filter((part) => part.slot === filter)),
    [parts, filter],
  )

  const selectedPart = selectedIndex != null ? parts[selectedIndex] ?? null : null
  const inlineText = selectedPart?.text
  const needFetch = selectedPart !== null && inlineText === undefined && selectedPart.ref !== undefined
  const partState = useContextRawPart(sessionId, needFetch ? selectedPart!.ref! : null, needFetch)
  const inlineResult: ContextPartText | null = useMemo(() => {
    if (selectedPart === null || inlineText === undefined) return null
    return { ok: true, meta: selectedPart.meta, text: inlineText, chars: selectedPart.chars }
  }, [selectedPart, inlineText])
  const reader: ContextPartText | null = inlineResult ?? partState.part
  const readerLoading = needFetch && partState.loading
  const readerError = needFetch && partState.error

  const selectPart = useCallback((index: number, scroll = false) => {
    if (index < 0 || index >= parts.length) return
    setFilter((current) => {
      const part = parts[index]
      if (current !== 'all' && part && part.slot !== current) return 'all'
      return current
    })
    setSelectedIndex(index)
    setToolTab('all')
    pendingScrollRef.current = scroll ? index : null
  }, [parts])

  // Scroll the virtual rail to keep an explicitly requested selection visible.
  useEffect(() => {
    const target = pendingScrollRef.current
    if (target === null) return
    pendingScrollRef.current = null
    const visible = (filter === 'all' ? parts : parts.filter((part) => part.slot === filter))
    const rows = buildRows(visible)
    const rowIndex = rows.findIndex((row) => row.kind === 'item' && row.part.index === target)
    const el = scrollRef.current
    if (!el || rowIndex === -1) return
    const top = Math.max(0, rowIndex * RAIL_ROW_HEIGHT - railHeight / 2)
    el.scrollTop = top
    const frame = window.requestAnimationFrame(() => setScrollTop(top))
    return () => window.cancelAnimationFrame(frame)
  }, [selectedIndex, filter, parts, railHeight])

  const rows = useMemo(() => buildRows(visibleParts), [visibleParts])
  const totalHeight = rows.length * RAIL_ROW_HEIGHT
  const startRow = Math.max(0, Math.floor(scrollTop / RAIL_ROW_HEIGHT) - 4)
  const endRow = Math.min(rows.length, Math.ceil((scrollTop + railHeight) / RAIL_ROW_HEIGHT) + 6)

  const copyText = useMemo(() => {
    if (!reader?.ok) return ''
    if (reader.sections && toolTab !== 'all') {
      return reader.sections.find((section) => section.kind === toolTab)?.text ?? ''
    }
    return reader.text ?? ''
  }, [reader, toolTab])

  const handleCopy = () => {
    if (!copyText) return
    void navigator.clipboard?.writeText(copyText).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }

  const formatBody = (value: string): string => value.replaceAll(CONTEXT_RAW_TRUNCATED_MARK, `\n\n${t('contextPage.raw.truncated')}`)

  const filterTab = (id: RawSlotFilter, label: string) => (
    <button
      key={id}
      type="button"
      className={`ctx-mode-btn${filter === id ? ' on' : ''}`}
      aria-pressed={filter === id}
      onClick={() => {
        setFilter(id)
        setScrollTop(0)
        pendingScrollRef.current = null
        if (scrollRef.current) scrollRef.current.scrollTop = 0
        const next = id === 'all' ? parts : parts.filter((part) => part.slot === id)
        if (selectedIndex == null || !next.some((part) => part.index === selectedIndex)) {
          setSelectedIndex(next[0]?.index ?? null)
        }
      }}
    >
      {label}
    </button>
  )

  const prevIndex = selectedIndex != null
    ? [...parts].reverse().find((part) => selectedIndex != null && part.index < selectedIndex)?.index ?? null
    : null
  const nextIndex = selectedIndex != null
    ? parts.find((part) => selectedIndex != null && part.index > selectedIndex)?.index ?? null
    : null

  const summaryText = `${t.plural('contextPage.raw.partCount', parts.length)} · ${
    raw && raw.measuredPrompt > 0 ? formatTokens(raw.measuredPrompt) : `~${formatTokens(parts.reduce((sum, part) => sum + part.tokens, 0))}`
  }`

  const toolSections = reader?.sections ?? null
  const toolTabs: Array<{ id: ToolTab; label: string }> = toolSections
    ? [
        { id: 'all', label: t('contextPage.raw.filterAll') },
        { id: 'input', label: t('contextPage.raw.section.input') },
        { id: 'output', label: t('contextPage.raw.section.output') },
        ...(toolSections.some((section) => section.kind === 'error')
          ? [{ id: 'error' as const, label: t('contextPage.raw.section.error') }]
          : []),
      ]
    : []

  const renderReaderBody = () => {
    if (selectedPart === null) {
      return <div className="ctx-raw-reader-empty">{t('contextPage.raw.selectPart')}</div>
    }
    if (readerLoading) {
      return <div className="ctx-raw-reader-empty">{t('contextPage.raw.loading')}</div>
    }
    if (readerError) {
      return (
        <div className="ctx-raw-reader-empty">
          <span>{t('contextPage.raw.errorLoad')}</span>
          <button type="button" className="ctx-page-text-btn" onClick={partState.retry}>
            {t('action.retry')}
          </button>
        </div>
      )
    }
    if (!reader) return <div className="ctx-raw-reader-empty">{t('contextPage.raw.loading')}</div>
    if (!reader.ok) {
      return <div className="ctx-raw-reader-empty">{t('contextPage.raw.previewUnavailable')}</div>
    }
    if (toolSections) {
      const active = toolTab === 'all' ? null : toolSections.find((section) => section.kind === toolTab) ?? null
      return (
        <div className="ctx-raw-reader-body" ref={setReaderOs}>
          {active ? (
            <pre className={`ctx-raw-pre${active.kind === 'error' ? ' error' : ''}`}>
              {active.text ? formatBody(active.text) : t('contextPage.raw.empty')}
            </pre>
          ) : (
            toolSections.map((section) => (
              <div key={section.kind} className="ctx-raw-section">
                <div className={`ctx-raw-section-label${section.kind === 'error' ? ' error' : ''}`}>
                  {section.kind === 'input'
                    ? t('contextPage.raw.section.input')
                    : section.kind === 'output'
                      ? t('contextPage.raw.section.output')
                      : t('contextPage.raw.section.error')}
                </div>
                <pre className={`ctx-raw-pre${section.kind === 'error' ? ' error' : ''}`}>
                  {section.text ? formatBody(section.text) : t('contextPage.raw.empty')}
                </pre>
              </div>
            ))
          )}
          {reader.images && reader.images.length > 0 && <ImageCards images={reader.images} />}
        </div>
      )
    }
    if (reader.meta === 'encrypted-thinking') {
      return <div className="ctx-raw-reader-empty">{t('contextPage.raw.encryptedThinking')}</div>
    }
    return (
      <div className="ctx-raw-reader-body" ref={setReaderOs}>
        {reader.text ? (
          <pre className="ctx-raw-pre">{formatBody(reader.text)}</pre>
        ) : (
          <div className="ctx-raw-reader-empty">{t('contextPage.raw.empty')}</div>
        )}
        {reader.images && reader.images.length > 0 && <ImageCards images={reader.images} />}
      </div>
    )
  }

  return (
    <Overlay
      onClose={onClose}
      ariaLabel={t('contextPage.raw.title')}
      variant="modal"
      cardClassName="context-raw-modal"
    >
      <div className="ctx-raw-dialog">
        <header className="ctx-raw-header">
          <h3>{t('contextPage.raw.title')}</h3>
          <button type="button" className="ctx-page-icon-btn" aria-label={t('action.close')} onClick={onClose}>
            <IconX size={14} />
          </button>
        </header>
        {loading && !raw ? (
          <div className="ctx-raw-empty">{t('contextPage.raw.loading')}</div>
        ) : error && !raw ? (
          <div className="ctx-raw-empty">
            <span>{t('contextPage.raw.errorTitle')}</span>
            <button type="button" className="ctx-page-text-btn" onClick={retry}>
              {t('action.retry')}
            </button>
          </div>
        ) : parts.length === 0 ? (
          <div className="ctx-raw-empty">{t('contextPage.raw.noParts')}</div>
        ) : (
          <div className="ctx-raw-content">
            <div className="ctx-raw-filterbar">
              <div className="ctx-mode-group">
                {filterTab('all', t('contextPage.raw.filterAll'))}
                {filterTab('system', t('contextPage.raw.slot.system'))}
                {filterTab('tools', t('contextPage.raw.slot.tools'))}
                {filterTab('messages', t('contextPage.raw.slot.messages'))}
              </div>
              <span className="ctx-raw-summary">{summaryText}</span>
            </div>
            <TapeBar
              parts={parts}
              selectedIndex={selectedIndex}
              onSelect={(index) => selectPart(index, true)}
              label={t('contextPage.raw.orderAria')}
            />
            <div className="ctx-raw-main">
              <div
                className="ctx-raw-rail"
                ref={railRef}
                onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
              >
                <div className="ctx-raw-rail-space" style={{ height: totalHeight }}>
                  {rows.slice(startRow, endRow).map((row, offset) => {
                    const rowIndex = startRow + offset
                    const top = rowIndex * RAIL_ROW_HEIGHT
                    if (row.kind === 'header') {
                      return (
                        <div
                          key={`h:${row.slot}:${rowIndex}`}
                          className="ctx-raw-rail-header"
                          style={{ top }}
                        >
                          <span>
                            {t(slotLabelKey(row.slot))} · {row.count}
                          </span>
                          <span>{formatTokens(row.tokens)}</span>
                        </div>
                      )
                    }
                    const part = row.part
                    const selected = part.index === selectedIndex
                    return (
                      <button
                        key={`p:${part.index}`}
                        type="button"
                        className={`ctx-raw-rail-row${selected ? ' selected' : ''}`}
                        style={{ top }}
                        aria-selected={selected}
                        onClick={() => selectPart(part.index, false)}
                      >
                        <span className="ctx-raw-dot" data-ctx-tone={part.category} aria-hidden />
                        <span className="ctx-raw-row-title">{part.title}</span>
                        <span className="ctx-raw-row-tokens">
                          {part.tokens > 0 ? formatTokens(part.tokens) : '—'}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="ctx-raw-reader">
                {selectedPart && (
                  <div className="ctx-raw-reader-header">
                    <div className="ctx-raw-reader-title">
                      <span className="ctx-raw-dot" data-ctx-tone={selectedPart.category} aria-hidden />
                      <span className="ctx-raw-reader-name">{selectedPart.title}</span>
                    </div>
                    <div className="ctx-raw-reader-sub" title={
                      [
                        selectedPart.chars > 0 ? t('contextPage.raw.chars', { count: selectedPart.chars }) : null,
                        t('contextPage.raw.offsetTokens', { tokens: formatTokens(selectedPart.offsetTokens) }),
                        selectedPart.meta,
                      ].filter(Boolean).join(' · ')
                    }>
                      {selectedPart.wire}
                      {' · '}
                      {selectedPart.tokens > 0
                        ? t('contextPage.raw.approxTokens', { tokens: formatTokens(selectedPart.tokens) })
                        : t('contextPage.raw.requestTime')}
                    </div>
                    <div className="ctx-raw-reader-actions">
                      <button
                        type="button"
                        className="ctx-page-icon-btn"
                        aria-label={t('contextPage.raw.prevPart')}
                        title={t('contextPage.raw.prevPart')}
                        disabled={prevIndex == null}
                        onClick={() => prevIndex != null && selectPart(prevIndex, true)}
                      >
                        <IconChevronLeft size={14} />
                      </button>
                      <button
                        type="button"
                        className="ctx-page-icon-btn"
                        aria-label={t('contextPage.raw.nextPart')}
                        title={t('contextPage.raw.nextPart')}
                        disabled={nextIndex == null}
                        onClick={() => nextIndex != null && selectPart(nextIndex, true)}
                      >
                        <IconChevronRight size={14} />
                      </button>
                      <button
                        type="button"
                        className="ctx-page-text-btn"
                        disabled={!copyText}
                        onClick={handleCopy}
                      >
                        <IconCopy size={12} /> {copied ? t('contextPage.raw.copied') : t('contextPage.raw.copy')}
                      </button>
                    </div>
                  </div>
                )}
                {toolTabs.length > 0 && (
                  <div className="ctx-raw-tool-tabs" role="group">
                    {toolTabs.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        className={`ctx-mode-btn${toolTab === tab.id ? ' on' : ''}`}
                        aria-pressed={toolTab === tab.id}
                        onClick={() => setToolTab(tab.id)}
                      >
                        {tab.label}
                        {tab.id !== 'all' && (
                          <span className="ctx-raw-tab-tokens">
                            {formatTokens(toolSections?.find((section) => section.kind === tab.id)?.tokens ?? 0)}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                {renderReaderBody()}
              </div>
            </div>
          </div>
        )}
      </div>
    </Overlay>
  )
}

type RailRow =
  | { kind: 'header'; slot: ContextRawPart['slot']; count: number; tokens: number }
  | { kind: 'item'; part: ContextRawPart }

function buildRows(parts: readonly ContextRawPart[]): RailRow[] {
  const rows: RailRow[] = []
  let lastSlot: ContextRawPart['slot'] | null = null
  for (const part of parts) {
    if (part.slot !== lastSlot) {
      lastSlot = part.slot
      rows.push({ kind: 'header', slot: part.slot, count: 0, tokens: 0 })
    }
    rows.push({ kind: 'item', part })
  }
  // Fill header counts/tokens from the full slot (each slot appears once).
  for (const row of rows) {
    if (row.kind !== 'header') continue
    for (const part of parts) {
      if (part.slot === row.slot) {
        row.count += 1
        row.tokens += part.tokens
      }
    }
  }
  return rows
}
