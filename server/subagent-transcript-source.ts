import type { SubagentTranscriptSub, SubagentTranscriptHub } from './subagent-transcript-hub.js'

/** Provider-owned standalone subagent transcript stream. The reset/append
 * frame and subscription lifecycle are shared with the existing WS wire. */
export interface SubagentTranscriptSource {
  subscribeSubagentTranscript(sessionId: string, agentId: string): SubagentTranscriptSub
  close?(): void
}

/** Bind the transport's transcript source to the manager's subscribe-time
 *  resolve. Native is the only provider, so the resolved provider's source IS
 *  `source` — there is no per-provider routing table. The resolve keeps the
 *  contract the old router enforced (404 unknown session, 501 provider without
 *  subagent transcripts) and runs per subscribe, so dormant metadata and live
 *  sessions follow the same rules as the REST transcript reads. */
export function createSubagentTranscriptHub(deps: {
  resolve: (sessionId: string) => unknown
  source: SubagentTranscriptSource & { close(): void }
}): SubagentTranscriptHub {
  return {
    subscribeSubagentTranscript(sessionId, agentId) {
      deps.resolve(sessionId)
      return deps.source.subscribeSubagentTranscript(sessionId, agentId)
    },
    close() {
      deps.source.close()
    },
  }
}
