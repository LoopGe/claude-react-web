# @claude-react-web/plugin-client

Typed, **session-scoped** Git client for a Claude React Web App Plugin client
half (manifest v2, `runtime.client`).

It wraps the same canonical HTTP routes the host and the bundled `git-panel`
plugin use:

```text
GET/POST /api/sessions/:id/git/*
```

There is no `cwd` parameter anywhere. Every call is bound to one session and
the host resolves the work tree, so a plugin can never read or write another
repository by accident.

## Usage

```ts
import { createGitClient, watchGitSnapshots } from '@claude-react-web/plugin-client'

export default {
  activate(host) {
    return host.registerPanel('git', (container, ctx) => {
      const git = createGitClient({ sessionId: ctx.sessionId })

      const stop = watchGitSnapshots(ctx.services, (frame) => {
        // apply frame.status / frame.branches / frame.stashes without a refetch
      })

      void git.status().then((status) => {
        if (status.isRepo) container.textContent = status.branch ?? 'detached'
      })

      return () => stop()
    })
  },
}
```

Bundle it with the rest of the plugin (esbuild/rollup). The package is ESM,
has no runtime dependencies, and never bundles React.

## API

| Group    | Methods                                                                                                                                                              |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reads    | `status`, `snapshot`, `diff`, `stagedDiff`, `diffRange`, `diffRangeFile`, `log`, `commitFiles`, `commitDiffFile`, `branches`, `branchExists`, `stashes`, `worktrees` |
| Writes   | `stage`, `unstage`, `discard`, `commit`, `abortMerge`, `abortRebase`                                                                                                 |
| Stash    | `stashCreate`, `stashPop`, `stashDrop`                                                                                                                               |
| Branch   | `branchCreate`, `checkout`, `commitMessage`                                                                                                                          |
| Remote   | `pull`, `push`                                                                                                                                                       |
| Worktree | `worktreeCreate`, `worktreeRemove`, `worktreePrune`                                                                                                                  |

Types (`GitStatus`, `GitDiff`, `GitCommit`, `GitSnapshotFrame`, …) are exported
so a panel does not have to redeclare the wire shape. List reads return plain
values (`GitCommit[]`, `GitBranch[]`, `boolean`); the client unwraps the
`{ commits }` / `{ branches }` / `{ exists }` envelopes the HTTP routes use.

## Errors

A non-2xx response throws `GitClientError`:

```ts
try {
  await git.discard({ paths: ['a.ts'] })
} catch (error) {
  if (error instanceof GitClientError) {
    // error.status, error.code, error.operation, error.body
  }
}
```

Both the legacy `{ error: string }` body and the structured
`{ error: { code, message, operation } }` body are understood.

## Pushed snapshots

`watchGitSnapshots(services, listener)` binds the host-provided
`services.watchGitSnapshot` bridge (a WebSocket push, not SSE) and returns an
unsubscribe function. When the host exposes no live channel — an older host or
a test harness — it returns a no-op unsubscribe so the panel can keep a poll
fallback.

`createGitClient` accepts `baseUrl` (default: same origin), an injectable
`fetch`, and extra `headers` for a non-browser shell that carries an auth
token.

## Authoring guide

See [`docs/plugin-api`](../../docs/plugin-api) for the manifest, tool-provider,
client-UI, and testing contracts.
