// HTML file preview: a sandboxed iframe over the existing read-file bytes,
// with a source view one click away.
//
// This is a FILE preview, not an artifact / message protocol. The resource
// pane already owns the address, the read, and the tab; this component only
// decides preview-vs-source and builds the frame document.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Overlay } from '../Overlay'
import { NumberedCode } from './NumberedCode'
import { buildHtmlPreviewDocument } from './html-preview-document'
import { OpenInSystemBrowserButton } from './OpenInSystemBrowserButton'
import { detectLanguage, splitFilePath } from '../../utils/file-display'
import { isAbsolutePath } from '../../utils/paths'
import { useT } from '../../i18n/useT'
import { IconMaximize2, IconRefresh, IconX } from '../icons/ToolIcons'

interface HtmlPreviewFrameProps {
  html: string
  title: string
  onShowSource: () => void
  /** Re-read the file. Absent for immutable sources (uploads). */
  onReload?: () => void
  /** Right-pinned trailing bar node (the open-with trigger wrapper). */
  tail?: ReactNode
}

function HtmlPreviewFrame({ html, title, onShowSource, onReload, tail }: HtmlPreviewFrameProps) {
  const t = useT('files')
  const srcdoc = useMemo(() => buildHtmlPreviewDocument(html), [html])
  const [reloadNonce, setReloadNonce] = useState(0)
  const [expanded, setExpanded] = useState(false)

  const reload = () => {
    setReloadNonce((n) => n + 1)
    onReload?.()
  }

  if (srcdoc === null) {
    return (
      <div className="file-viewer-html">
        <div className="file-viewer-html-bar">
          <button type="button" className="btn file-viewer-source-toggle" onClick={onShowSource}>
            {t('preview.viewSource')}
          </button>
          <span className="file-viewer-html-hint">{t('preview.htmlFailed')}</span>
          {tail}
        </div>
      </div>
    )
  }

  const frame = (
    <iframe
      key={reloadNonce}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={srcdoc}
      className="file-viewer-html-iframe"
    />
  )

  const reloadButton = onReload && (
    <button
      type="button"
      className="btn btn-icon-sm"
      onClick={reload}
      aria-label={t('preview.htmlReload')}
      title={t('preview.htmlReload')}
    >
      <IconRefresh size={12} />
    </button>
  )

  return (
    <div className="file-viewer-html">
      <div className="file-viewer-html-bar">
        <button type="button" className="btn file-viewer-source-toggle" onClick={onShowSource}>
          {t('preview.viewSource')}
        </button>
        <span className="file-viewer-html-hint">{t('preview.htmlSandboxHint')}</span>
        {reloadButton}
        <button
          type="button"
          className="btn btn-icon-sm"
          onClick={() => setExpanded(true)}
          aria-label={t('preview.htmlExpand')}
          title={t('preview.htmlExpand')}
        >
          <IconMaximize2 size={12} />
        </button>
        {tail}
      </div>
      {!expanded && frame}
      {expanded && (
        <Overlay
          open={expanded}
          onClose={() => setExpanded(false)}
          variant="modal"
          cardClassName="html-preview-modal"
          ariaLabel={title}
        >
          <div className="file-viewer-html-bar html-preview-modal-bar">
            <span className="file-viewer-html-hint">{title}</span>
            {reloadButton}
            <button
              type="button"
              className="btn btn-icon-sm"
              onClick={() => setExpanded(false)}
              aria-label={t('preview.htmlClose')}
              title={t('preview.htmlClose')}
            >
              <IconX size={12} />
            </button>
          </div>
          {frame}
        </Overlay>
      )}
    </div>
  )
}

export interface HtmlFilePreviewProps {
  path: string
  title: string
  contents: string
  truncated: boolean
  encoding?: 'utf-8' | 'base64'
  /** 1-based navigation target from a Markdown `#L…` link. */
  line?: number
  endLine?: number
  revision?: number
  onReload?: () => void
  /** Trailing bar action (the file preview's open-with trigger). */
  trailing?: ReactNode
}

export function HtmlFilePreview({
  path,
  title,
  contents,
  truncated,
  encoding,
  line,
  endLine,
  revision = 0,
  onReload,
  trailing,
}: HtmlFilePreviewProps) {
  const t = useT('files')
  // The open-in-browser action joins the open-with trigger at the right edge
  // of the HTML preview bar. Upload tabs pass a bare display name as `path`,
  // which has no file on this machine to open.
  const browserAction = isAbsolutePath(path) ? <OpenInSystemBrowserButton path={path} /> : null
  const tail = trailing || browserAction ? (
    <span className="file-viewer-tail">
      {trailing}
      {browserAction}
    </span>
  ) : null
  // A line target starts in source view so the jump lands on a real line, and
  // re-applies on every reopen (revision bump) — the same rule the markdown
  // branch follows.
  const [showSource, setShowSource] = useState(line != null)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: a reopened line target forces the source view
    if (line != null) setShowSource(true)
  }, [line, revision])

  const previewable = !truncated && encoding !== 'base64'
  const empty = contents.trim() === ''

  if (showSource || !previewable) {
    return (
      <div className="file-viewer-html">
        <div className="file-viewer-html-bar">
          {previewable && (
            <button
              type="button"
              className="btn file-viewer-source-toggle"
              onClick={() => setShowSource(false)}
            >
              {t('preview.viewPreview')}
            </button>
          )}
          {!previewable && (
            <span className="file-viewer-html-hint">
              {truncated ? t('preview.htmlTooLarge') : t('preview.htmlFailed')}
            </span>
          )}
          {tail}
        </div>
        <NumberedCode
          contents={contents}
          lang={detectLanguage(path) ?? undefined}
          label={splitFilePath(title).base || title}
          line={line}
          endLine={endLine}
          revision={revision}
        />
        {truncated && <div className="hint file-viewer-truncated">{t('preview.truncated')}</div>}
      </div>
    )
  }

  if (empty) {
    return (
      <div className="file-viewer-html">
        <div className="file-viewer-html-bar">
          <button
            type="button"
            className="btn file-viewer-source-toggle"
            onClick={() => setShowSource(true)}
          >
            {t('preview.viewSource')}
          </button>
          <span className="file-viewer-html-hint">{t('preview.htmlEmpty')}</span>
          {tail}
        </div>
      </div>
    )
  }

  return (
    <HtmlPreviewFrame
      html={contents}
      title={title}
      onShowSource={() => setShowSource(true)}
      onReload={onReload}
      tail={tail}
    />
  )
}