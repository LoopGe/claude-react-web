import { useState } from 'react'
import { useT } from '../i18n/useT'
import type { DraftFile } from '../hooks/useFileDrafts'
import type { FileAttachmentRef } from '../../shared/attachments'
import { uploadPreviewKind } from '../../shared/uploads'
import { formatBytes } from '../utils/format'
import { IconFileText, IconX } from './icons/ToolIcons'
import { UploadPdfModal } from './UploadPdfModal'

/** Draft file chips: upload progress, failure/retry, removal, and a
 *  ready-state link to the stored copy. A ready PDF chip opens the in-app
 *  preview (bytes fetched by upload id) instead of the download link.
 *  Mirrors ComposerImagePreviews. */
export function ComposerFilePreviews({
  files,
  onRemove,
  onRetry,
}: {
  files: readonly DraftFile[]
  onRemove: (key: string) => void
  onRetry: (key: string) => void
}) {
  const tRuntime = useT('runtime')
  const t = useT('chat')
  const [pdfPreview, setPdfPreview] = useState<FileAttachmentRef | null>(null)
  return (
    <div className="file-previews">
      {files.map((file) => {
        const name = file.upload?.name ?? file.file?.name ?? 'file'
        const size = file.upload?.size ?? file.total
        const progress = file.total > 0 ? file.loaded / file.total : 0
        const contentUrl = file.upload === undefined
          ? undefined
          : `/api/uploads/${encodeURIComponent(file.upload.id)}/content`
        const pdfRef =
          file.upload !== undefined && uploadPreviewKind(file.upload.name) === 'pdf'
            ? file.upload
            : null
        const body = (
          <>
            <IconFileText size={16} className="file-preview-icon" />
            <span className="file-preview-name">{name}</span>
            <span className="file-preview-meta">
              {file.status === 'uploading'
                ? t('composer.file.uploading')
                : file.status === 'error'
                  ? file.error ?? tRuntime('upload.failed')
                  : formatBytes(size)}
            </span>
          </>
        )
        return (
          <div
            key={file.key}
            className={`file-preview-card${file.status === 'error' ? ' file-preview-failed' : ''}`}
          >
            {pdfRef !== null ? (
              <button
                type="button"
                className="file-preview-body"
                title={name}
                onClick={() => setPdfPreview(pdfRef)}
              >
                {body}
              </button>
            ) : contentUrl === undefined ? (
              <span className="file-preview-body" title={name}>{body}</span>
            ) : (
              <a
                className="file-preview-body"
                href={contentUrl}
                target="_blank"
                rel="noreferrer"
                title={name}
              >
                {body}
              </a>
            )}
            {file.status === 'error' && file.file !== undefined && (
              <button type="button" className="file-preview-retry" onClick={() => onRetry(file.key)}>
                {t('action.retry')}
              </button>
            )}
            <button
              type="button"
              className="file-preview-remove"
              aria-label={t('composer.file.removeAria', { name })}
              onClick={() => onRemove(file.key)}
            >
              <IconX size={12} />
            </button>
            {file.status === 'uploading' && (
              <span className="file-preview-track" aria-hidden>
                <span
                  className="file-preview-bar"
                  style={{ width: `${Math.min(100, Math.max(0, progress * 100))}%` }}
                />
              </span>
            )}
          </div>
        )
      })}
      {pdfPreview !== null && (
        <UploadPdfModal file={pdfPreview} onClose={() => setPdfPreview(null)} />
      )}
    </div>
  )
}
