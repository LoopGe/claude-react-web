// Dialog shown when the user switches the active provider profile from the
// top-left ProfileSwitcher. Lets them choose which live (idle, follow-global)
// sessions to restart into the newly-active profile now, instead of those
// sessions silently keeping their old spawn-time profile until a manual
// restart. Reuses the `.modal-*` chrome family shared by the other dialogs.
//
// The `modal` variant (not `perm`) is load-bearing, not cosmetic. `perm` is a
// PANEL-scoped variant: `.perm-overlay` is `position: absolute`, so `inset: 0`
// resolves against the nearest positioned ancestor. The ProfileSwitcher mounts
// this dialog from the app header, where that ancestor is `.profile-switcher`
// (`position: relative`, the size of the trigger button, ~150x30). The card
// then clips to that sliver — invisible — while its focus trap stays active and
// pulls focus back out of whatever the user clicks next, so the whole app reads
// as frozen and the switch can never be confirmed. `modal` is one of the
// FIXED_BACKDROP_VARIANTS (see Overlay.tsx), so it portals to <body> and covers
// the viewport regardless of who mounts it. `profile-activate-card` pins the
// card's layout for that layer (git-panel.css) — see the note there.

import { useState } from 'react'
import { Overlay } from './Overlay'
import { useT } from '../i18n/useT'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import type { SessionInfo } from '../types'
import { Checkbox } from './ui/FormControls'

interface Props {
  /** Name of the profile being activated (for the dialog title). */
  profileName: string
  /** Candidate sessions — idle + running + follow-global (empty profileId). */
  sessions: SessionInfo[]
  /** Disables the footer while the mutation is in flight. */
  busy?: boolean
  /** Called with the selected session ids on confirm. */
  onConfirm: (ids: string[]) => void | Promise<void>
  onCancel: () => void
  surfaceParentId?: string
}

export function ProfileActivateDialog({ profileName, sessions, busy = false, onConfirm, onCancel, surfaceParentId }: Props) {
  const t = useT('settings')
  const [selected, setSelected] = useState<Set<string>>(() => new Set(sessions.map((s) => s.id)))

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // The capped (260px) session list is the dialog's primary scroller — same
  // overlay scrollbar every other dialog uses, instead of the native 10px bar.
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  // The outer section carries the unified thumb as well, matching every other
  // dialog scroll body wherever the card cap lets it overflow.
  const setSectionOs = useOverlayScrollbar({ autoHide: 'leave' })

  return (
    <Overlay
      variant="modal"
      cardClassName="profile-activate-card"
      ariaLabel={t('profiles.activate.aria')}
      motion="motion"
      surfaceParentId={surfaceParentId}
      onClose={onCancel}
      canCloseOnEscape={() => !busy}
      canCloseOnBackdrop={() => !busy}
    >
      <div className="modal-header">
        <h3>{t('profiles.activate.title', { name: profileName })}</h3>
      </div>
      <div className="modal-section" ref={setSectionOs}>
        <p className="confirm-dialog-message">
          {sessions.length === 0
            ? t('profiles.activate.noLive')
            : t('profiles.activate.selectLive')}
        </p>
        {sessions.length > 0 && (
          // Non-scrolling positioning wrapper for the list's overlay track.
          // The track must NOT be parented to the scrolling .modal-section: an
          // abspos child of a scroller scrolls with the content and
          // double-subtracts scrollTop, misplacing the thumb. Same shape as
          // ProfileCreateDialog's .modal-section-content wrapper.
          <div>
            <ul className="profile-activate-sessions" ref={setListOs}>
              {sessions.map((s) => (
                <li key={s.id}>
                  <label className="profile-activate-session">
                    <Checkbox
                      checked={selected.has(s.id)}
                      onChange={() => toggle(s.id)}
                      disabled={busy}
                    />
                    <span className="profile-activate-session-meta">
                      <span className="profile-activate-session-title truncate">{s.title || s.id}</span>
                      {s.model ? <span className="profile-activate-session-model">{s.model}</span> : null}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div className="modal-footer">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          {t('action.cancel')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => { void onConfirm(Array.from(selected)) }}
          disabled={busy}
        >
          {busy
            ? t('profiles.activate.working')
            : sessions.length === 0
              ? t('profiles.activate.switch')
              : t.plural('profiles.activate.restart', selected.size)}
        </button>
      </div>
    </Overlay>
  )
}