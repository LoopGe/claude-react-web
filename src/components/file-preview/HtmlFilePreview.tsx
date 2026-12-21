// HTML file preview: a sandboxed iframe with a source view one click away.
//
// Workspace files render through a GRANT-SCOPED PREVIEW ORIGIN
// (`/api/preview/<grantId>/…`): the server serves the file's whole directory
// with a CSP that pins scripts, styles, media and relative fetches to that
// directory, so a prototype's sibling css/js load naturally while the network
// stays shut. The iframe stays sandboxed without allow-same-origin (opaque
// origin) and a server-injected guard keeps in-directory navigation working
// while blocking links out of the grant.
//
// Upload-sourced HTML (a bare display name, no filesystem path to grant)
// keeps the older srcdoc path: inline scripts/styles only, everything else
// blocked. This is a FILE preview, not an artifact / message protocol.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Overlay } from '../Overlay'
import { NumberedCode } from './NumberedCode'
import { buildHtmlPreviewDocument } from './html-preview-document'
import { OpenInSystemBrowserButton } from './OpenInSystemBrowserButton'
import { detectLanguage, splitFilePath } from '../../utils/file-display'
import { isAbsolutePath } from '../../utils/paths'
import { api } from '../../hooks/useApi'
import { useT } from '../../i18n/useT'
import { IconMaximize2, IconRefresh, IconX } from '../icons/ToolIcons'

interface HtmlPreviewFrameProps {
  /** Grant-mode: the preview-origin URL to load. */
  src?: string
  /** Srcdoc-mode (uploads): the normalized document. */
  srcdoc?: string
  title: string
  onShowSource: () => void
  /** Re-read the file. Absent for immutable sources (uploads). */
  onReload?: () => void
  /** Right-pinned trailing bar node (the open-with trigger wrapper). */
  tail?: ReactNode
  /** The sandbox-hint copy for the active mode. */
  hint: string
}

function HtmlPreviewFrame({ src, srcdoc, title, onShowSource, onReload, tail, hint }: HtmlPreviewFrameProps) {
  const t = useT('files')
  const [reloadNonce, setReloadNonce] = useState(0)
  const [expanded, setExpanded] = useState(false)

  const reload = () => {
    setReloadNonce((n) => n + 1)
    onReload?.()
  }

  const frame = (
    <iframe
      key={reloadNonce}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      {...(src !== undefined ? { src } : { srcDoc: srcdoc })}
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
        <span className="file-viewer-html-hint">{hint}</span>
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

/** The bar-only state scaffold (no frame): the minting / grant-failed /
 *  srcdoc-failed variants share this exact row. */
function PreviewBarState({
  onShowSource,
  hint,
  action,
  tail,
}: {
  onShowSource: () => void
  hint: string
  action?: ReactNode
  tail: ReactNode
}) {
  const t = useT('files')
  return (
    <div className="file-viewer-html">
      <div className="file-viewer-html-bar">
        <button type="button" className="btn file-viewer-source-toggle" onClick={onShowSource}>
          {t('preview.viewSource')}
        </button>
        <span className="file-viewer-html-hint">{hint}</span>
        {action}
        {tail}
      </div>
    </div>
  )
}

/** Mint (and re-mint) the preview grant for one absolute path. */
function usePreviewGrant(path: string, enabled: boolean, retry: number) {
  const [grant, setGrant] = useState<{ status: 'minting' } | { status: 'ready'; url: string } | { status: 'failed' }>(
    { status: 'minting' },
  )
  const generation = useRef(0)
  useEffect(() => {
    if (!enabled) return
    const gen = ++generation.current
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: a re-mint must leave the stale 'ready' frame behind immediately
    setGrant({ status: 'minting' })
    api
      .post<{ url: string }>('/preview-grants', { path, origin: window.location.origin })
      .then((res) => {
        if (generation.current === gen) setGrant({ status: 'ready', url: res.url })
      })
      .catch(() => {
        if (generation.current === gen) setGrant({ status: 'failed' })
      })
  }, [path, enabled, retry])
  return grant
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
  const absolute = isAbsolutePath(path)
  const browserAction = absolute ? <OpenInSystemBrowserButton path={path} /> : null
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
  const [grantRetry, setGrantRetry] = useState(0)
  const grant = usePreviewGrant(path, absolute && previewable && !showSource && !empty, grantRetry)
  // The srcdoc path serves upload-sourced HTML only (no filesystem path).
  const srcdoc = absolute || showSource ? null : buildHtmlPreviewDocument(contents)

  const onGrantReload = useCallback(() => {
    setGrantRetry((n) => n + 1)
  }, [])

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
      <PreviewBarState
        onShowSource={() => setShowSource(true)}
        hint={t('preview.htmlEmpty')}
        tail={tail}
      />
    )
  }

  if (absolute) {
    if (grant.status === 'minting') {
      return (
        <PreviewBarState
          onShowSource={() => setShowSource(true)}
          hint={t('preview.htmlGranting')}
          tail={tail}
        />
      )
    }
    if (grant.status === 'failed') {
      return (
        <PreviewBarState
          onShowSource={() => setShowSource(true)}
          hint={t('preview.htmlGrantFailed')}
          tail={tail}
          action={
            <button
              type="button"
              className="btn btn-icon-sm"
              onClick={onGrantReload}
              aria-label={t('preview.htmlReload')}
              title={t('preview.htmlReload')}
            >
              <IconRefresh size={12} />
            </button>
          }
        />
      )
    }
    return (
      <HtmlPreviewFrame
        src={grant.url}
        title={title}
        onShowSource={() => setShowSource(true)}
        // Re-mint alongside the re-read: a grant can expire (sliding TTL) or
        // die with a server restart, and reload is the user's recovery.
        onReload={() => {
          onGrantReload()
          onReload?.()
        }}
        tail={tail}
        hint={t('preview.htmlOriginHint')}
      />
    )
  }

  // Upload-sourced HTML: the srcdoc sandbox (inline scripts/styles only).
  if (srcdoc === null) {
    return (
      <PreviewBarState
        onShowSource={() => setShowSource(true)}
        hint={t('preview.htmlFailed')}
        tail={tail}
      />
    )
  }
  return (
    <HtmlPreviewFrame
      srcdoc={srcdoc}
      title={title}
      onShowSource={() => setShowSource(true)}
      onReload={onReload}
      tail={tail}
      hint={t('preview.htmlSandboxHint')}
    />
  )
}
