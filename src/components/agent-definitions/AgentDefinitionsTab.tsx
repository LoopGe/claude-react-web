// Global settings "Agents" leaf. YAML presets are app-wide (one catalog
// shared by every session), so the list lives in GlobalSettingsModal, not in
// a session's settings. The hook fetches on mount, so the request fires only
// while this leaf is open.

import { usePresets } from '../../hooks/usePresets'
import { AgentPresetsSection } from './AgentPresetsSection'

export function AgentDefinitionsTab() {
  const presets = usePresets()
  return (
    <AgentPresetsSection
      presets={presets.presets}
      error={presets.error}
      toggle={(n, on) => void presets.toggle(n, on)}
      remove={(n) => void presets.remove(n)}
      refresh={presets.refresh}
      createMinimal={presets.createMinimal}
    />
  )
}
