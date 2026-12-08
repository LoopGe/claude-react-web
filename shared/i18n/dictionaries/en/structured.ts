// App-level one-shot structured-output dialog (prompt + JSON-schema run).
// Session-agnostic, so it does not belong to chat or any session surface.

export const en = {
  'dialog.title': 'Structured output',
  'prompt.label': 'Prompt',
  'prompt.placeholder': 'e.g. List all API endpoints in this repository…',
  'schema.label': 'JSON-schema',
  'schema.mustBeObject': 'schema must be a JSON object',
  'advanced.show': 'Show advanced options',
  'advanced.hide': 'Hide advanced options',
  'field.model': 'Model',
  'field.cwd': 'CWD',
  'field.maxTurns': 'Max turns',
  'field.defaultPlaceholder': '(default)',
  'field.unsetPlaceholder': '(unset)',
  'mode.label': 'Permission mode',
  'mode.default': 'Default (read: auto-allow, risky: denied)',
  'mode.acceptEdits': 'Accept edits',
  'mode.dontAsk': 'Don’t ask (deny unless pre-approved)',
  'mode.auto': 'Auto (model classifier)',
  'mode.bypass': 'Bypass permissions (dangerous)',
  'result.label': 'Result',
  'result.copied': 'Copied',
  'result.noOutput': '(no output)',
  'result.turns': 'turns: {count}',
  'result.cost': 'cost: ${cost}',
  'run.running': 'Running…',
  'run.run': 'Run',
  'error.retries': 'The agent could not produce output matching the JSON-schema (retry limit reached).',
  'error.maxTurns': 'The run exceeded the turn limit.',
  'error.execution': 'The run failed during execution.',
} as const

export type StructuredKey = keyof typeof en