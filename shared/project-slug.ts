// Neutral project-slug encoding used by the auto-memory store directory.
//
// The algorithm matches the one Claude Code uses for its projects directory
// (sanitized cwd, 200-char cap plus a base36 hash suffix) so a user can line
// the app's own store and any read-only external store up by eye. The name of
// this module is deliberately neutral: core must not know which plugin (if
// any) supplies a Claude-compatible read-only store.

const SLUG_MAX_LENGTH = 200

export function projectSlug(cwd: string): string {
  const base = cwd.replace(/[/\\]+$/, '').replace(/[^a-zA-Z0-9]/g, '-')
  if (base.length <= SLUG_MAX_LENGTH) return base
  let h = 0
  for (let i = 0; i < cwd.length; i++) {
    h = ((h << 5) - h + cwd.charCodeAt(i)) | 0
  }
  return `${base.slice(0, SLUG_MAX_LENGTH)}-${Math.abs(h).toString(36)}`
}
