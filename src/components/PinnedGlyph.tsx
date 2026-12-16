// Shared pin marker for sidebar cards and header nav tabs.

import { useT } from '../i18n/useT'
import { IconPin } from './icons/ToolIcons'

export function PinnedGlyph({ className }: { className: string }) {
  const t = useT('nav')
  return (
    <span className={className} role="img" aria-label={t('sessionCard.pinnedAria')}>
      <IconPin size={12} />
    </span>
  )
}
