// Pure mapping behind the compact file card's type badge: extension (or
// dotfile name / extension-less name initial) → uppercase letter + a colour
// family consumed by CSS (`file-glyph-<family>` classes in chat.css).

import { describe, expect, it } from 'vitest'
import { fileGlyphOf } from './file-glyph'

describe('fileGlyphOf', () => {
  it('maps markup/doc extensions to the doc family', () => {
    expect(fileGlyphOf('notes/2026-11-29-mcp.md')).toEqual({ letter: 'M', family: 'doc' })
    expect(fileGlyphOf('README.txt')).toEqual({ letter: 'T', family: 'doc' })
  })

  it('maps programming-language extensions to the code family', () => {
    expect(fileGlyphOf('src/app.tsx')).toEqual({ letter: 'T', family: 'code' })
    expect(fileGlyphOf('server/cli.py')).toEqual({ letter: 'P', family: 'code' })
    expect(fileGlyphOf('main.rs')).toEqual({ letter: 'R', family: 'code' })
  })

  it('maps data/config extensions to the data family, dotfiles included', () => {
    expect(fileGlyphOf('package.json')).toEqual({ letter: 'J', family: 'data' })
    expect(fileGlyphOf('config.yml')).toEqual({ letter: 'Y', family: 'data' })
    expect(fileGlyphOf('.gitignore')).toEqual({ letter: 'G', family: 'data' })
  })

  it('maps stylesheet extensions to the style family', () => {
    expect(fileGlyphOf('src/styles/chat.css')).toEqual({ letter: 'C', family: 'style' })
    expect(fileGlyphOf('theme.scss')).toEqual({ letter: 'S', family: 'style' })
  })

  it('maps shell scripts to the shell family', () => {
    expect(fileGlyphOf('scripts/deploy.sh')).toEqual({ letter: 'S', family: 'shell' })
    expect(fileGlyphOf('run.ps1')).toEqual({ letter: 'P', family: 'shell' })
  })

  it('falls back to the extension initial with the other family', () => {
    expect(fileGlyphOf('app.vue')).toEqual({ letter: 'V', family: 'other' })
  })

  it('uses the file name initial when there is no extension', () => {
    expect(fileGlyphOf('Makefile')).toEqual({ letter: 'M', family: 'other' })
    expect(fileGlyphOf('docs/CHANGELOG')).toEqual({ letter: 'C', family: 'other' })
  })

  it('degrades to an empty letter for an empty path', () => {
    expect(fileGlyphOf('')).toEqual({ letter: '', family: 'other' })
  })

  it('is case-insensitive on the extension', () => {
    expect(fileGlyphOf('NOTES.MD')).toEqual({ letter: 'M', family: 'doc' })
  })

  it('never resolves a key through the Object prototype chain', () => {
    // An extension literally named `constructor` / `__proto__` / `toString`
    // must fall to 'other', not pick up the inherited Object member.
    expect(fileGlyphOf('evil.constructor')).toEqual({ letter: 'C', family: 'other' })
    expect(fileGlyphOf('evil.__proto__')).toEqual({ letter: '_', family: 'other' })
    expect(fileGlyphOf('evil.toString')).toEqual({ letter: 'T', family: 'other' })
  })
})
