// server/providers/native/tools/concurrency.test.ts
//
// Pins the declared scheduling set for the tool batch scheduler: which tools
// may overlap with siblings in one assistant message, and which must stay
// exclusive (barriers). The full parallel set is read-only first-party tools +
// Agent + Monitor; Agent/Monitor/Skill pin their own declaration in
// subagent.test.ts / monitor.test.ts / skill.test.ts.
import { describe, expect, it } from 'vitest'
import type { ToolDef } from './types.js'
import { executionModeOf } from '../tool-batch.js'
import { NativeReadState } from '../read-state.js'
import { NativeTaskStore } from '../task-store.js'
import { NativeTaskManager } from '../task-manager.js'
import { attachStructuredRuntime } from '../structured.js'
import { mcpToolDefs } from '../mcp/tools.js'
import type { NativeMcpConnections, NativeMcpToolInfo } from '../mcp/connections.js'
import { createReadTool } from './read.js'
import { grepTool } from './grep.js'
import { globTool } from './glob.js'
import { lsTool } from './ls.js'
import { presentTool } from './present.js'
import { createWebSearchTool } from './web-search.js'
import { createWebFetchTool, type WebFetchDeps } from './web-fetch.js'
import { createAttachmentReadTool, type AttachmentReadDeps } from './attachment-read.js'
import { createTaskListTool } from './task-list.js'
import { createTaskGetTool } from './task-get.js'
import { createTaskOutputTool } from './task-output.js'
import { createTaskCreateTool } from './task-create.js'
import { createTaskUpdateTool } from './task-update.js'
import { createTaskStopTool } from './task-stop.js'
import {
  createListMcpResourcesTool,
  createReadMcpResourceTool,
  createRefreshMcpToolsTool,
  type McpResourceToolDeps,
} from './mcp-resources.js'
import { createTeamTools, TEAM_TOOL_NAMES } from './team.js'
import type { TeamToolPort } from '../../team-port.js'
import { createEnterWorktreeTool, createExitWorktreeTool, type WorktreeToolDeps } from './worktree.js'
import { createSubmitPlanTool } from './planning.js'
import { bashTool } from './bash.js'
import { powershellTool } from './powershell.js'
import { writeTool } from './write.js'
import { createEditTool } from './edit.js'
import { notebookEditTool } from './notebook-edit.js'
import { askUserQuestionTool } from './ask-user-question.js'

const mcpDeps: McpResourceToolDeps = {
  serverNames: () => [],
  capabilities: () => undefined,
  listResources: async () => [],
  readResource: async () => ({}),
  refreshTools: async () => [],
  onToolsRefreshed: () => {},
}

// Metadata-only construction: these factories touch their deps only inside
// `run`, so empty stubs are enough to read the scheduling declaration.
const teamTools = createTeamTools({} as TeamToolPort, 'lead-1')
const TEAM_READ_TOOLS = new Set([
  'team_list_agents',
  'team_task_list',
  'team_task_get',
  'team_worktree_status',
  'team_wait',
])

type Classified = Pick<ToolDef<any>, 'isConcurrencySafe'>
const mode = (tool: Classified): string => executionModeOf(tool, {})

function mcpServerTools(): ToolDef[] {
  const info: NativeMcpToolInfo = {
    server: 'a',
    name: 'read',
    fqn: 'mcp__a__read',
    rawName: 'read',
    description: 'Server-declared read-only tool.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  }
  const conns = {
    tools: () => [info],
    call: async () => ({ content: [], text: '' }),
  } as unknown as NativeMcpConnections
  return mcpToolDefs(conns)
}

function parallelTools(): Array<[string, Classified]> {
  const store = new NativeTaskStore()
  const tasks = new NativeTaskManager(() => {})
  return [
    ['Read', createReadTool(new NativeReadState())],
    ['Grep', grepTool],
    ['Glob', globTool],
    ['LS', lsTool],
    ['AttachmentRead', createAttachmentReadTool({} as AttachmentReadDeps)],
    ['WebFetch', createWebFetchTool({} as WebFetchDeps)],
    ['WebSearch', createWebSearchTool()],
    ['Present', presentTool],
    ['TaskList', createTaskListTool(store)],
    ['TaskGet', createTaskGetTool(store)],
    ['TaskOutput', createTaskOutputTool(tasks)],
    ['ListMcpResources', createListMcpResourcesTool(mcpDeps)],
    ['ReadMcpResource', createReadMcpResourceTool(mcpDeps)],
  ]
}

function exclusiveTools(): Array<[string, Classified]> {
  const store = new NativeTaskStore()
  const tasks = new NativeTaskManager(() => {})
  const worktreeDeps = {} as WorktreeToolDeps
  const teamMutators: Array<[string, Classified]> = teamTools
    .filter((tool) => !TEAM_READ_TOOLS.has(tool.name))
    .map((tool) => [tool.name, tool])
  return [
    ['Bash', bashTool],
    ['PowerShell', powershellTool],
    ['Write', writeTool],
    ['Edit', createEditTool(new NativeReadState())],
    ['NotebookEdit', notebookEditTool],
    ['AskUserQuestion', askUserQuestionTool],
    ['TaskCreate', createTaskCreateTool(store)],
    ['TaskUpdate', createTaskUpdateTool(store)],
    ['TaskStop', createTaskStopTool(tasks)],
    ['RefreshMcpTools', createRefreshMcpToolsTool(mcpDeps)],
    ['EnterWorktree', createEnterWorktreeTool(worktreeDeps)],
    ['ExitWorktree', createExitWorktreeTool(worktreeDeps)],
    ['SubmitPlan', createSubmitPlanTool()],
    ['StructuredOutput', attachStructuredRuntime({ type: 'object', properties: {} }).tool],
    ['mcp__a__read', mcpServerTools()[0]!],
    ...teamMutators,
  ]
}

describe('tool concurrency declarations', () => {
  it.each(parallelTools().map(([name, tool]) => [name, mode(tool)] as const))(
    '%s is concurrency-safe',
    (_name, resolved) => {
      expect(resolved).toBe('parallel')
    },
  )

  it.each(exclusiveTools().map(([name, tool]) => [name, mode(tool)] as const))(
    '%s stays exclusive (barrier)',
    (_name, resolved) => {
      expect(resolved).toBe('exclusive')
    },
  )

  it('marks exactly the five read-only team tools parallel and covers every team tool', () => {
    expect(teamTools.map((tool) => tool.name).sort()).toEqual([...TEAM_TOOL_NAMES].sort())
    expect(teamTools.filter((tool) => mode(tool) === 'parallel').map((tool) => tool.name).sort())
      .toEqual([...TEAM_READ_TOOLS].sort())
  })

  it('keeps RefreshMcpTools exclusive even though it is read-only evidence', () => {
    const refresh = createRefreshMcpToolsTool(mcpDeps)
    expect(refresh.readOnlyHint).toBe(true)
    expect(mode(refresh)).toBe('exclusive')
  })

  it('keeps a server-declared readOnlyHint MCP tool exclusive', () => {
    const tool = mcpServerTools()[0]!
    expect(tool.readOnlyHint).toBe(true)
    expect(mode(tool)).toBe('exclusive')
  })
})
