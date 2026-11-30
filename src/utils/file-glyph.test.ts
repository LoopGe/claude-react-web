// Pure mapping behind the compact file card's type glyph: path → icon kind
// (drawn mark for common formats, null → letter tile) + colour family
// consumed by CSS (`file-glyph-<family>` classes in chat.css).

import { describe, expect, it } from 'vitest'
import { fileGlyphOf } from './file-glyph'

describe('fileGlyphOf', () => {
  it('maps markdown extensions to the drawn markdown mark in the doc family', () => {
    expect(fileGlyphOf('notes/2026-11-29-mcp.md')).toEqual({ letter: 'M', family: 'doc', kind: 'markdown' })
    expect(fileGlyphOf('guide.mdx')).toEqual({ letter: 'M', family: 'doc', kind: 'markdown' })
  })

  it('maps plain-text extensions to the text-lines mark', () => {
    expect(fileGlyphOf('README.txt')).toEqual({ letter: 'T', family: 'doc', kind: 'text' })
    expect(fileGlyphOf('run.log')).toEqual({ letter: 'L', family: 'doc', kind: 'text' })
  })

  it('maps programming-language extensions to the code mark', () => {
    expect(fileGlyphOf('src/app.tsx')).toEqual({ letter: 'T', family: 'code', kind: 'code' })
    expect(fileGlyphOf('server/cli.py')).toEqual({ letter: 'P', family: 'code', kind: 'code' })
    expect(fileGlyphOf('main.rs')).toEqual({ letter: 'R', family: 'code', kind: 'code' })
    expect(fileGlyphOf('app.vue')).toEqual({ letter: 'V', family: 'code', kind: 'code' })
  })

  it('maps data/config extensions to their marks, dotfiles included', () => {
    expect(fileGlyphOf('tsconfig.json')).toEqual({ letter: 'J', family: 'data', kind: 'json' })
    expect(fileGlyphOf('config.yml')).toEqual({ letter: 'Y', family: 'data', kind: 'yaml' })
    expect(fileGlyphOf('.gitignore')).toEqual({ letter: 'G', family: 'data', kind: 'git' })
    expect(fileGlyphOf('data.csv')).toEqual({ letter: 'C', family: 'data', kind: 'table' })
  })

  it('maps stylesheet extensions to the code mark in the style family', () => {
    expect(fileGlyphOf('src/styles/chat.css')).toEqual({ letter: 'C', family: 'style', kind: 'code' })
    expect(fileGlyphOf('theme.scss')).toEqual({ letter: 'S', family: 'style', kind: 'code' })
  })

  it('maps shell scripts to the terminal mark in the shell family', () => {
    expect(fileGlyphOf('scripts/deploy.sh')).toEqual({ letter: 'S', family: 'shell', kind: 'terminal' })
    expect(fileGlyphOf('run.ps1')).toEqual({ letter: 'P', family: 'shell', kind: 'terminal' })
    expect(fileGlyphOf('.bashrc')).toEqual({ letter: 'B', family: 'shell', kind: 'terminal' })
  })

  it('maps media and archive extensions to the media family', () => {
    expect(fileGlyphOf('shot.png')).toEqual({ letter: 'P', family: 'media', kind: 'image' })
    expect(fileGlyphOf('clip.mp4')).toEqual({ letter: 'M', family: 'media', kind: 'video' })
    expect(fileGlyphOf('song.mp3')).toEqual({ letter: 'M', family: 'media', kind: 'audio' })
    expect(fileGlyphOf('bundle.zip')).toEqual({ letter: 'Z', family: 'media', kind: 'archive' })
  })

  it('maps office formats to their letter marks', () => {
    expect(fileGlyphOf('spec.pdf')).toEqual({ letter: 'P', family: 'doc', kind: 'pdf' })
    expect(fileGlyphOf('report.docx')).toEqual({ letter: 'D', family: 'doc', kind: 'word' })
    expect(fileGlyphOf('sheet.xlsx')).toEqual({ letter: 'X', family: 'data', kind: 'excel' })
    expect(fileGlyphOf('deck.pptx')).toEqual({ letter: 'P', family: 'data', kind: 'ppt' })
    expect(fileGlyphOf('page.html')).toEqual({ letter: 'H', family: 'doc', kind: 'html' })
  })

  it('whole-name rules win over the extension table', () => {
    expect(fileGlyphOf('package-lock.json').kind).toBe('lock')
    expect(fileGlyphOf('pnpm-lock.yaml').kind).toBe('lock')
    expect(fileGlyphOf('bun.lockb')).toEqual({ letter: 'L', family: 'data', kind: 'lock' })
    expect(fileGlyphOf('.env.local')).toEqual({ letter: 'L', family: 'data', kind: 'env' })
    expect(fileGlyphOf('.env')).toEqual({ letter: 'E', family: 'data', kind: 'env' })
  })

  it('maps config-style data formats to the config mark', () => {
    expect(fileGlyphOf('settings.ini')).toEqual({ letter: 'I', family: 'data', kind: 'config' })
    expect(fileGlyphOf('.npmrc')).toEqual({ letter: 'N', family: 'data', kind: 'config' })
    expect(fileGlyphOf('schema.xml')).toEqual({ letter: 'X', family: 'data', kind: 'code' })
  })

  it('leaves .key to the neutral letter tile (TLS/SSH keys outrank Keynote here)', () => {
    expect(fileGlyphOf('server.key')).toEqual({ letter: 'K', family: 'other', kind: null })
  })

  it('falls back to the letter tile for unknown extensions', () => {
    expect(fileGlyphOf('data.bin')).toEqual({ letter: 'B', family: 'other', kind: null })
    expect(fileGlyphOf('font.woff2')).toEqual({ letter: 'W', family: 'other', kind: null })
  })

  it('uses the file name initial when there is no extension', () => {
    expect(fileGlyphOf('Makefile')).toEqual({ letter: 'M', family: 'other', kind: null })
    expect(fileGlyphOf('docs/CHANGELOG')).toEqual({ letter: 'C', family: 'other', kind: null })
  })

  it('degrades to an empty letter for an empty path', () => {
    expect(fileGlyphOf('')).toEqual({ letter: '', family: 'other', kind: null })
  })

  it('is case-insensitive on the extension and basename rules', () => {
    expect(fileGlyphOf('NOTES.MD')).toEqual({ letter: 'M', family: 'doc', kind: 'markdown' })
    expect(fileGlyphOf('Package-Lock.JSON').kind).toBe('lock')
  })

  it('never resolves a key through the Object prototype chain', () => {
    // An extension literally named `constructor` / `__proto__` / `toString`
    // must fall to the letter tile, not pick up the inherited Object member.
    expect(fileGlyphOf('evil.constructor')).toEqual({ letter: 'C', family: 'other', kind: null })
    expect(fileGlyphOf('evil.__proto__')).toEqual({ letter: '_', family: 'other', kind: null })
    expect(fileGlyphOf('evil.toString')).toEqual({ letter: 'T', family: 'other', kind: null })
    expect(fileGlyphOf('constructor').kind).toBeNull()
  })
})
