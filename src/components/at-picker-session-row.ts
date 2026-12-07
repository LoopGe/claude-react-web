import type { SessionInfo } from '../types'
import type { TFunction } from '../i18n/useT'
import { statusLabel, tabDotStatus } from '../utils/session-status'
import type { AtPickerRow } from './at-picker-rows'

type SessionRow = Extract<AtPickerRow, { kind: 'session' }>

/** Drop the rows a mention must never offer. Side chats (`parentId` set) are an
 *  ephemeral fork of a parent that is already in the list, so their transcript
 *  is a strict subset of an existing candidate — pure noise. The session the
 *  composer belongs to is excluded too: a self-reference buys nothing. */
export function isOfferableSession(s: SessionInfo, currentId?: string): boolean {
  return s.parentId === undefined && (currentId === undefined || s.id !== currentId)
}

/** One `@`-menu session candidate, or null when the session must not be
 *  offered at all.
 *
 *  The status fields come from the SAME fold the sidebar card and header tabs
 *  use (`tabDotStatus` / `statusLabel`), so a dot can never disagree across
 *  surfaces and no new state vocabulary is introduced here. They are a hint,
 *  not a gate: a dormant or terminated session still yields a readable
 *  transcript snapshot at send time, so the row stays pickable and the status
 *  only tells the user what they are about to reference. */
export function sessionAtRow(
  s: SessionInfo,
  currentId: string | undefined,
  t: TFunction<'status'>,
): SessionRow | null {
  if (!isOfferableSession(s, currentId)) return null
  const title = (s.title ?? '').trim()
  const status = tabDotStatus(s)
  // A bare "Dormant" (or a live session's "Live") adds nothing the dot/cwd
  // already says. A dormant session carrying an error is different: it frames
  // the failed resume, which is exactly what the user needs before picking it.
  const statusText =
    status === null || (status === 'dormant' && s.error == null) ? undefined : statusLabel(s, t)
  return {
    kind: 'session',
    id: s.id,
    label: title !== '' ? title : t('session.fallbackLabel', { id: s.id.slice(0, 8) }),
    ...(s.cwd === undefined || s.cwd === '' ? {} : { subtitle: s.cwd }),
    ...(status === null ? {} : { status }),
    ...(statusText === undefined ? {} : { statusText }),
  }
}
