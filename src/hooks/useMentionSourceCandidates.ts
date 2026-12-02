// Candidate list for ONE plugin mention source, keyed by the text the user
// typed after its prefix. Debounced and aborted like the file search: a plugin
// subprocess is on the other end, and every keystroke must not spawn work.

import { useEffect, useState } from 'react'
import { api } from './useApi'

export interface MentionSourceCandidate {
  id: string
  label: string
  description?: string
}

const EMPTY: MentionSourceCandidate[] = []
const DEBOUNCE_MS = 180

export function useMentionSourceCandidates(
  sessionId: string | null,
  sourceId: string | null,
  query: string,
): { items: MentionSourceCandidate[]; loading: boolean } {
  const [items, setItems] = useState<MentionSourceCandidate[]>(EMPTY)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (sessionId === null || sourceId === null) {
      setItems(EMPTY)
      setLoading(false)
      return
    }
    setLoading(true)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      api
        .get<{ items: MentionSourceCandidate[] }>(
          `/sessions/${encodeURIComponent(sessionId)}/mention-sources/` +
            `${encodeURIComponent(sourceId)}?q=${encodeURIComponent(query)}`,
          { signal: controller.signal },
        )
        .then((res) => {
          setItems(Array.isArray(res.items) ? res.items : EMPTY)
          setLoading(false)
        })
        .catch(() => {
          // Abort is not an error; a real failure degrades to "no candidates".
          if (!controller.signal.aborted) {
            setItems(EMPTY)
            setLoading(false)
          }
        })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [sessionId, sourceId, query])

  return { items, loading }
}
