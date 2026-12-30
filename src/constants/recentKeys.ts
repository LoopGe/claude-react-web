// Recent-list keys live in the storage registry; this module keeps the
// established import path for the MRU adapters and reset cleaner.
export {
  RECENT_MODELS_KEY,
  RECENT_MODELS_CAP_KEY,
  RECENT_CWDS_KEY,
  RECENT_CWDS_CAP_KEY,
  NEW_SESSION_AUTO_COMPACT_WINDOW_KEY,
} from '../storage/registry'

export const RECENT_MODELS_CAP_DEFAULT = 10
export const RECENT_CWDS_CAP_DEFAULT = 10
