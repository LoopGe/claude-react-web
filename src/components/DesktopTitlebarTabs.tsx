// Open-panel tabs in the desktop titlebar strip.
//
// Windows/macOS custom chrome has no OS tab strip, so the open Chat panels
// surface as tabs in the drag row: click focuses that panel, × closes it,
// + opens the create menu (New session… / New group…, plus New Session
// (Default) when wired) — same two-step flow as SessionNavStrip's leading +.
// The sidebar still lists ALL sessions —
// these tabs mirror only what is currently open as a panel (openSessions).
//
// The whole strip is a no-drag island inside the drag region so clicks land
// on tabs, not on window-move.

import { memo, useRef } from 'react'
import type { SessionInfo } from '../types'
import { useT } from '../i18n/useT'
import { tabDotStatus } from '../utils/session-status'
import { CreateMenuButton } from './CreateMenuButton'
import { useSlidingLens } from '../hooks/useSlidingLens'
import { HoverPopover } from './HoverPopover'
import { SessionHoverContent } from './session-list/SessionHoverContent'
import type { PromptRequest } from '../hooks/useDialogHosts'

interface Props {
  sessions: SessionInfo[]
  focusedId: string | null
  onSelect: (id: string) => void
  onClose: (id: string) => void
  /** Tabs that render a × (the shown session). Absent = every tab. A group
   *  member that is listed but not shown has nothing to close. */
  closableIds?: ReadonlySet<string>
  /** Create-menu actions (the + opens the menu first). */
  onNewSession: () => void
  /** Immediate create from server defaults — the same New Session (Default)
   *  row the sidebar offers, so every create entry point matches. */
  onNewDefaultSession?: () => void
  onCreateGroup: (name: string) => void
  askPrompt: (config: PromptRequest) => void
  maxOpen: number
  /** Resume in flight (App's transient `resuming` set) — folds the tab to
   *  'working' so a session the user just woke up pulses instead of sitting
   *  dormant-dimmed for the spawn's duration. Same prop the nav strip takes. */
  resumingIds?: ReadonlySet<string>
}

function tabLabel(s: SessionInfo, fallback: string): string {
  const title = s.title?.trim()
  if (title) return title
  // Fall back to cwd basename so an untitled session is still identifiable.
  const cwd = s.cwd?.split(/[\\/]/).filter(Boolean).pop()
  return cwd || fallback
}

/** One open-panel tab. Owns its own anchor ref so it can mount its
 *  HoverPopover without wrapping the tab (the strip's flex geometry stays
 *  untouched). */
function TitlebarTab({
  session,
  selected,
  resuming,
  focusKey,
  closable,
  onSelect,
  onClose,
}: {
  session: SessionInfo
  selected: boolean
  resuming: boolean
  /** Focused session id: a change dismisses this tab's hover card. */
  focusKey: string | null
  closable: boolean
  onSelect: (id: string) => void
  onClose: (id: string) => void
}) {
  const tStatus = useT('status')
  const t = useT('nav')
  const label = tabLabel(session, t('titlebar.fallback'))
  // ONE fold per tab: 'working' covers an active turn, a crash recovery
  // (statusClass's documented fold) and a resume in flight — all three pulse
  // instead of reading dead. 'dormant' dims the label, the rest carry a status
  // dot. No unread concept here — unread state lives on the sidebar/strip
  // surfaces.
  const status = resuming ? 'working' : tabDotStatus(session)
  const working = status === 'working'
  const tabRef = useRef<HTMLDivElement>(null)
  return (
    <>
      <div
        ref={tabRef}
        className={`titlebar-tab${selected ? ' active' : ''}${working ? ' working' : ''}${status === 'dormant' ? ' dormant' : ''}`}
        role="button"
        aria-pressed={selected}
        tabIndex={0}
        onClick={() => onSelect(session.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect(session.id)
          }
        }}
      >
        <span className="titlebar-tab-label">{label}</span>
        {working && <span className="titlebar-tab-dot" aria-hidden />}
        {!working && status && <span className={`session-status-dot status-${status}`} aria-hidden />}
        {closable && (
          <button
            type="button"
            className="titlebar-tab-close"
            aria-label={t('titlebar.closeTab', { label })}
            title={t('menu.closePanel')}
            onClick={(e) => {
              e.stopPropagation()
              onClose(session.id)
            }}
          >
            ×
          </button>
        )}
      </div>
      <HoverPopover triggerRef={tabRef} side="bottom" align="start" closeKey={focusKey}>
        <SessionHoverContent
          session={session}
          statusText={resuming ? tStatus('session.resuming') : undefined}
        />
      </HoverPopover>
    </>
  )
}

