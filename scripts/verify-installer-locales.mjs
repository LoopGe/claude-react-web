// Installer-locale gate.
//
// The NSIS wizard runs before the app exists, so it cannot read our
// dictionaries — it needs its own language list in `desktop/electron-builder.yml`.
// That list drifts silently: adding `zh` to `shared/i18n/locales.ts` makes the
// UI bilingual while the installer stays English-only, and nobody notices until
// a Chinese user installs.
//
// This gate joins the two sources: every shipped locale must have an installer
// language, and every installer language must belong to a shipped locale (so a
// leftover entry after dropping a locale fails too).
//
// The custom NSIS include (desktop/installer/installer.nsh) carries its own
// LangStrings for the silent-update banner — the installer still runs before
// the app exists, so those cannot live in the dictionaries either. Every
// installer language must have one, no LCID may be declared twice, and a banner
// LangString for a language the installer no longer ships fails the same way.

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { INSTALLER_LCID_OF, parseUpdateWaitLangStrings } from '../desktop/installer/banner-locales.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const LOCALES_FILE = path.join(ROOT, 'shared/i18n/locales.ts')
const BUILDER_FILE = path.join(ROOT, 'desktop/electron-builder.yml')
const INSTALLER_SCRIPT = path.join(ROOT, 'desktop/installer/installer.nsh')

/** App locale id → NSIS language file name. NSIS has its own ISO-ish names;
 *  the mapping is explicit because guessing from the tag breaks (`zh` → 简体
 *  is `zh_CN`, not `zh`). */
const INSTALLER_LANGUAGE_OF = { en: 'en_US', zh: 'zh_CN' }

function shippedLocales() {
  const src = fs.readFileSync(LOCALES_FILE, 'utf8')
  // LOCALE_IDS is the single source of truth; read the literals it lists.
  const block = /export const LOCALE_IDS = \[([^\]]+)\]/.exec(src)
  if (!block) throw new Error('LOCALE_IDS not found in shared/i18n/locales.ts')
  return [...block[1].matchAll(/'([a-zA-Z-]+)'/g)].map((m) => m[1])
}

function installerLanguages() {
  const src = fs.readFileSync(BUILDER_FILE, 'utf8')
  const block = /installerLanguages:\s*\n((?:\s*-\s*\S+\s*\n)+)/.exec(src)
  if (!block) return null
  return [...block[1].matchAll(/-\s*(\S+)/g)].map((m) => m[1])
}

function multiLanguageFlag() {
  return /^\s*multiLanguageInstaller:\s*true\s*$/m.test(fs.readFileSync(BUILDER_FILE, 'utf8'))
}

/** Read `include:` only from the top-level `nsis:` block. */
function nsisInclude() {
  const lines = fs.readFileSync(BUILDER_FILE, 'utf8').split(/\r?\n/)
  const start = lines.findIndex((line) => /^nsis:\s*$/.test(line))
  if (start === -1) return null
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\S/.test(line)) break
    const match = /^\s+include:\s*(\S+)\s*$/.exec(line)
    if (match) return match[1]
  }
  return null
}

const locales = shippedLocales()
const installer = installerLanguages()
const problems = []

const include = nsisInclude()
if (!include) {
  problems.push('desktop/electron-builder.yml: missing nsis.include (the silent-update banner script)')
} else if (path.resolve(ROOT, include) !== path.resolve(INSTALLER_SCRIPT) || !fs.existsSync(INSTALLER_SCRIPT)) {
  problems.push('desktop/electron-builder.yml: nsis.include must point at desktop/installer/installer.nsh')
}

if (!installer) {
  problems.push('desktop/electron-builder.yml: missing nsis.installerLanguages')
} else {
  for (const locale of locales) {
    const expected = INSTALLER_LANGUAGE_OF[locale]
    if (!expected) {
      problems.push(`locale '${locale}' has no installer language mapping — add it to INSTALLER_LANGUAGE_OF`)
      continue
    }
    if (!installer.includes(expected)) {
      problems.push(`locale '${locale}' is shipped but the installer has no '${expected}'`)
    }
  }
  for (const lang of installer) {
    const owner = Object.entries(INSTALLER_LANGUAGE_OF).find(([, installerLang]) => installerLang === lang)?.[0]
    if (!owner) problems.push(`installer language '${lang}' does not map to a shipped locale`)
    else if (!locales.includes(owner)) problems.push(`installer language '${lang}' outlives dropped locale '${owner}'`)
  }
  if (!multiLanguageFlag()) {
    problems.push('nsis.multiLanguageInstaller must be true, otherwise the wizard ignores installerLanguages')
  }
  if (fs.existsSync(INSTALLER_SCRIPT)) {
    const banner = parseUpdateWaitLangStrings(fs.readFileSync(INSTALLER_SCRIPT, 'utf8'))
    for (const lcid of banner.duplicates) {
      problems.push(`desktop/installer/installer.nsh: duplicate 'LangString INSTALLER_UPDATE_WAIT ${lcid}'`)
    }
    for (const lang of installer) {
      const lcid = INSTALLER_LCID_OF[lang]
      if (lcid === undefined) {
        problems.push(`installer language '${lang}' has no LangString LCID mapping — add it to INSTALLER_LCID_OF`)
        continue
      }
      if (!banner.entries.get(lcid)) {
        problems.push(
          `installer language '${lang}' has no non-empty 'LangString INSTALLER_UPDATE_WAIT ${lcid}' in desktop/installer/installer.nsh`,
        )
      }
    }
    for (const lcid of banner.entries.keys()) {
      const owner = Object.entries(INSTALLER_LCID_OF).find(([, mapped]) => mapped === lcid)?.[0]
      if (owner === undefined) problems.push(`banner LangString LCID ${lcid} does not map to an installer language`)
      else if (!installer.includes(owner)) problems.push(`banner LangString LCID ${lcid} outlives dropped installer language '${owner}'`)
    }
  } else if (include) {
    problems.push('desktop/installer/installer.nsh: missing (nsis.include carries the update banner LangStrings)')
  }
}

if (problems.length) {
  console.error('installer locales: FAILED')
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log(`installer locales: OK (locales ${locales.join(', ')} → ${installer.join(', ')})`)
