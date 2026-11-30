// Pure mapping behind the compact file card's type glyph (FileGlyph):
// path → icon kind + colour family. Common formats get a drawn mark (the
// DSH FileTypeIcon idea, redrawn from scratch — no copied artwork);
// everything else keeps the extension-derived letter on the family tint.
// Families are consumed by CSS as `file-glyph-<family>` classes (chat.css).
// Unknown extensions render neutral ('other'); extension-less names fall
// back to the name initial (`LICENSE` → L), dotfiles read as their key
// (`.npmrc` → N).

import { splitFilePath } from './file-display'

export type FileGlyphFamily = 'doc' | 'code' | 'data' | 'style' | 'shell' | 'media' | 'other'

export type FileGlyphKind =
  | 'markdown' | 'text' | 'code' | 'table' | 'image' | 'video' | 'audio' | 'archive' | 'pdf'
  | 'word' | 'excel' | 'ppt' | 'html' | 'json' | 'yaml' | 'config' | 'lock' | 'git' | 'env' | 'terminal'

export interface FileGlyphSpec {
  letter: string
  family: FileGlyphFamily
  /** Drawn mark for common formats; null → render the letter tile. */
  kind: FileGlyphKind | null
}

// ONE extension table: kind and family travel together so adding a format
// is a single row. Keys are lowercase extensions WITHOUT the dot (a
// leading-dot name is treated as an extension key, see fileGlyphOf).
// hasOwn lookups only — an extension spelled like an Object member
// ('constructor', '__proto__') must miss, never resolve through the
// prototype chain.
const BY_EXT: Record<string, { kind: FileGlyphKind; family: FileGlyphFamily }> = {
  md: { kind: 'markdown', family: 'doc' }, markdown: { kind: 'markdown', family: 'doc' },
  mdx: { kind: 'markdown', family: 'doc' }, rst: { kind: 'markdown', family: 'doc' },
  adoc: { kind: 'markdown', family: 'doc' },
  txt: { kind: 'text', family: 'doc' }, log: { kind: 'text', family: 'doc' }, tex: { kind: 'text', family: 'doc' },
  pdf: { kind: 'pdf', family: 'doc' },
  doc: { kind: 'word', family: 'doc' }, docx: { kind: 'word', family: 'doc' }, rtf: { kind: 'word', family: 'doc' },
  odt: { kind: 'word', family: 'doc' }, pages: { kind: 'word', family: 'doc' },
  html: { kind: 'html', family: 'doc' }, htm: { kind: 'html', family: 'doc' },
  ts: { kind: 'code', family: 'code' }, tsx: { kind: 'code', family: 'code' },
  mts: { kind: 'code', family: 'code' }, cts: { kind: 'code', family: 'code' },
  js: { kind: 'code', family: 'code' }, jsx: { kind: 'code', family: 'code' },
  mjs: { kind: 'code', family: 'code' }, cjs: { kind: 'code', family: 'code' },
  py: { kind: 'code', family: 'code' }, pyi: { kind: 'code', family: 'code' },
  rs: { kind: 'code', family: 'code' }, go: { kind: 'code', family: 'code' },
  java: { kind: 'code', family: 'code' }, kt: { kind: 'code', family: 'code' },
  kts: { kind: 'code', family: 'code' }, swift: { kind: 'code', family: 'code' },
  c: { kind: 'code', family: 'code' }, h: { kind: 'code', family: 'code' },
  cc: { kind: 'code', family: 'code' }, cpp: { kind: 'code', family: 'code' },
  cxx: { kind: 'code', family: 'code' }, hh: { kind: 'code', family: 'code' },
  hpp: { kind: 'code', family: 'code' }, cs: { kind: 'code', family: 'code' },
  rb: { kind: 'code', family: 'code' }, php: { kind: 'code', family: 'code' },
  scala: { kind: 'code', family: 'code' }, dart: { kind: 'code', family: 'code' },
  lua: { kind: 'code', family: 'code' }, sql: { kind: 'code', family: 'code' },
  r: { kind: 'code', family: 'code' }, vue: { kind: 'code', family: 'code' },
  svelte: { kind: 'code', family: 'code' },
  css: { kind: 'code', family: 'style' }, scss: { kind: 'code', family: 'style' },
  sass: { kind: 'code', family: 'style' }, less: { kind: 'code', family: 'style' },
  styl: { kind: 'code', family: 'style' },
  json: { kind: 'json', family: 'data' }, jsonc: { kind: 'json', family: 'data' },
  jsonl: { kind: 'json', family: 'data' }, json5: { kind: 'json', family: 'data' },
  ipynb: { kind: 'json', family: 'data' },
  yaml: { kind: 'yaml', family: 'data' }, yml: { kind: 'yaml', family: 'data' },
  toml: { kind: 'yaml', family: 'data' },
  xml: { kind: 'code', family: 'data' }, plist: { kind: 'code', family: 'data' },
  ini: { kind: 'config', family: 'data' },
  gitignore: { kind: 'git', family: 'data' }, dockerignore: { kind: 'git', family: 'data' },
  editorconfig: { kind: 'config', family: 'data' },
  gitattributes: { kind: 'git', family: 'data' }, gitmodules: { kind: 'git', family: 'data' },
  gitconfig: { kind: 'git', family: 'data' },
  npmrc: { kind: 'config', family: 'data' }, nvmrc: { kind: 'config', family: 'data' },
  csv: { kind: 'table', family: 'data' }, tsv: { kind: 'table', family: 'data' },
  xls: { kind: 'excel', family: 'data' }, xlsx: { kind: 'excel', family: 'data' },
  xlsm: { kind: 'excel', family: 'data' }, ods: { kind: 'excel', family: 'data' },
  numbers: { kind: 'excel', family: 'data' },
  ppt: { kind: 'ppt', family: 'data' }, pptx: { kind: 'ppt', family: 'data' },
  env: { kind: 'env', family: 'data' }, lock: { kind: 'lock', family: 'data' },
  lockb: { kind: 'lock', family: 'data' },
  sh: { kind: 'terminal', family: 'shell' }, bash: { kind: 'terminal', family: 'shell' },
  zsh: { kind: 'terminal', family: 'shell' }, fish: { kind: 'terminal', family: 'shell' },
  ps1: { kind: 'terminal', family: 'shell' }, psm1: { kind: 'terminal', family: 'shell' },
  bat: { kind: 'terminal', family: 'shell' }, cmd: { kind: 'terminal', family: 'shell' },
  png: { kind: 'image', family: 'media' }, jpg: { kind: 'image', family: 'media' },
  jpeg: { kind: 'image', family: 'media' }, gif: { kind: 'image', family: 'media' },
  webp: { kind: 'image', family: 'media' }, bmp: { kind: 'image', family: 'media' },
  ico: { kind: 'image', family: 'media' }, avif: { kind: 'image', family: 'media' },
  svg: { kind: 'image', family: 'media' }, tif: { kind: 'image', family: 'media' },
  tiff: { kind: 'image', family: 'media' }, heic: { kind: 'image', family: 'media' },
  heif: { kind: 'image', family: 'media' },
  mp4: { kind: 'video', family: 'media' }, mov: { kind: 'video', family: 'media' },
  mkv: { kind: 'video', family: 'media' }, webm: { kind: 'video', family: 'media' },
  avi: { kind: 'video', family: 'media' }, m4v: { kind: 'video', family: 'media' },
  mp3: { kind: 'audio', family: 'media' }, wav: { kind: 'audio', family: 'media' },
  flac: { kind: 'audio', family: 'media' }, m4a: { kind: 'audio', family: 'media' },
  ogg: { kind: 'audio', family: 'media' }, aac: { kind: 'audio', family: 'media' },
  zip: { kind: 'archive', family: 'media' }, tar: { kind: 'archive', family: 'media' },
  gz: { kind: 'archive', family: 'media' }, tgz: { kind: 'archive', family: 'media' },
  bz2: { kind: 'archive', family: 'media' }, xz: { kind: 'archive', family: 'media' },
  '7z': { kind: 'archive', family: 'media' }, rar: { kind: 'archive', family: 'media' },
}

