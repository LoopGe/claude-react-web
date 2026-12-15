// Static metadata for the native provider's built-in tools, used by the
// preset editor's visual tool picker so users can choose tools by name and
// description instead of typing them from memory. The names mirror
// `NativeSession.buildFullTools()` and the provider's session tool list; a
// preset's `tools` allowlist matches these model-facing names (in-process MCP
// tool servers add `mcp__{server}__{tool}` names separately).

export interface NativeToolOption {
  name: string
  description: string
}

export const NATIVE_TOOL_OPTIONS: readonly NativeToolOption[] = [
  { name: 'Read', description: 'Read text, image, and PDF files.' },
  { name: 'Write', description: 'Create or overwrite a file.' },
  { name: 'Edit', description: 'Replace text in an existing file.' },
  { name: 'NotebookEdit', description: 'Edit a Jupyter notebook cell.' },
  { name: 'Grep', description: 'Search file contents with a regex.' },
  { name: 'Glob', description: 'Find files by path pattern.' },
  { name: 'LS', description: 'List a directory.' },
  { name: 'Bash', description: 'Run a shell command.' },
  { name: 'WebFetch', description: 'Fetch a URL and read its content.' },
  { name: 'WebSearch', description: 'Search the web.' },
  { name: 'Skill', description: 'Load a skill’s instructions.' },
  { name: 'Agent', description: 'Delegate a subtask to a subagent.' },
  { name: 'Task', description: 'Delegate a subtask to a subagent (Task alias).' },
  { name: 'TaskCreate', description: 'Create a task.' },
  { name: 'TaskUpdate', description: 'Update a task.' },
  { name: 'TaskGet', description: 'Read a task.' },
  { name: 'TaskList', description: 'List tasks.' },
  { name: 'TaskOutput', description: 'Read a background task’s output.' },
  { name: 'TaskStop', description: 'Stop a background task.' },
  { name: 'Monitor', description: 'Watch a task or stream for changes.' },
  { name: 'ListMcpResources', description: 'List resources exposed by MCP servers.' },
  { name: 'ReadMcpResource', description: 'Read an MCP resource.' },
  { name: 'RefreshMcpTools', description: 'Refresh MCP tool discovery.' },
  { name: 'Present', description: 'Present files as deliverables.' },
  { name: 'SubmitPlan', description: 'Submit a plan for review.' },
  { name: 'AskUserQuestion', description: 'Ask the user a question.' },
  { name: 'AttachmentRead', description: 'Read an uploaded attachment (image or PDF).' },
  { name: 'EnterWorktree', description: 'Create or enter an isolated git worktree.' },
  { name: 'ExitWorktree', description: 'Leave the current worktree.' },
]