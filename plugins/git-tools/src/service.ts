// Bundled git-tools tool provider. Runtime is host-provided (`ctx.tools.z`,
// `ctx.tools.defineTool`, `ctx.git`), so this file has no bare package imports
// and can run from dist/plugins without a plugin-local node_modules.

type ToolHandler = (args: any, ctx: any) => unknown | Promise<unknown>

interface ToolDef {
  name: string
  description: string
  input: Record<string, unknown>
  annotations?: Readonly<Record<string, boolean>>
  handler: ToolHandler
}

interface ToolHost {
  tools: {
    z: any
    defineTool: <T extends ToolDef>(def: T) => T
    register(serverId: string, provider: { tools: ToolDef[] }): unknown
  }
}

const READ_ONLY = { readOnlyHint: true } as const
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true }
const MUTATING = { readOnlyHint: false, destructiveHint: false, idempotentHint: true }

function text(value: unknown) {
  const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text: body }] }
}

function ok(message: string, snapshot?: unknown) {
  return text(snapshot ? `${message}\n${JSON.stringify(snapshot, null, 2)}` : message)
}

export async function activate(ctx: ToolHost): Promise<void> {
  const z = ctx.tools.z
  const T = ctx.tools.defineTool
  const paths = z.array(z.string()).min(1).max(1000).describe('repo-relative paths (no "..", no absolute paths)')

  const tools = [
    T({
      name: 'git_status',
      description: 'Show git working-tree status (branch, staged/unstaged/untracked files).',
      input: {},
      annotations: READ_ONLY,
      handler: async (_args, c) => text(await c.git.status()),
    }),
    T({
      name: 'git_diff',
      description: 'Show a unified diff for one repo-relative path.',
      input: {
        path: z.string().describe('repo-relative path'),
        staged: z.boolean().optional().describe('diff the index against HEAD instead of the worktree'),
        full: z.boolean().optional().describe('return the full diff instead of a truncated preview'),
      },
      annotations: READ_ONLY,
      handler: async (a, c) => text(await c.git.diff({ path: a.path, staged: a.staged, full: a.full })),
    }),
    T({
      name: 'git_diff_range',
      description: 'List files changed between two refs.',
      input: {
        from: z.string(),
        to: z.string(),
        mergeBase: z.boolean().optional().describe('compare from the merge base (three-dot)'),
      },
      annotations: READ_ONLY,
      handler: async (a, c) => text(await c.git.diffRange(a)),
    }),
    T({
      name: 'git_log',
      description: 'Show recent commit history (up to 100 commits).',
      input: { limit: z.number().int().min(1).max(100).default(20).optional() },
      annotations: READ_ONLY,
      handler: async (a, c) => text(await c.git.log({ limit: a.limit ?? 20 })),
    }),
    T({
      name: 'git_show_commit',
      description: 'Show one commit: its changed files, or the diff of one file in that commit.',
      input: {
        hash: z.string().describe('7-40 hex commit hash'),
        path: z.string().optional().describe('repo-relative path; omit to list changed files'),
        full: z.boolean().optional(),
      },
      annotations: READ_ONLY,
      handler: async (a, c) =>
        text(a.path
          ? await c.git.commitDiffFile({ hash: a.hash, path: a.path, full: a.full })
          : await c.git.commitFiles({ hash: a.hash })),
    }),
    T({
      name: 'git_branches',
      description: 'List git branches, marking the current one.',
      input: {},
      annotations: READ_ONLY,
      handler: async (_args, c) => text(await c.git.branches()),
    }),
    T({
      name: 'git_stashes',
      description: 'List git stashes (most recent first).',
      input: {},
      annotations: READ_ONLY,
      handler: async (_args, c) => text(await c.git.stashes()),
    }),
    T({
      name: 'git_worktrees',
      description: 'List linked git worktrees.',
      input: {},
      annotations: READ_ONLY,
      handler: async (_args, c) => text(await c.git.worktrees()),
    }),

    T({
      name: 'git_stage',
      description: 'Stage files into the index.',
      input: { paths },
      annotations: MUTATING,
      handler: async (a, c) => ok(`staged ${a.paths.length} file(s)`, (await c.git.stage({ paths: a.paths })).snapshot),
    }),
    T({
      name: 'git_unstage',
      description: 'Unstage files from the index (keep working-tree changes).',
      input: { paths },
      annotations: MUTATING,
      handler: async (a, c) => ok(`unstaged ${a.paths.length} file(s)`, (await c.git.unstage({ paths: a.paths })).snapshot),
    }),
    T({
      name: 'git_discard',
      description: 'Discard working-tree changes for the given files. Tracked files revert to HEAD; untracked files are deleted.',
      input: { paths },
      annotations: DESTRUCTIVE,
      handler: async (a, c) => {
        const status = await c.git.status()
        if (!status.isRepo) return text('not a git repository')
        const untracked = new Set((status.untracked as Array<{ path: string }>).map((f) => f.path))
        const tracked = (a.paths as string[]).filter((p) => !untracked.has(p))
        const removed = (a.paths as string[]).filter((p) => untracked.has(p))
        let snapshot = {}
        if (tracked.length) snapshot = (await c.git.discard({ paths: tracked, confirm: true })).snapshot
        if (removed.length) snapshot = (await c.git.discard({ paths: removed, untracked: true, confirm: true })).snapshot
        return ok(`discarded ${a.paths.length} file(s)`, snapshot)
      },
    }),
    T({
      name: 'git_commit',
      description: 'Commit the staged changes with the given message (non-amend).',
      input: { message: z.string().min(1).max(8192) },
      annotations: MUTATING,
      handler: async (a, c) => ok('committed', (await c.git.commit({ message: a.message })).snapshot),
    }),
    T({
      name: 'git_amend',
      description: 'Amend the previous commit with a new message and the current index. Rewrites history.',
      input: { message: z.string().min(1).max(8192) },
      annotations: DESTRUCTIVE,
      handler: async (a, c) => ok('amended', (await c.git.commit({ message: a.message, amend: true, confirm: true })).snapshot),
    }),
    T({
      name: 'git_abort_merge',
      description: 'Abort an in-progress merge.',
      input: {},
      annotations: DESTRUCTIVE,
      handler: async (_args, c) => ok('merge aborted', (await c.git.abortMerge({ confirm: true })).snapshot),
    }),
    T({
      name: 'git_abort_rebase',
      description: 'Abort an in-progress rebase.',
      input: {},
      annotations: DESTRUCTIVE,
      handler: async (_args, c) => ok('rebase aborted', (await c.git.abortRebase({ confirm: true })).snapshot),
    }),
    T({
      name: 'git_stash_create',
      description: 'Stash uncommitted changes (optionally including untracked files).',
      input: { message: z.string().optional(), includeUntracked: z.boolean().optional() },
      annotations: MUTATING,
      handler: async (a, c) => ok('stashed', (await c.git.stashCreate(a)).snapshot),
    }),
    T({
      name: 'git_stash_pop',
      description: 'Pop a stash back into the working tree (0 = most recent).',
      input: { index: z.number().int().min(0).default(0).optional() },
      annotations: MUTATING,
      handler: async (a, c) => ok('popped', (await c.git.stashPop({ index: a.index ?? 0 })).snapshot),
    }),
    T({
      name: 'git_stash_drop',
      description: 'Drop a stash by index (0 = most recent). Unrecoverable.',
      input: { index: z.number().int().min(0).default(0).optional() },
      annotations: DESTRUCTIVE,
      handler: async (a, c) => ok('dropped', (await c.git.stashDrop({ index: a.index ?? 0, confirm: true })).snapshot),
    }),
    T({
      name: 'git_branch_create',
      description: 'Create a new branch, optionally switching to it. May auto-stash local changes.',
      input: {
        name: z.string(),
        checkout: z.boolean().optional(),
        autoStash: z.boolean().optional(),
      },
      annotations: MUTATING,
      handler: async (a, c) => {
        const r = await c.git.branchCreate(a)
        return ok(`created branch ${a.name}`, { stashed: r.data.stashed, ...r.snapshot })
      },
    }),
    T({
      name: 'git_checkout',
      description: 'Switch to an existing branch. With create:true, create it first.',
      input: {
        branch: z.string(),
        create: z.boolean().optional(),
        autoStash: z.boolean().optional(),
      },
      annotations: MUTATING,
      handler: async (a, c) => {
        const r = a.create
          ? await c.git.branchCreate({ name: a.branch, checkout: true, autoStash: a.autoStash })
          : await c.git.checkoutBranch({ name: a.branch, autoStash: a.autoStash })
        return ok(`checked out ${a.branch}`, { stashed: r.data.stashed, ...r.snapshot })
      },
    }),
    T({
      name: 'git_pull',
      description: 'Pull the current branch from its upstream (fast-forward only).',
      input: {},
      annotations: { readOnlyHint: false, destructiveHint: false },
      handler: async (_args, c) => {
        const r = await c.git.pull()
        return ok(r.data.updated ? 'pulled' : 'already up to date', r.snapshot)
      },
    }),
    T({
      name: 'git_push',
      description: 'Push the current branch to its upstream.',
      input: {},
      annotations: { readOnlyHint: false, destructiveHint: false },
      handler: async (_args, c) => ok('pushed', (await c.git.push()).snapshot),
    }),
    T({
      name: 'git_force_push',
      description: 'Force-push the current branch using --force-with-lease. Rewrites remote history.',
      input: {},
      annotations: DESTRUCTIVE,
      handler: async (_args, c) => ok('force-pushed', (await c.git.push({ force: true, confirm: true })).snapshot),
    }),
    T({
      name: 'git_worktree_create',
      description: 'Create a linked worktree beside the workspace. Paths outside the workspace parent are rejected.',
      input: {
        path: z.string().describe('absolute path inside the session workspace parent'),
        branch: z.string(),
        baseRef: z.string(),
        newBranch: z.boolean(),
      },
      annotations: MUTATING,
      handler: async (a, c) => ok('worktree created', (await c.git.worktreeCreate(a)).snapshot),
    }),
    T({
      name: 'git_worktree_remove',
      description: 'Remove a linked worktree registered in this repo.',
      input: { path: z.string() },
      annotations: DESTRUCTIVE,
      handler: async (a, c) =>
        ok('worktree removed', (await c.git.worktreeRemove({ path: a.path, confirm: true })).snapshot),
    }),
    T({
      name: 'git_worktree_prune',
      description: 'Prune stale worktree registrations whose directories are gone.',
      input: {},
      annotations: DESTRUCTIVE,
      handler: async (_args, c) => ok('worktrees pruned', (await c.git.worktreePrune({ confirm: true })).snapshot),
    }),
  ]

  ctx.tools.register('git-tools', { tools })
}
