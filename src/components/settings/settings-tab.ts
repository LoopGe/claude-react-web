// Session-scoped settings leaves. Agent definitions and performance metrics
// are app-wide and live in GlobalSettingsModal.
export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'skills'
  | 'hooks'
  | 'mcp'
  | 'usage'
  | 'tools'
  | 'diagnostics'
