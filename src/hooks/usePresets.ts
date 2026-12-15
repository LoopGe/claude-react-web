// The YAML preset catalog for the settings "Agents" tab.
//
// The list, create and delete calls all go through /api/presets; the host
// publishes `settings-changed('agents')` after every write, so open displays
// (this tab, the new-session picker) refetch on their own.

import { useCallback, useEffect, useState } from 'react'
import type { PresetSummary } from '../../shared/agent-preset'
import { formatError } from '../utils/format-error'
import { subscribeSettingsChanged } from '../utils/settings-sync'
import { api } from './useApi'

export interface CreateMinimalPresetInput {
  name: string
  description: string
  /** Leave blank/undefined to let the server derive one from name+description. */
  prompt?: string
}

export interface UsePresetsResult {
  presets: PresetSummary[]
  error: string | null
  refresh: () => Promise<void>
  remove: (name: string) => Promise<void>
  createMinimal: (input: CreateMinimalPresetInput) => Promise<PresetSummary>
  createFromYaml: (yaml: string) => Promise<PresetSummary>
}

export function usePresets(): UsePresetsResult {
  const [presets, setPresets] = useState<PresetSummary[]>([])
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const r = await api.get<{ presets: PresetSummary[] }>('/presets')
      setPresets(r.presets ?? [])
      setError(null)
    } catch (e) {
      setError(formatError(e))
    }
  }, [])

  useEffect(() => {
    // setPresets happens after `await` (async fetch), never synchronously —
    // same fetch-on-mount pattern as useAgentDefinitions.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh()
  }, [refresh])

  useEffect(
    () => subscribeSettingsChanged('agents', () => { void refresh() }),
    [refresh],
  )

  const remove = useCallback(
    async (name: string) => {
      await api.delete(`/presets/${encodeURIComponent(name)}`)
      await refresh()
    },
    [refresh],
  )

  const createMinimal = useCallback(
    async (input: CreateMinimalPresetInput) => {
      const r = await api.post<{ preset: PresetSummary }>('/presets', {
        name: input.name,
        description: input.description,
        prompt: input.prompt,
      })
      await refresh()
      return r.preset
    },
    [refresh],
  )

  const createFromYaml = useCallback(
    async (yaml: string) => {
      const r = await api.post<{ preset: PresetSummary }>('/presets', { yaml })
      await refresh()
      return r.preset
    },
    [refresh],
  )

  return { presets, error, refresh, remove, createMinimal, createFromYaml }
}