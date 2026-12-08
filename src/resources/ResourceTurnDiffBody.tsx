// Body for a `turn-diff` resource: one turn's change review, opened from the
// transcript's changed-files card. The address identifies the turn (the result
// frame that closed it); the file to select first rides navigation params so
// clicking another row of the same turn re-focuses this tab and selects there.

import { Suspense, lazy } from 'react'
import { parseTurnDiffResource } from '../../shared/resource-address'
import type { ResourceParams } from './tab-store'
import { useT } from '../i18n/useT'

// Keep the review panel out of the startup bundle — same reason Chat loaded
// it lazily when it was an overlay.
const TurnChangesPanel = lazy(() =>
  import('../components/TurnChangesPanel').then((m) => ({ default: m.TurnChangesPanel })),
)

function initialIndex(params: ResourceParams | undefined): number {
  const raw = params?.index
  const index = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : 0
  return Number.isInteger(index) && index >= 0 ? index : 0
}

export function ResourceTurnDiffBody({
  address,
  params,
  revision,
}: {
  address: string
  params?: ResourceParams
  revision: number
}) {
  const tRuntime = useT('runtime')
  const resource = parseTurnDiffResource(address)
  if (!resource) {
    return <div className="hint">{tRuntime('resource.invalidTurnReview')}</div>
  }
  return (
    <div className="resource-turn-diff">
      {/* Re-keyed on navigation: reopening the tab for another row of the same
          turn must move the selection, not keep the previous one. */}
      <Suspense fallback={null}>
        <TurnChangesPanel
          key={`${address}:${revision}`}
          sessionId={resource.sessionId}
          resultUuid={resource.resultUuid}
          initialIndex={initialIndex(params)}
        />
      </Suspense>
    </div>
  )
}