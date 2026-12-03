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

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = path.resolve(import.meta.dirname, '..')
const LOCALES_FILE = path.join(ROOT, 'shared/i18n/locales.ts')
const BUILDER_FILE = path.join(ROOT, 'desktop/electron-builder.yml')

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

const locales = shippedLocales()
const installer = installerLanguages()
const problems = []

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
}

if (problems.length) {
  console.error('installer locales: FAILED')
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log(`installer locales: OK (locales ${locales.join(', ')} → ${installer.join(', ')})`)
