// File and upload surfaces: the uploads manager, the directory picker, the
// composer's @ candidate menu and the upload PDF preview.
//
// `uploads.*` is the manager and its confirm dialogs, `directory.*` the
// server-filesystem picker, `picker.*` the @ menu's sections and empty states,
// and `pdf.*` the shared upload-PDF viewer.

export const en = {
  'uploads.title': 'Uploaded files',
  'uploads.aria': 'Uploaded files',
  'uploads.stats.one': '{count} file · {size}',
  'uploads.stats.other': '{count} files · {size}',
  'uploads.uploadFiles': 'Upload files',
  'uploads.dismiss': 'Dismiss',
  'uploads.filterPlaceholder': 'Filter by name, cwd, or session…',
  'uploads.filterAria': 'Filter uploads',
  'uploads.cleanMissing': 'Clean missing entries',
  'uploads.empty':
    "No files uploaded yet. Attach files from any composer's paperclip, or drop files here to add them to the shared folder.",
  'uploads.noMatches': 'No uploads match the filter.',
  'uploads.missingBadge': 'missing',
  'uploads.commonBadge': 'common',
  'uploads.previewNoPanel': 'Preview opens in a chat panel — open one first',
  'uploads.viewFile': 'View file',
  'uploads.copyAbsolute': 'Copy absolute path',
  'uploads.copyPath': 'Copy path',
  'uploads.deleteFile': 'Delete file',
  'uploads.deleteTitle': 'Delete uploaded file?',
  'uploads.deleteMessage': 'This permanently deletes the file from disk:',
  'uploads.cleanTitle': 'Clean missing entries?',
  'uploads.cleanMessage.one':
    '{count} registry entry points to a file that no longer exists on disk. It will be removed from the list (the file is already gone).',
  'uploads.cleanMessage.other':
    '{count} registry entries point to files that no longer exist on disk. They will be removed from the list (the files are already gone).',
  'uploads.cleanConfirm.one': 'Clean {count} entry',
  'uploads.cleanConfirm.other': 'Clean {count} entries',

  'directory.title': 'Pick a working directory',
  'directory.select': 'Select this folder',
  'directory.hint': 'Double-click to enter · Click to select path · Enter confirms',
  'directory.homeHint': 'Home directory',
  'directory.home': 'Home',
  'directory.cwdHint': 'Server working directory',
  'directory.cwd': 'Server CWD',
  'directory.up': 'Up',
  'directory.hidden': 'Hidden',
  'directory.newFolderHint': 'Create a new folder here',
  'directory.newFolder': 'New folder',
  'directory.pathAria': 'Path',
  'directory.go': 'Go',
  'directory.creating': 'Creating…',
  'directory.cancelCreateAria': 'Cancel create folder',
  'directory.loading': 'Loading...',
  'directory.empty': '(empty directory)',
  'directory.newFolderNameAria': 'New folder name',
  'directory.newFolderNamePlaceholder': 'Folder name',

  'picker.listAria': 'Quote, link, session, action, file and folder candidates',
  'picker.quotes': 'Quotes',
  'picker.sessions': 'Sessions',
  'picker.agents': 'Agents',
  'picker.skills': 'Skills',
  'picker.plugins': 'Plugins',
  'picker.mentions': 'Mentions',
  'picker.folders': 'Folders',
  'picker.files': 'Files',
  'picker.link': 'Link',
  'picker.urlHint': 'paste a URL after @url:',
  'picker.root': 'root',
  'picker.typeToSearch': 'Type to search files and folders',
  'picker.searching': 'Searching…',
  'picker.noMentions': 'No matching mentions',
  'picker.noFiles': 'No matching files',

  'pdf.tooLarge': 'PDF is too large to preview (over {mb} MB).',
  'pdf.loading': 'Loading document…',
  'pdf.failed': 'Failed to load: {error}',
  'pdf.aria': 'PDF preview',
  'pdf.download': 'Download file',
  'pdf.closePreview': 'Close preview',
} as const

export type FilesKey = keyof typeof en