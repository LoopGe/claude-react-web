// Background-task panel, its output/result panes and the task resource body.
//
// `panel.*` is the overlay chrome, `row.*` one task row, `output.*` the byte
// lane, `result.*` the paged terminal result and `resource.*` the task tab.

export const en = {
  'panel.aria': 'Tasks',
  'panel.title': 'Tasks',
  'panel.running': '{count} running',
  'panel.idle': 'idle',
  'panel.ambientHint':
    'Housekeeping tasks the CLI runs itself — listed here, excluded from activity counts',
  'panel.ambient': '+{count} ambient',
  'panel.empty': 'No tasks yet. Background commands and subagents the model launches appear here.',
  'panel.finished': 'Finished',
  'panel.stopFailed': 'Stop task: {message}',

  'row.background': 'background',
  'row.ambient': 'ambient',
  'row.workerRestarted': 'worker restarted',
  'row.openPreviewHint': 'Open preview: {label}',
  'row.openPreviewAria': 'Open task preview',
  'row.transcriptHint': 'View on-disk transcript: {label}',
  'row.transcriptAria': 'View subagent transcript',
  'row.showOutput': 'Show output',
  'row.hideOutput': 'Hide output',
  'row.watchOutput': 'Watch output',
  'row.stopHint': 'Stop {label}',

  'output.exit': 'exit {code}',
  'output.streamingAria': 'Streaming',
  'output.live': 'live',
  'output.loadEarlier': 'Load earlier',
  'output.waiting': 'Waiting for output…',
  'output.none': 'No output was captured.',
  'output.headDropped': 'The head of this view was dropped to keep it bounded.',
  'output.pruned': 'Earlier output was dropped to keep the run bounded.',
  'output.capReached': 'Older output not loaded — the pane keeps 1 MiB.',
  'output.unavailableDormant':
    'The session is asleep — live output is unavailable, and no saved output or result was found.',
  'output.unavailableRestarted':
    'Live output is unavailable — this run ended in an earlier server process, and no saved output or result was found.',
  'output.unavailableUnsupported': 'Live output is not supported for this task.',
  'output.spoolFallback': 'Live output is unavailable; showing the saved run output.',
  'output.resultFallback': 'Live output is unavailable; showing the task result (may be truncated).',

  'result.loading': 'Loading result…',
  'result.previous': 'Previous',
  'result.next': 'Next',
  'result.characters': '{start}–{end} / {total} characters',

  'resource.invalidAddress': 'Nothing can open this address.',
  'resource.notFound': 'Task not found — finished tasks are capped at 50 and may have been evicted.',
  'resource.loading': 'Loading task…',
  'resource.kindFallback': 'task',
  'resource.openAgent': 'Open agent',
  'resource.lastTool': 'Last tool: {name}',
  'resource.reason': 'Reason: {reason}',
  'resource.noOutput': 'No output recorded yet.',
} as const

export type TasksKey = keyof typeof en