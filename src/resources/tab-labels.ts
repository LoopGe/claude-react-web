import { resourcePathSegments, resourceTitle } from '../../shared/resource-address'
import type { ResourceTab } from './tab-store'

/** Chip labels for a tab strip. Duplicate basenames would produce
 *  indistinguishable chips; those widen to the shortest path suffix no other
 *  tab shares, so every chip is unique. Shared by the resource modal and the
 *  side-panel dock. */
export function resourceTabLabels(tabs: readonly ResourceTab[]): string[] {
  const labels = tabs.map((tab) => resourceTitle(tab.address))
  const segments = tabs.map((tab) => resourcePathSegments(tab.address))
  return labels.map((label, index) => {
    if (labels.filter((other) => other === label).length === 1) return label
    const own = segments[index]
    for (let k = 2; k <= own.length; k++) {
      const candidate = own.slice(-k).join('/')
      const shared = segments.some(
        (other, otherIndex) => otherIndex !== index && other.slice(-k).join('/') === candidate,
      )
      if (!shared) return candidate
    }
    return own.join('/') || label
  })
}