// Whole-basename rules win over the extension table (package-lock.json is
// a lockfile, not generic JSON; .env.local is env, not "local"). `.key` is
// deliberately absent: in a coding tool it is far more often a TLS/SSH key
// than an Apple Keynote deck, so it keeps the neutral letter tile.
const BY_NAME: Record<string, { kind: FileGlyphKind; family: FileGlyphFamily }> = {
  'package-lock.json': { kind: 'lock', family: 'data' },
  'npm-shrinkwrap.json': { kind: 'lock', family: 'data' },
  'yarn.lock': { kind: 'lock', family: 'data' },
  'pnpm-lock.yaml': { kind: 'lock', family: 'data' },
  'bun.lockb': { kind: 'lock', family: 'data' },
  'cargo.lock': { kind: 'lock', family: 'data' },
  'gemfile.lock': { kind: 'lock', family: 'data' },
  'poetry.lock': { kind: 'lock', family: 'data' },
  'composer.lock': { kind: 'lock', family: 'data' },
  '.gitignore': { kind: 'git', family: 'data' },
  '.gitattributes': { kind: 'git', family: 'data' },
  '.gitmodules': { kind: 'git', family: 'data' },
  '.gitconfig': { kind: 'git', family: 'data' },
  '.env': { kind: 'env', family: 'data' },
  '.bashrc': { kind: 'terminal', family: 'shell' },
  '.bash_profile': { kind: 'terminal', family: 'shell' },
  '.zshrc': { kind: 'terminal', family: 'shell' },
  '.zprofile': { kind: 'terminal', family: 'shell' },
  '.profile': { kind: 'terminal', family: 'shell' },
}

function own<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

export function fileGlyphOf(path: string): FileGlyphSpec {
  const { base } = splitFilePath(path)
  const lower = base.toLowerCase()
  const dot = lower.lastIndexOf('.')
  // dot > 0 → a real extension; dot === 0 → dotfile, the name after the dot
  // is the type key; otherwise no extension (letter comes from the base).
  const ext = dot > 0 ? lower.slice(dot + 1) : dot === 0 ? lower.slice(1) : ''
  const entry = own(BY_NAME, lower)
    ?? (lower.startsWith('.env.') ? { kind: 'env' as const, family: 'data' as const } : undefined)
    ?? own(BY_EXT, ext)
  const source = ext || lower
  return {
    letter: source ? source[0].toUpperCase() : '',
    family: entry?.family ?? 'other',
    kind: entry?.kind ?? null,
  }
}
