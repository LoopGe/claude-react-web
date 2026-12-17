// Generic plugin-raised approval (plugin API 2.5, `ui.dialogs` permission).
//
// A plugin asks the host to render an approval dialog through the existing
// pending-question channel and receives the user's decision. The host owns
// presentation and localization; the plugin owns what the decision grants.

import { isLocalizedText, localizedTextStrings, type LocalizedText } from './localized-text.js'

const MAX_TEXT_CHARS = 4000
const MAX_WARNING_CHARS = 2000
const MAX_SUBJECT_NAME_CHARS = 200
const MAX_SUBJECT_DETAIL_CHARS = 1000
const MAX_SUBJECT_ICON_CHARS = 96 * 1024
const SUBJECT_ICON_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/

export interface PluginApprovalRequest {
  /** Main question shown as the dialog body. */
  title: LocalizedText
  /** Supporting sentence under the subject and title. */
  detail?: LocalizedText
  /** Risk notice shown as a prominent callout. */
  warning?: LocalizedText
  /** Entity being approved (e.g. an application name, path and icon). */
  subject?: {
    name: string
    detail?: string
    /** Optional small raster icon as a `data:image/...;base64,...` URL. */
    icon?: string
  }
  /** Offer the persistent "Always allow" / "Always deny" choices. */
  remember?: boolean
}

export type PluginApprovalResult =
  | { outcome: 'approved'; remember: boolean }
  | { outcome: 'denied'; remember: boolean }
  | { outcome: 'cancelled' }
  | { outcome: 'unavailable'; reason: string }

/** Options accepted by `dialogs.approve`. */
export interface PluginApprovalOptions {
  signal?: AbortSignal
}

/** Tool-context surface: already bound to the calling session. */
export interface PluginDialogsApi {
  approve(request: PluginApprovalRequest, api?: PluginApprovalOptions): Promise<PluginApprovalResult>
}

/** Service-context surface: the caller names the session explicitly. */
export interface PluginDialogsService {
  approve(
    sessionId: string,
    request: PluginApprovalRequest,
    api?: PluginApprovalOptions,
  ): Promise<PluginApprovalResult>
}

function boundedText(value: unknown, maxChars: number): LocalizedText | null {
  if (!isLocalizedText(value)) return null
  // A malformed locale map must be rejected here: resolveLocalizedText calls
  // string methods on every entry, so a non-string value would throw in render.
  if (typeof value === 'object') {
    if (Object.values(value).some((entry) => entry !== undefined && typeof entry !== 'string')) return null
  }
  if (localizedTextStrings(value).some((text) => text.length > maxChars)) return null
  return value
}

/** Validate a plugin-supplied approval request at the host boundary. Returns
 *  null for a malformed request so the host never parks an unrenderable
 *  pending on the user's session. */
export function normalizeApprovalRequest(value: unknown): PluginApprovalRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>

  const title = boundedText(record.title, MAX_TEXT_CHARS)
  if (title === null) return null
  const request: PluginApprovalRequest = { title }

  if (record.detail !== undefined) {
    const detail = boundedText(record.detail, MAX_TEXT_CHARS)
    if (detail === null) return null
    request.detail = detail
  }
  if (record.warning !== undefined) {
    const warning = boundedText(record.warning, MAX_WARNING_CHARS)
    if (warning === null) return null
    request.warning = warning
  }
  if (record.subject !== undefined) {
    const subject = record.subject
    if (!subject || typeof subject !== 'object' || Array.isArray(subject)) return null
    const { name, detail, icon } = subject as Record<string, unknown>
    if (typeof name !== 'string' || name.trim() === '' || name.length > MAX_SUBJECT_NAME_CHARS) return null
    if (detail !== undefined && (typeof detail !== 'string' || detail.length > MAX_SUBJECT_DETAIL_CHARS)) {
      return null
    }
    if (
      icon !== undefined
      && (typeof icon !== 'string' || icon.length > MAX_SUBJECT_ICON_CHARS || !SUBJECT_ICON_DATA_URL.test(icon))
    ) {
      return null
    }
    request.subject = {
      name,
      ...(detail === undefined ? {} : { detail }),
      ...(icon === undefined ? {} : { icon }),
    }
  }
  if (record.remember !== undefined) {
    if (typeof record.remember !== 'boolean') return null
    request.remember = record.remember
  }
  return request
}