function NewButton(props: {
  onNewSession: () => void
  onNewDefaultSession?: () => void
  onCreateGroup: (name: string) => void
  askPrompt: (config: PromptRequest) => void
  newSessionDisabled: boolean
}) {
  const t = useT('nav')
  return (
    <CreateMenuButton
      className="titlebar-tab-new btn btn-icon"
      aria-label={t('titlebar.createAria')}
      title={t('newButton.title')}
      onNewSession={props.onNewSession}
      onNewDefaultSession={props.onNewDefaultSession}
      onCreateGroup={props.onCreateGroup}
      askPrompt={props.askPrompt}
      newSessionDisabled={props.newSessionDisabled}
    >
      +
    </CreateMenuButton>
  )
}

export const DesktopTitlebarTabs = memo(function DesktopTitlebarTabs({
  sessions,
  focusedId,
  onSelect,
  onClose,
  closableIds,
  onNewSession,
  onNewDefaultSession,
  onCreateGroup,
  askPrompt,
  maxOpen,
  resumingIds,
}: Props) {
  const t = useT('nav')
  const tabsRef = useRef<HTMLDivElement | null>(null)
  const { lensRef: titlebarLensRef, ready: titlebarLensReady } = useSlidingLens(tabsRef, '.titlebar-tab.active')
  // New session… is parked at panel capacity; the + itself stays so
  // New group… (no panel slot) remains reachable from the titlebar.
  const newSessionDisabled = sessions.length >= maxOpen

  if (sessions.length === 0) {
    // Still render the + so the empty titlebar offers a create path.
    return (
      <div ref={tabsRef} className="titlebar-tabs" role="group" aria-label={t('shell.openSessionsAria')}>
        <span
          ref={titlebarLensRef}
          className="titlebar-tab-lens"
          data-ready={titlebarLensReady ? 'true' : undefined}
          aria-hidden
        />
        <NewButton
          onNewSession={onNewSession}
          onNewDefaultSession={onNewDefaultSession}
          onCreateGroup={onCreateGroup}
          askPrompt={askPrompt}
          newSessionDisabled={false}
        />
      </div>
    )
  }

  return (
    // role="group" not "tablist": the ARIA tab pattern promises Left/Right
    // roving focus, which this strip does not implement (same call as
    // App.tsx's .main-toolbar). Tabs remain clickable/focusable buttons.
    <div ref={tabsRef} className="titlebar-tabs" role="group" aria-label={t('shell.openSessionsAria')}>
      <span
        ref={titlebarLensRef}
        className="titlebar-tab-lens"
        data-ready={titlebarLensReady ? 'true' : undefined}
        aria-hidden
      />
      {sessions.map((s) => (
        <TitlebarTab
          key={s.id}
          session={s}
          selected={s.id === focusedId}
          resuming={resumingIds?.has(s.id) ?? false}
          focusKey={focusedId}
          closable={closableIds ? closableIds.has(s.id) : true}
          onSelect={onSelect}
          onClose={onClose}
        />
      ))}
      <NewButton
        onNewSession={onNewSession}
        onNewDefaultSession={onNewDefaultSession}
        onCreateGroup={onCreateGroup}
        askPrompt={askPrompt}
        newSessionDisabled={newSessionDisabled}
      />
    </div>
  )
})
