// Chat surface copy that is not part of the transcript itself. The empty state
// is the whole namespace for now; transcript rows land here in P3.

export const en = {
  'empty.title': 'Start a conversation',
  'empty.hint': 'Type a message below, or paste an image to begin',
  'env.builtIn': 'Built-in',
  'env.plugins': 'Plugins',
  'env.enable': 'Enable',
  'env.disable': 'Disable',
  'env.reconnect': 'Reconnect',
} as const

export type ChatKey = keyof typeof en
