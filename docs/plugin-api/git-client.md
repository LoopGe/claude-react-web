# Session-scoped Git client

`@claude-react-web/plugin-client` is the client-side SDK for a plugin panel
that needs Git. It wraps the canonical session routes:

```text
GET/POST /api/sessions/:id/git/*
```

Those are the same routes the host's built-in Git page uses, so a plugin and
the host share validation, permissions, confirmation policy, and the per-repo
write queue.

## Create

```ts
import { createGitClient } from '@claude-react-web/plugin-client'

const git = createGitClient({
  sessionId: ctx.sessionId,
  // baseUrl: 'https://host',   // default: same origin
  // fetch: customFetch,        // injectable for tests
  // headers: { 'x-token': t }, // non-browser shells only
})
```

There is **no `cwd` parameter**. A client is bound to one session for its
lifetime; the host resolves the work tree, including a linked worktree the
agent entered. Calls never touch an arbitrary path outside that session.

## Methods

| Group    | Method                                                 | Route                   |
| -------- | ------------------------------------------------------ | ----------------------- |
| Read     | `status()`                                             | `GET /status`           |
| Read     | `snapshot()`                                           | `GET /snapshot`         |
| Read     | `diff({ path, staged?, full? })`                       | `GET /diff`             |
| Read     | `stagedDiff()`                                         | `GET /staged-diff`      |
| Read     | `diffRange({ from, to, mergeBase? })`                  | `GET /diff-range`       |
| Read     | `diffRangeFile({ from, to, path, mergeBase?, full? })` | `GET /diff-range-file`  |
| Read     | `log({ limit? })`                                      | `GET /log`              |
| Read     | `commitFiles({ hash })`                                | `GET /commit`           |
| Read     | `commitDiffFile({ hash, path, full? })`                | `GET /commit-file`      |
| Read     | `branches()`                                           | `GET /branches`         |
| Read     | `branchExists({ name })`                               | `GET /branch-exists`    |
| Read     | `stashes()`                                            | `GET /stashes`          |
| Read     | `worktrees()`                                          | `GET /worktrees`        |
| Write    | `stage({ paths })`                                     | `POST /stage`           |
| Write    | `unstage({ paths })`                                   | `POST /unstage`         |
| Write    | `discard({ paths, untracked?, confirm? })`             | `POST /discard`         |
| Write    | `commit({ message, amend?, confirm? })`                | `POST /commit`          |
| Write    | `abortMerge({ confirm? })`                             | `POST /abort-merge`     |
| Write    | `abortRebase({ confirm? })`                            | `POST /abort-rebase`    |
| Stash    | `stashCreate({ message?, includeUntracked? })`         | `POST /stash`           |
| Stash    | `stashPop({ index })`                                  | `POST /stash-pop`       |
| Stash    | `stashDrop({ index, confirm? })`                       | `POST /stash-drop`      |
| Branch   | `branchCreate({ name, checkout?, autoStash? })`        | `POST /branch`          |
| Branch   | `checkout({ branch, autoStash? })`                     | `POST /checkout`        |
| Branch   | `commitMessage()`                                      | `POST /commit-message`  |
| Remote   | `pull()`                                               | `POST /pull`            |
| Remote   | `push({ force?, confirm? })`                           | `POST /push`            |
| Worktree | `worktreeCreate({ path, branch, baseRef, newBranch })` | `POST /worktree`        |
| Worktree | `worktreeRemove({ path, confirm? })`                   | `POST /worktree-remove` |
| Worktree | `worktreePrune({ confirm? })`                          | `POST /worktree-prune`  |

Destructive operations require `confirm: true` when the host's operation
metadata says so. Omitting it returns a `409` whose error body names the
operation.

List reads return the plain value the SDK promises server-side — `log()`,
`branches()`, `stashes()`, `worktrees()` return arrays and `branchExists()`
returns a boolean — even though the HTTP routes wrap those in `{ commits }` /
`{ branches }` / `{ stashes }` / `{ worktrees }` / `{ exists }`. The client
unwraps them so a panel never has to remember which route uses an envelope.

## Errors

A non-2xx response throws `GitClientError`:

```ts
import { GitClientError } from '@claude-react-web/plugin-client'

try {
  await git.discard({ paths: ['a.ts'], confirm: true })
} catch (error) {
  if (error instanceof GitClientError) {
    error.status // HTTP status
    error.code // e.g. 'confirm-required' when structured
    error.operation // e.g. 'discard'
    error.body // the parsed JSON body
    error.message // human-readable detail
  }
}
```

The client understands both the legacy `{ error: "..." }` body and the newer
`{ error: { code, message, operation } }` body.

## Pushed snapshots

Write operations broadcast a `git-snapshot` frame; the host exposes it through
the panel's services rather than an SSE endpoint:

```ts
import { watchGitSnapshots } from '@claude-react-web/plugin-client'

const stop = watchGitSnapshots(ctx.services, (frame) => {
  // frame.kind === 'git-snapshot'
  // frame.sessionId, frame.cwd, frame.repoRoot
  // frame.status, frame.branches, frame.stashes
})
```

The bridge is already session-scoped. `watchGitSnapshots` returns a no-op
unsubscribe when the host has no live channel, so a plugin can keep a poll
fallback. `isGitSnapshotFrame(value)` is exported for code that receives an
untyped frame.

## Types

`GitStatus`, `GitStatusResponse`, `GitDiff`, `GitCommit`, `GitBranch`,
`GitStashEntry`, `GitLinkedWorktree`, `GitSnapshot`, `GitSnapshotFrame`, and
the request/response shapes are all exported. They mirror the host's public
wire types; a plugin does not need to redeclare them.
