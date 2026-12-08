// Persistent notice for a turn the provider ended at its per-request output
// cap (DSH parity). It sits between the closing assistant and the turn-tail so
// the preserved partial output stays above and the tail keeps its branch
// action. This is a warning, not a failure: the result frame is still a
// success and the turn-tail row stays quiet.

import { useT } from '../../i18n/useT'

export function TurnMaxTokensNotice() {
  const t = useT('transcript')
  return (
    <div className="turn-notice" role="status">
      <span className="turn-notice-dot" aria-hidden />
      <div className="turn-notice-copy">
        <span className="turn-notice-title">{t('turn.maxTokens')}</span>
        <span className="turn-notice-hint">{t('turn.maxTokens.hint')}</span>
      </div>
    </div>
  )
}