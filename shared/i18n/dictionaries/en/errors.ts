// Error copy for the structured-error channel.
//
// The server keeps sending English prose (logs, CLI, and `message` for any
// caller that only reads text). What localises a console is the structured
// `code`: the client looks it up here and renders the localized title/hint,
// falling back to the server's prose for codes this dictionary does not know
// yet. The English values are byte-identical to `shared/control-errors.ts`, so
// the pre-i18n rendering is unchanged in `en`.

export const en = {
  'control.connectionClosed.title': 'Server connection lost',
  'control.connectionClosed.hint':
    "The server process may have failed to start, crashed, or exited. If it never connected, common causes are expired registry credentials (npm E401), a failed package fetch, or a missing command — the server's start command, run in a terminal, will show the real error.",
  'control.timeout.title': 'Connection timed out',
  'control.timeout.hint':
    'The server did not respond in time — it may be starting slowly or the network path may be down. Try Reconnect, or run the server\'s start command in a terminal to check.',
  'control.spawnFailure.title': 'Failed to launch the server command',
  'control.spawnFailure.hint':
    'The command could not be spawned — check the command name, its arguments, and that the binary exists on PATH.',
} as const

export type ErrorsKey = keyof typeof en
