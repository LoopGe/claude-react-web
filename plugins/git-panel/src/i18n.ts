// English fallback + host-injected translation for the Git client panel.
// No shared/ import: the plugin must build and run independently.

const EN: Record<string, string> = {
  'action.close': 'Close',
  'action.delete': 'Delete',
  'action.remove': 'Remove',
  'action.refresh': 'Refresh',
  'action.refreshing': 'Refreshing…',
  'action.tryAgain': 'Try again',
  'action.open': 'Open',
  'action.stage': 'Stage',
  'action.unstage': 'Unstage',
  'action.stageAll': 'Stage all',
  'action.unstageAll': 'Unstage all',
  'action.discard': 'Discard',
  'action.discardAll': 'Discard all',
  'action.pull': 'Pull',
  'action.push': 'Push',
  'action.forcePush': 'Force push',
  'action.checkout': 'Checkout',
  'action.newBranch': 'New branch',
  'action.showDiff': 'Show diff',

  'status.tracking': 'tracking',
  'status.noUpstream': 'no upstream',
  'status.detached': 'detached',
  'status.unknown': 'unknown',
  'status.aheadBehind': '{ahead} ahead · {behind} behind',
  'status.pullFastForward': 'Pull (fast-forward only)',
  'status.pullAria': 'Pull from remote',
  'status.pushRemote': 'Push to remote',
  'status.insertions.one': '{count} insertion',
  'status.insertions.other': '{count} insertions',
  'status.deletions.one': '{count} deletion',
  'status.deletions.other': '{count} deletions',
  'status.changeSummary': '{insertions} , {deletions} across all changes',
  'status.inProgress': '{state} in progress',
  'status.gitError': 'git error',
  'status.notRepo': 'not a repo',

  'empty.notRepo': 'Not a git repository.',
  'empty.noUnstaged': 'No unstaged changes',
  'empty.noStaged': 'No staged changes',
  'empty.noUntracked': 'No untracked files',
  'empty.noMatches': 'No matching files',
  'empty.noMatchesPeriod': 'No matching files.',
  'empty.noStashesPeriod': 'No stashes.',
  'empty.nothingStaged': 'Nothing staged.',
  'empty.nothingHere': 'Nothing here.',
  'empty.notRepoSession': 'This session working directory is not a Git repository.',
  'empty.clean': 'Working tree clean.',
  'empty.noBranches': 'No local branches',
  'empty.noStashes': 'No stashes',
  'empty.noCommits': 'No commits yet',
  'empty.loadingStatus': 'Loading git status…',
  'empty.loadingCommits': 'Loading commits…',
  'empty.loadingFiles': 'Loading files…',

  'filter.aria': 'Filter files',
  'filter.placeholder': 'Filter files…',
  'filter.clear': 'Clear filter',

  'section.changes': 'Changes',
  'section.staged': 'Staged',
  'section.untracked': 'Untracked',
  'section.recentCommits': 'Recent commits',
  'section.branches': 'Branches',
  'section.stashes': 'Stashes',
  'section.commit': 'Commit',
  'section.remote': 'Remote',
  'section.worktrees': 'Worktrees',

  'confirm.deleteUntracked.title': 'Delete untracked file?',
  'confirm.deleteUntracked.remove': 'Permanently remove',
  'confirm.fromDisk': 'from disk.',
  'confirm.untrackedWarning':
    'This file is not tracked by git — there is no way to recover it.',
  'confirm.revert': 'Revert',
  'confirm.toCommitted': 'to its committed state. This cannot be undone.',
  'confirm.deleteFile': 'Delete file',
  'confirm.discard': 'Discard',
  'confirm.discardChanges.title': 'Discard changes?',
  'confirm.discardAll.title': 'Discard all changes?',
  'confirm.discardAll.revertPrefix': 'This will revert',
  'confirm.discardAll.fileSuffix.one': 'file',
  'confirm.discardAll.fileSuffix.other': 'files',
  'confirm.discardAll.revertSuffix': 'to their last committed state.',
  'confirm.cannotUndo': 'This cannot be undone.',
  'confirm.abortMerge.title': 'Abort merge?',
  'confirm.abortMerge.message':
    'Discards in-progress merge state. Local changes that were not yet committed will be lost.',
  'confirm.abortMerge.label': 'Abort merge',
  'confirm.abortRebase.title': 'Abort rebase?',
  'confirm.abortRebase.message':
    'Returns the branch to its pre-rebase state. Any conflict resolutions made so far will be discarded.',
  'confirm.abortRebase.label': 'Abort rebase',
  'confirm.amend.title': 'Amend last commit?',
  'confirm.amend.messagePrefix':
    'Replaces the previous commit with the staged changes (if any) and',
  'confirm.amend.newMessage': 'the new message.',
  'confirm.amend.existingMessage': 'keeps its existing message.',
  'confirm.amend.warning':
    "Don't amend a commit that has already been pushed to a shared branch.",
  'confirm.amend.label': 'Amend',
  'confirm.checkout.title': 'Uncommitted changes block this checkout',
  'confirm.checkout.messagePrefix':
    'Switching to',
  'confirm.checkout.messageSuffix':
    'would overwrite uncommitted changes in your working tree.',
  'confirm.checkout.autoStashPrefix': 'Auto-stash and switch? Your changes will be saved as',
  'confirm.checkout.autoStashLabel': 'Auto-stash & switch',
  'confirm.createBranch.title': 'Uncommitted changes block branch creation',
  'confirm.createBranch.messagePrefix': 'Creating and switching to',
  'confirm.createBranch.messageSuffix': 'would overwrite uncommitted changes.',
  'confirm.createBranch.autoStashPrefix': 'Auto-stash and create? Your changes will be saved as',
  'confirm.createBranch.autoStashLabel': 'Auto-stash & create',
  'confirm.discardAllPlugin':
    'Discard all changes in {count} file(s)? This cannot be undone.',
  'confirm.discardPath': 'Discard changes in {path}? This cannot be undone.',
  'confirm.deleteUntrackedPath': 'Delete untracked file {path}?',
  'confirm.deleteUntrackedPathRecover':
    'Delete untracked file {path}? It cannot be recovered.',
  'confirm.dropStashPlugin': 'Drop {ref}? This deletes the stash entry.',
  'confirm.abortState': 'Abort {state}?',
  'confirm.forcePush': 'Force push? This can overwrite remote history.',
  'confirm.pruneWorktrees': 'Prune stale worktree records?',
  'confirm.removeWorktree': 'Remove worktree {path}?',
  'confirm.dropStash.title': 'Drop this stash?',
  'confirm.dropStash.remove': 'Permanently remove',
  'confirm.cannotUndoShort': 'This cannot be undone.',
  'confirm.dropStash.label': 'Drop',

  'row.viewFile': 'View file content',
  'row.stage': 'Stage',
  'row.unstage': 'Unstage',
  'row.discardChanges': 'Discard changes',
  'row.untrackedFile': 'Untracked file · {path}',
  'row.deleteFromDisk': 'Delete from disk',
  'row.openDiffPreview': 'Open diff preview',
  'row.openDiffPreviewFor': 'Open diff preview for {path}',
  'row.loadingDiff': 'Loading diff...',
  'row.binaryFile': 'Binary file - no preview',

  'commit.aria': 'Commit message',
  'commit.placeholder': 'Commit message… (⌘/Ctrl+Enter)',
  'commit.pluginPlaceholder': 'Commit message… (Ctrl/Cmd+Enter)',
  'commit.generateHint': 'Generate a Conventional Commit message from the staged diff',
  'commit.generateDisabledHint': 'Stage some changes first to generate a commit message',
  'commit.generate': 'Generate',
  'commit.amendLast': 'Amend last',
  'commit.commit': 'Commit',
  'commit.commitFiles.one': 'Commit {count} file',
  'commit.commitFiles.other': 'Commit {count} files',
  'commit.fallbackUsed': 'Used a local fallback message — edit before committing.',
  'commit.generated': 'Generated a commit message from the staged diff.',
  'commit.amendConfirm': 'Amend the previous commit? This rewrites its hash.',
  'commit.hint': '↑↓ select · Enter expand',
  'commit.writeHint': '↑↓ select · s stage · u unstage · x discard · Enter expand',
  'commit.pluginHint': '↑↓ select · s stage · u unstage · x discard · Enter diff',

  'branches.new': '+ new',
  'branches.newAria': 'New branch name',
  'branches.placeholder': 'branch name…',
  'branches.createCheckout': 'Create & checkout',
  'branches.create': 'Create',
  'branches.tracks': 'tracks',
  'branches.noUpstream': 'no upstream',

  'stashes.stashAll': 'Stash all',
  'stashes.popAction': 'Pop',
  'stashes.dropAction': 'Drop',
  'stashes.popHint': 'Pop (apply and remove)',
  'stashes.popAria': 'Pop stash',
  'stashes.pop': 'pop',
  'stashes.dropHint': 'Drop (delete)',
  'stashes.dropAria': 'Drop stash',
  'stashes.drop': 'drop',

  'worktree.title': 'Worktree changes',
  'worktree.uncommitted': 'Uncommitted',
  'worktree.branch': 'Branch',
  'worktree.vsBase': 'vs base',
  'worktree.noFileChanges': 'No file changes',
  'worktree.summary': '+{additions} −{deletions} across {files} file(s)',
  'worktree.unconfirmed': '(unconfirmed)',
  'worktree.scope': 'Change scope',
  'worktree.noConfirmed':
    'No matching worktree confirmed in git yet (a timing gap right after EnterWorktree, or the claim is stale).',
  'worktree.noUncommitted': 'No uncommitted changes in the worktree.',
  'worktree.noRangeChanges': 'No file changes in this range.',
  'worktree.openFile': 'Open file',
  'worktree.toggleDiff': 'Toggle diff for {path}',
  'worktree.binary': '(binary file)',
  'worktree.prune': 'Prune stale',
  'worktree.create': 'Create worktree',
  'worktree.autoStash': 'auto-stash',

  'diff.loading': 'Loading diff…',
  'diff.binary': 'Binary file — no textual diff.',
  'diff.empty': '(no diff)',
  'diff.loadFailed': 'Could not load diff: {message}',
  'error.requestFailed': 'Git request failed (HTTP {status})',

  'commits.loadingFiles': 'Loading files…',
  'commits.loadingCommitFiles': 'Loading commit files…',
  'commits.noFileChanges': 'No file changes in this commit.',

  'notify.stagedAll': 'Staged all',
  'notify.unstagedAll': 'Unstaged all',
  'notify.discardedAll': 'Discarded all',
  'notify.unstaged': 'Unstaged',
  'notify.staged': 'Staged',
  'notify.discarded': 'Discarded',
  'notify.deletedUntracked': 'Deleted untracked file',
  'notify.amended': 'Amended',
  'notify.committed': 'Committed',
  'notify.checkedOut': 'Checked out {branch}',
  'notify.createdBranch': 'Created {name}',
  'notify.stashed': 'Stashed changes',
  'notify.popped': 'Popped stash',
  'notify.dropped': 'Dropped stash',
  'notify.aborted': 'Aborted {state}',
  'notify.pulled': 'Pulled',
  'notify.pushed': 'Pushed',
  'notify.forcePushed': 'Force-pushed',
  'notify.prunedWorktrees': 'Pruned worktrees',
  'notify.removedWorktree': 'Removed worktree',
  'notify.createdWorktree': 'Created worktree {name}',
}

