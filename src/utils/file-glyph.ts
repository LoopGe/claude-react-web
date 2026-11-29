// Pure mapping behind the compact file card's type badge (FileGlyph):
// path → uppercase letter + colour family. The family is consumed by CSS as
// `file-glyph-<family>` classes (chat.css, next to .msg-file-chip); letters
// collide across families on purpose — the tint carries the type signal, the
// letter only sharpens it. Extension-less names fall back to the name
// initial, so `Makefile` → M and dotfiles read as their key (`.gitignore`
// → G, data family).

import { splitFilePath } from './file-display'

export type FileGlyphFamily = 'doc' | 'code' | 'data' | 'style' | 'shell' | 'other'

export interface FileGlyphSpec {
  letter: string
  family: FileGlyphFamily
}

// Keys are lowercase extensions WITHOUT the dot (a leading-dot name is
// treated as an extension key, see fileGlyphOf). Unknown extensions render
// neutral ('other') with their initial — the table only lists families we
// deliberately tint; everything else is fine as an unlabelled letter chip.
const FAMILY_BY_EXT: Record<string, FileGlyphFamily> = {
  md: 'doc', markdown: 'doc', mdx: 'doc', txt: 'doc', rst: 'doc', adoc: 'doc', tex: 'doc',
  html: 'doc', htm: 'doc',
  ts: 'code', tsx: 'code', mts: 'code', cts: 'code',
  js: 'code', jsx: 'code', mjs: 'code', cjs: 'code',
  py: 'code', rs: 'code', go: 'code', java: 'code', kt: 'code', kts: 'code', swift: 'code',
  c: 'code', h: 'code', cc: 'code', cpp: 'code', cxx: 'code', hh: 'code', hpp: 'code',
  cs: 'code', rb: 'code', php: 'code', scala: 'code', dart: 'code', lua: 'code', sql: 'code', r: 'code',
  json: 'data', jsonc: 'data', jsonl: 'data', yaml: 'data', yml: 'data', toml: 'data', xml: 'data',
  csv: 'data', tsv: 'data', ini: 'data', env: 'data', plist: 'data', lock: 'data',
  gitignore: 'data', dockerignore: 'data', editorconfig: 'data',
  css: 'style', scss: 'style', sass: 'style', less: 'style', styl: 'style',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'shell', psm1: 'shell', bat: 'shell', cmd: 'shell',
}

export function fileGlyphOf(path: string): FileGlyphSpec {
  const { base } = splitFilePath(path)
  const dot = base.lastIndexOf('.')
  // dot > 0 → a real extension; dot === 0 → dotfile, the name after the dot
  // is the type key; otherwise no extension (letter comes from the base).
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : dot === 0 ? base.slice(1).toLowerCase() : ''
  // hasOwn, not `?? 'other'`: an extension spelled like an Object member
  // ('constructor', '__proto__', 'toString') must read as 'other', never
  // resolve through the prototype chain into a non-family value.
  const family = Object.hasOwn(FAMILY_BY_EXT, ext) ? FAMILY_BY_EXT[ext] : 'other'
  const source = ext || base
  return { letter: source ? source[0].toUpperCase() : '', family }
}
