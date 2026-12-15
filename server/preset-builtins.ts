// Built-in agent presets, written as YAML so they travel the same
// parse → resolve → compile path as user files. They are read-only: preset
// writes reject a built-in source, so these strings are never rewritten.

/** `read-only` carries no `permissionMode`: it inherits the session/subagent
 *  parent mode, and its tool list is already limited to read tools. (`plan`
 *  is not a permission mode any more; `isSdkAgentPermissionMode` rejects it.) */
export const BUILTIN_PRESETS: readonly string[] = [
  `version: 1
name: read-only
enabled: true
description: Explore and review without modifying files
prompt: |
  You are a read-only assistant. Use Read, Grep and Glob to investigate the
  codebase, then report what you found. Never modify files.
tools:
  - Read
  - Grep
  - Glob
composition: {}
`,
]