// In-app help overlay — lists the available slash commands (when provided)
// and all registered keyboard shortcuts in scrollable tables. Triggered via
// the `/help` slash command (with commands) or Shift+/ / the command palette
// (shortcuts only).

import { useCallback, useRef, useState } from 'react'
import type { Shortcut } from '../hooks/useKeyboardShortcuts'
import type { SlashCommand } from '../types'
import { formatCombo } from '../utils/format-combo'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useSlidingLens } from '../hooks/useSlidingLens'
import { useMergedRef } from '../utils/mergedRef'
import { useT } from '../i18n/useT'
import { Overlay } from './Overlay'

type Tab = 'commands' | 'shortcuts'

interface Props {
  open: boolean
  onClose: () => void
  shortcuts: Shortcut[]
  /** Slash commands to list above the keyboard shortcuts. Empty when help is
   *  opened via the Mod+? shortcut (shortcuts-only view). */
  commands?: SlashCommand[]
}

export function ShortcutHelp({ open, onClose, shortcuts, commands = [] }: Props) {
  const t = useT('help')
  // Filter to only shortcuts with a description (undocumented ones are
  // intentionally hidden from the cheat sheet).
  const visible = shortcuts.filter((s) => s.description)
  const showCommands = commands.length > 0
  // Default to the commands tab when commands are available (the `/help`
  // entry point); otherwise only the shortcuts tab exists. The parent
  // conditionally renders this component (mounts on open, unmounts on
  // close) so useState re-initializes fresh each time the dialog opens.
  const [tab, setTab] = useState<Tab>(commands.length > 0 ? 'commands' : 'shortcuts')
  const tabsRef = useRef<HTMLDivElement>(null)
  const { lensRef: tabLensRef, ready: tabLensReady } = useSlidingLens(
    tabsRef,
    '.global-settings-tab.active',
    2,
    4,
  )

  // The commands and shortcuts tables are different heights; tween the section
  // between them instead of jumping. The measure caps at the card ceiling
  // (pin-independent). The observer watches the content-sized wrapper; the key
  // also drives the tween on tab swaps and late command/shortcut changes.
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  // Same overlay scrollbar every other dialog uses; without it a long
  // command/shortcut table shows the native 10px scrollbar.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.modal') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [])
  useAutoHeightTransition(bodyRef, `${tab}|${commands.length}|${visible.length}`, {
    measureTargetHeight: measureBodyHeight,
    observe: bodyContentRef,
  })

  return (
    <Overlay
      variant="modal"
      ariaLabel={showCommands ? t('panel.helpTitle') : t('panel.shortcutsTitle')}
      open={open}
      onClose={onClose}
      cardStyle={{ maxWidth: 440 }}
    >
        <div className="modal-header">
          <h3>{showCommands ? t('panel.helpTitle') : t('panel.shortcutsTitle')}</h3>
        </div>

        {showCommands && (
          <div className="global-settings-tabs shortcut-help-tabs" ref={tabsRef}>
            <span
              className="shortcut-help-lens"
              ref={tabLensRef}
              data-ready={tabLensReady ? 'true' : undefined}
              aria-hidden="true"
            />
            <button
              className={`global-settings-tab${tab === 'commands' ? ' active' : ''}`}
              onClick={() => setTab('commands')}
            >
              {t('panel.slashCommands')}
            </button>
            <button
              className={`global-settings-tab${tab === 'shortcuts' ? ' active' : ''}`}
              onClick={() => setTab('shortcuts')}
            >
              {t('panel.shortcutsTab')}
            </button>
          </div>
        )}

        <div className="modal-section" ref={bodyRefMerged}>
          <div className="modal-section-content" ref={bodyContentRef}>
          {showCommands && tab === 'commands' && (
            <table className="shortcut-table">
              <thead>
                <tr>
                  <th>{t('panel.col.command')}</th>
                  <th>{t('panel.col.description')}</th>
                </tr>
              </thead>
              <tbody>
                {commands.map((c) => (
                  <tr key={c.name}>
                    <td><kbd>/{c.name}</kbd></td>
                    <td>{c.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {(!showCommands || tab === 'shortcuts') && (
            <table className="shortcut-table">
              <thead>
                <tr>
                  <th>{t('panel.col.shortcut')}</th>
                  <th>{t('panel.col.action')}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((s) => (
                  <tr key={s.combo}>
                    <td><kbd>{formatCombo(s.combo)}</kbd></td>
                    <td>{s.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          </div>
        </div>

        <div className="modal-footer" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onClose}>{t('panel.close')}</button>
        </div>
    </Overlay>
  )
}