type Params = Record<string, string | number>
type Translate = (key: string, params?: Params) => string
type TranslatePlural = (base: string, count: number, params?: Params) => string

export interface GitPanelTranslationServices {
  translate?: Translate
  translatePlural?: TranslatePlural
}

export type GitTranslator = ((key: string, params?: Params) => string) & {
  plural: (base: string, count: number, params?: Params) => string
}

const PLACEHOLDER = /{([a-zA-Z0-9_.]+)}/g

function interpolate(template: string, params?: Params): string {
  if (!params) return template
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

function pluralFallback(base: string, count: number, params?: Params): string {
  const key = `${base}.${count === 1 ? 'one' : 'other'}`
  return interpolate(EN[key] ?? EN[`${base}.other`] ?? key, { count, ...params })
}

/** Self-contained translator: the host supplies the active locale's text;
 *  an older host (or a panel mounted without services) falls back to English.
 *  The EN table is kept in sync with shared/i18n/dictionaries/en/git.ts. */
export function createGitTranslator(services?: GitPanelTranslationServices): GitTranslator {
  const t = ((key: string, params?: Params) =>
    services?.translate ? services.translate(key, params) : interpolate(EN[key] ?? key, params)) as GitTranslator
  t.plural = (base, count, params) =>
    services?.translatePlural
      ? services.translatePlural(base, count, params)
      : pluralFallback(base, count, params)
  return t
}
