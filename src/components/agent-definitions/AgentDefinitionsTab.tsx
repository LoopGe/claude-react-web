// Global settings "Agents" leaf. YAML presets are app-wide (one catalog
// shared by every session), so the list lives in GlobalSettingsModal, not in
// a session's settings. The hook fetches on mount, so the request fires only
// while this leaf is open.

import { usePresets } from '../../hooks/usePresets'
import { AgentPresetsSection } from './AgentPresetsSection'

export function AgentDefinitionsTab({
  onSubviewChange,
  cwd,
}: {
  /** True while the create/edit sub-view replaces the catalog list, so the
   *  host can hide its config footer (the sub-view owns its own Save). */
  onSubviewChange?: (open: boolean) => void
  /** Project cwd for the editor's skill catalog. */
  cwd?: string
} = {}) {
  const presets = usePresets()
  return (
    <AgentPresetsSection
      presets={presets.presets}
      error={presets.error}
      remove={(n) => void presets.remove(n)}
      refresh={presets.refresh}
      createMinimal={presets.createMinimal}
      createFromYaml={presets.createFromYaml}
      onSubviewChange={onSubviewChange}
      cwd={cwd}
    />
  )
}
