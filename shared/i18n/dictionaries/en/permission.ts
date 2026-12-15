// The tool-permission dialog (header, intent line, action buttons).
// The intent TEXT itself is model-authored tool input (Bash `description`) —
// `headline.intent` is only the frame around it.

export const en = {
  'header.title': 'Tool permission required',
  'headline.default': 'The assistant wants to use {tool}',
  'headline.intent': 'Allow the assistant to {description}?',

  'mcp.serverLabel': 'MCP server: {name} ({source})',
  'mcp.viaInProcess': 'via {name} (in-process)',
  'mcp.via': 'via {name} ({source})',

  'preview.command': 'Command',
  'preview.file': 'File',
  'preview.path': 'Path',
  'preview.url': 'URL',
  'preview.pattern': 'Pattern',
  'preview.why': 'Why',

  'raw.show': 'Show raw input',
  'raw.hide': 'Hide raw input',

  'suppress.alwaysAllow': "A session-wide allow isn't offered for this request.",

  'escalation.title': 'One-time sandbox escalation',
  'escalation.reason': 'Reason',
  'escalation.note': 'Approving runs this call without the workspace sandbox. It applies only to this call.',

  'allow.once': 'Allow once',
  'allow.session': 'Allow for session',
  'allow.sessionHint': 'Apply the suggested allow rule for the rest of this session',
  'deny.label': 'Deny',
  'deny.hint': "Deny returns a message to the model — it keeps thinking, but won't execute this tool.",
} as const

export type PermissionKey = keyof typeof en
