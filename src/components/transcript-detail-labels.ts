import type { SettingsKey } from '../../shared/i18n/dictionaries/en/settings'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'

/** Detail mode → settings-namespace label key. Shared by the global settings
 *  modal and the per-session panel so a new mode lands in one map. */
export const TRANSCRIPT_DETAIL_LABEL_KEYS: Record<TranscriptDetailMode, SettingsKey> = {
  compact: 'transcriptDetail.compact',
  standard: 'transcriptDetail.standard',
  detailed: 'transcriptDetail.detailed',
  classic: 'transcriptDetail.classic',
  verbose: 'transcriptDetail.verbose',
}