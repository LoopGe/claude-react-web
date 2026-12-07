// Global settings "Agents" leaf. Agent definitions are app-wide (one store
// shared by every session), so the list lives in GlobalSettingsModal, not in
// a session's settings. The hook fetches on mount, so the request fires only
// while this leaf is open.

import { useAgentDefinitions } from '../../hooks/useAgentDefinitions'
import { AgentDefinitionsSection } from './AgentDefinitionsSection'

export function AgentDefinitionsTab() {
  const agentDefs = useAgentDefinitions()
  return (
    <AgentDefinitionsSection
      agents={agentDefs.agents}
      error={agentDefs.error}
      toggleEnabled={(n, on) => void agentDefs.toggleEnabled(n, on)}
      remove={(n) => void agentDefs.remove(n)}
      refresh={() => void agentDefs.refresh()}
    />
  )
}
